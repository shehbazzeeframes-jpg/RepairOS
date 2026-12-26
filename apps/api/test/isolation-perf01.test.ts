/**
 * PERF-01: tenant isolation and auth behaviour of the new code paths.
 *
 * - The auth fast path (`fastSession` + `sessionWithMemberships`): a session reads only its own user's memberships,
 *   under RLS with SET LOCAL (nothing is left on the pooled connection); a tampered, unknown or expired cookie falls back
 *   to Better Auth (401, cookie cleared); a session due for its sliding refresh is refreshed by Better Auth.
 * - The raw-SQL reads that replaced Prisma calls: `userRefs` (memberships of the transaction's shop only, although RLS
 *   would also show the viewer's own rows in other shops), the list rows (`ticketListItems`), the ticket detail extras,
 *   and GET /api/me's user-level reads in the shop transaction.
 */
import { createHmac, randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { MeResponse, TicketListResponse } from '@repairos/contracts';
import { PrismaClient, sessionWithMemberships, tenantDb } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';
import { ticketDetail, ticketListItems, userRefs, loadShopInfo } from '../src/repair/read';
import { addMember, ownerWithShop, type OwnerWithShop } from './fixtures';
import { APP_URL, createTestApp, TEST_PASSWORD } from './helpers';
import { checkInNew } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let prisma: PrismaService;
let a: OwnerWithShop;
let b: OwnerWithShop;
let ticketA: string;
let ticketB: string;

const server = () => request(app.getHttpServer());

/** Signs in and returns the session cookie header value (`repairos.session_token=...`) and the raw token. */
async function signIn(email: string): Promise<{ cookie: string; token: string }> {
  const res = await server().post('/api/auth/sign-in/email').set('Origin', APP_URL).send({ email, password: TEST_PASSWORD }).expect(200);
  const set = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  const line = set.find((c) => c.startsWith('repairos.session_token='));
  if (!line) throw new Error('no session cookie');
  const cookie = line.split(';')[0]!;
  const token = decodeURIComponent(cookie.slice('repairos.session_token='.length)).split('.')[0]!;
  return { cookie, token };
}

const get = (path: string, cookie: string) => server().get(path).set('Origin', APP_URL).set('Cookie', cookie);

beforeAll(async () => {
  app = await createTestApp();
  prisma = app.get(PrismaService);
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await ownerWithShop(app, { shopName: 'Perf01 A' });
  b = await ownerWithShop(app, { shopName: 'Perf01 B' });
  ticketA = (await checkInNew(a.agent)).id;
  ticketB = (await checkInNew(b.agent)).id;
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

describe('auth fast path', () => {
  it("reads only the session's own user's memberships, and leaves no RLS context on the connection", async () => {
    const { token } = await signIn(a.email);
    const found = await sessionWithMemberships(appDb, token);
    expect(found?.user.id).toBe(a.userId);
    expect(found?.memberships.map((m) => m.shopId)).toEqual([a.shopId]);
    // Same answer as the userTx path it replaces.
    expect(found?.memberships).toEqual(await prisma.membershipsOf(a.userId));
    // A pool of one connection: the next statement on it has no app.user_id / app.shop_id any more.
    const one = new PrismaClient({ datasourceUrl: `${process.env.APP_DATABASE_URL_TEST}${process.env.APP_DATABASE_URL_TEST!.includes('?') ? '&' : '?'}connection_limit=1` });
    try {
      await sessionWithMemberships(one, token);
      const [ctx] = await one.$queryRaw<{ shop: string | null; user: string | null; n: number }[]>`
        SELECT app_current_shop_id() AS "shop", app_current_user_id() AS "user", (SELECT count(*)::int FROM "memberships") AS "n"`;
      expect(ctx).toEqual({ shop: null, user: null, n: 0 });
    } finally {
      await one.$disconnect();
    }
  });

  it('an unknown token reads nothing', async () => {
    expect(await sessionWithMemberships(appDb, randomUUID())).toBeNull();
  });

  it('a valid cookie signs in; a tampered or forged signature is 401', async () => {
    const { cookie, token } = await signIn(a.email);
    const me = MeResponse.parse((await get('/api/me', cookie).expect(200)).body);
    expect(me.user.id).toBe(a.userId);
    expect(me.memberships.map((m) => m.shopId)).toEqual([a.shopId]);
    // Another user's token with this cookie's signature, and a signature made with the wrong secret.
    const { token: tokenB } = await signIn(b.email);
    const sig = decodeURIComponent(cookie.slice('repairos.session_token='.length)).split('.')[1]!;
    await get('/api/me', `repairos.session_token=${encodeURIComponent(`${tokenB}.${sig}`)}`).expect(401);
    const forged = createHmac('sha256', 'not-the-secret').update(token).digest('base64');
    await get('/api/me', `repairos.session_token=${encodeURIComponent(`${token}.${forged}`)}`).expect(401);
    await get('/api/me', `repairos.session_token=${token}`).expect(401);
  });

  it('an expired session falls back to Better Auth: 401, the session is deleted and the cookie cleared', async () => {
    const { cookie, token } = await signIn(a.email);
    await adminDb.session.update({ where: { token }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await get('/api/me', cookie).expect(401);
    expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).some((c) => /^repairos\.session_token=;/.test(c) || /Max-Age=0/.test(c))).toBe(true);
    expect(await adminDb.session.findUnique({ where: { token } })).toBeNull();
  });

  it('a session due for its sliding refresh is refreshed by Better Auth (new expiry + Set-Cookie)', async () => {
    const { cookie, token } = await signIn(a.email);
    // 30-day sessions refresh once a day: 2 days old.
    const old = new Date(Date.now() + 28 * 86_400_000);
    await adminDb.session.update({ where: { token }, data: { expiresAt: old } });
    const res = await get('/api/me', cookie).expect(200);
    expect(([] as string[]).concat(res.headers['set-cookie'] ?? []).some((c) => c.startsWith('repairos.session_token='))).toBe(true);
    const row = await adminDb.session.findUniqueOrThrow({ where: { token } });
    expect(row.expiresAt.getTime()).toBeGreaterThan(old.getTime() + 86_400_000);
  });

  it('a deactivation applies to the very next request on the fast path', async () => {
    const m = await addMember(app, adminDb, a.shopId, 'TECHNICIAN', 'Fast Path Tech');
    const { cookie } = await signIn(m.email);
    await adminDb.session.updateMany({ where: { userId: m.userId }, data: { activeShopId: a.shopId } });
    await get('/api/tickets?view=open', cookie).expect(200);
    await adminDb.membership.update({ where: { id: m.membershipId }, data: { status: 'DEACTIVATED', deactivatedAt: new Date() } });
    await get('/api/tickets?view=open', cookie).expect(403);
  });
});

describe('raw-SQL reads stay in the transaction shop', () => {
  it("userRefs only uses the transaction shop's membership (not the viewer's rows in other shops)", async () => {
    // a's owner is also a DEACTIVATED member of shop B: RLS (memberships_self_read) shows that row in A's transaction.
    await adminDb.membership.create({ data: { shopId: b.shopId, userId: a.userId, role: 'TECHNICIAN', status: 'DEACTIVATED', deactivatedAt: new Date() } });
    try {
      const refs = await tenantDb(appDb, { shopId: a.shopId, userId: a.userId }).tx((tx) => userRefs(tx, [a.userId, b.userId]));
      expect(refs.get(a.userId)).toEqual({ userId: a.userId, name: a.name, active: true });
      // b's owner is not a member of A: "Former member", their name is not read.
      expect(refs.get(b.userId)).toEqual({ userId: b.userId, name: 'Former member', active: false });
    } finally {
      await adminDb.membership.deleteMany({ where: { shopId: b.shopId, userId: a.userId } });
    }
  });

  it("list rows and ticket detail never return another shop's ticket, even by id", async () => {
    await tenantDb(appDb, { shopId: a.shopId, userId: a.userId }).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      expect((await ticketListItems(tx, [ticketA, ticketB], shop)).map((t) => t.id)).toEqual([ticketA]);
      const err = await ticketDetail(tx, ticketB, shop).catch((e: unknown) => e);
      expect((err as { getStatus?: () => number }).getStatus?.()).toBe(404);
      expect((await ticketDetail(tx, ticketA, shop)).id).toBe(ticketA);
    });
    const list = TicketListResponse.parse((await a.agent.get('/api/tickets?view=all').expect(200)).body);
    expect(list.items.map((t) => t.id)).toEqual([ticketA]);
    await a.agent.get(`/api/tickets/${ticketB}`).expect(404);
  });

  it("GET /api/me lists only the caller's own ACTIVE memberships (the shop transaction sees the shop's other members)", async () => {
    const m = await addMember(app, adminDb, a.shopId, 'MANAGER', 'Other Member');
    const me = MeResponse.parse((await a.agent.get('/api/me').expect(200)).body);
    expect(me.memberships.map((x) => [x.shopId, x.membershipId])).toEqual([[a.shopId, expect.any(String)]]);
    expect(me.memberships[0]!.membershipId).not.toBe(m.membershipId);
    expect(me.activeShop?.id).toBe(a.shopId);
    // Shop B is never named.
    expect(JSON.stringify(me)).not.toContain('Perf01 B');
  });
});
