/**
 * Tenant isolation for the Sprint 7 tables: shop_feature_flags, support_requests and shop_onboarding_skips (scoped
 * client + RLS), and the platform tables (two_factors, platform audit, pilot codes, early access, announcement
 * dismissals) that the scoped client refuses. Every new id-taking route answers 404 for another user's / shop's id.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient, tenantDb } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let a: OwnerWithShop;
let b: OwnerWithShop;

const support = { topic: 'QUESTION', message: 'How do I print labels?', context: { path: '/settings/printing', appVersion: 'web-1', browser: 'Chrome' } };

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await ownerWithShop(app, { shopName: 'Iso7 A' });
  b = await ownerWithShop(app, { shopName: 'Iso7 B' });
  for (const o of [a, b]) {
    await o.agent.post('/api/support/requests').send(support).expect(201);
    await o.agent.post('/api/onboarding/skips').send({ itemKey: 'print_test' }).expect(204);
    await adminDb.shopFeatureFlag.create({ data: { shopId: o.shopId, flagKey: 'help.videos', enabled: true } });
  }
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const TABLES = [
  { model: 'shopFeatureFlag', table: 'shop_feature_flags', update: '"enabled" = false' },
  { model: 'supportRequest', table: 'support_requests', update: '"message" = \'x\'' },
  { model: 'shopOnboardingSkip', table: 'shop_onboarding_skips', update: '"itemKey" = \'x\'' },
] as const;

type Delegate = {
  findMany: (args?: unknown) => Promise<{ shopId: string }[]>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
  deleteMany: (args: unknown) => Promise<{ count: number }>;
};

describe('scoped client (app role)', () => {
  for (const { model, table } of TABLES) {
    it(`${model}: shop A sees only its own rows and cannot change shop B rows`, async () => {
      const db = tenantDb(appDb, { shopId: a.shopId, userId: a.userId });
      const delegate = (db.client as unknown as Record<string, Delegate>)[model]!;
      const rows = await delegate.findMany();
      expect(rows.length, model).toBeGreaterThan(0);
      expect(rows.every((r) => r.shopId === a.shopId)).toBe(true);
      expect(await delegate.findMany({ where: { shopId: b.shopId } })).toEqual([]);
      expect((await delegate.updateMany({ where: { shopId: b.shopId }, data: {} })).count).toBe(0);
      if (model !== 'supportRequest') expect((await delegate.deleteMany({ where: { shopId: b.shopId } })).count).toBe(0);
      const [bRows] = await adminDb.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table}" WHERE "shopId" = $1`, b.shopId);
      expect(bRows!.n).toBeGreaterThan(0);
    });
  }

  it('the scoped client refuses the platform tables', async () => {
    const db = tenantDb(appDb, { shopId: a.shopId, userId: a.userId });
    const client = db.client as unknown as Record<string, { findMany: () => Promise<unknown> }>;
    for (const m of ['twoFactor', 'platformAuditLog', 'pilotCode', 'earlyAccessRequest', 'userAnnouncementDismissal']) {
      await expect(Promise.resolve().then(() => client[m]!.findMany()), m).rejects.toThrow();
    }
  });
});

describe('row-level security (raw SQL, app role)', () => {
  const inShopA = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
    appDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.shop_id', ${a.shopId}, true)`;
      return fn(tx);
    });

  for (const { table, update } of TABLES) {
    it(`${table}: no rows without a shop context; shop A cannot read or write shop B's rows`, async () => {
      expect(await appDb.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}"`)).toEqual([]);
      expect(await inShopA((tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}" WHERE "shopId" = $1`, b.shopId))).toEqual([]);
      expect(await inShopA((tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${update} WHERE "shopId" = $1`, b.shopId))).toBe(0);
    });
  }

  it('a shop A transaction cannot insert rows for shop B', async () => {
    await expect(
      inShopA((tx) => tx.$executeRaw`INSERT INTO shop_feature_flags (id, "shopId", "flagKey", enabled, "updatedAt") VALUES ('evil', ${b.shopId}, 'help.videos', true, now())`),
    ).rejects.toThrow(/row-level security/);
    await expect(
      inShopA((tx) => tx.$executeRaw`INSERT INTO shop_onboarding_skips (id, "shopId", "itemKey", "skippedByUserId") VALUES ('evil', ${b.shopId}, 'x', 'u')`),
    ).rejects.toThrow(/row-level security/);
  });

  it('support requests and the platform audit log are append-only for the app role', async () => {
    await expect(inShopA((tx) => tx.$executeRaw`DELETE FROM support_requests`)).rejects.toThrow(/permission denied/);
    await expect(appDb.$executeRaw`UPDATE platform_audit_logs SET action = 'x'`).rejects.toThrow(/permission denied/);
    await expect(appDb.$executeRaw`DELETE FROM platform_audit_logs`).rejects.toThrow(/permission denied/);
    await expect(appDb.$executeRaw`DELETE FROM pilot_codes`).rejects.toThrow(/permission denied/);
  });
});

describe('routes: another shop / user', () => {
  it("skips are per shop: A's skip and unskip never touch B", async () => {
    await a.agent.delete('/api/onboarding/skips/print_test').expect(204);
    expect(await adminDb.shopOnboardingSkip.count({ where: { shopId: b.shopId, itemKey: 'print_test' } })).toBe(1);
  });

  it("another user's session id and announcement dismissals are invisible", async () => {
    const bSession = (await b.agent.get('/api/me/sessions')).body.items[0].id as string;
    await a.agent.delete(`/api/me/sessions/${bSession}`).expect(404);
    await b.agent.post('/api/me/announcements/only-b/dismiss').expect(204);
    expect((await a.agent.get('/api/me')).body.dismissedAnnouncementIds).toEqual([]);
  });
});
