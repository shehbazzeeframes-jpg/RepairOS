/**
 * Sprint 6 polish (story Part C, screen spec §14–§15, contract asks 13–15, gaps G17/G18/G21, P4, P6):
 * `hasAny` on every list the empty-state inventory needs, keyset paging where lists used OFFSET, the PO prefill,
 * the request id on every error body (and exposed through CORS), the ticket item `warrantyClaim` flag, and the
 * `ALERT slow-query` log.
 */
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PurchaseOrderPrefill, PurchaseOrderPrefillQuery } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { normaliseSql, PrismaService } from '../src/prisma/prisma.service';
import { APP_URL, type Agent, createTestApp } from './helpers';
import { checkInNew } from './s2';
import { createPart, createService, items, type ShopTeam, shopTeam } from './s3a';
import { key, openSession, sell, ticketWithLine } from './s5';

/** Shop-local "today" for the US shops (America/New_York default) is never more than a day off UTC. */
const today = new Date(Date.now() - 6 * 3_600_000).toISOString().slice(0, 10);
let app: NestExpressApplication;
let adminDb: PrismaClient;
let A: ShopTeam;
/** A fresh shop with nothing in it ("nothing yet"). */
let F: ShopTeam;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  [A, F] = await Promise.all([shopTeam(app, adminDb, 'US', 'S6 Polish A'), shopTeam(app, adminDb, 'US', 'S6 Polish Fresh')]);
  const o = A.owner.agent;
  const t = await checkInNew(o);
  // A skipped outbound SMS (no messaging account in tests): enough for the message log to be "used".
  await adminDb.message.create({ data: { shopId: A.owner.shopId, ticketId: t.id, direction: 'OUTBOUND', channel: 'SMS', status: 'SKIPPED', skipReason: 'NO_ACCOUNT', templateKey: 'general_update' } });
  await A.tech.agent.post('/api/timeclock/clock-in').expect(200);
  await createService(o, { name: 'Polish service', price: { amountMinor: 1000, currency: 'USD' } });
  await createPart(o, { name: 'Polish part', sku: 'POL-1', price: { amountMinor: 1000, currency: 'USD' }, openingStock: 3 });
  const sup = (await o.post('/api/suppliers').send({ name: 'Polish supplier' }).expect(201)).body;
  const poPart = await createPart(o, { name: 'Polish PO part', sku: 'POL-2', price: { amountMinor: 1000, currency: 'USD' } });
  await o.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: poPart.id, qtyOrdered: 1 }] }).expect(201);
  const sid = await openSession(adminDb, o, A.owner.shopId);
  const st = await ticketWithLine(o, 2_000);
  await sell(o, sid, { ticketIds: [st.id] }, { expect: 201 });
  await o.post(`/api/register-sessions/${sid}/close`).set('Idempotency-Key', key()).send({ countedCashMinor: 10_000, leftInDrawerMinor: 10_000, note: 'Count off' }).expect(200);
  const count = (await o.post('/api/stock-counts').send({ scope: 'ALL' }).expect(201)).body;
  await o.post(`/api/stock-counts/${count.id}/cancel`).send({ version: count.version }).expect(200);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

/** [path, a filter that matches nothing] for every list in the empty-state inventory (§14.2) that can be filtered. */
const LISTS: [string, string][] = [
  ['/api/tickets?view=all', 'q=zzzznomatch'],
  ['/api/customers', 'q=zzzznomatch'],
  ['/api/services', 'q=zzzznomatch'],
  ['/api/products', 'q=zzzznomatch'],
  ['/api/suppliers', 'q=zzzznomatch'],
  ['/api/purchase-orders?status=all', 'q=zzzznomatch'],
  ['/api/stock-movements', 'kind=COUNT'],
  ['/api/stock-counts', 'status=POSTED'],
  ['/api/invoices', 'status=void'],
  ['/api/register-sessions', 'from=2001-01-01&to=2001-01-02'],
  ['/api/messages', 'status=FAILED'],
  [`/api/timesheets?from=${today}&to=${today}`, 'needsReview=true'],
  [`/api/audit-events?from=${today}&to=${today}`, 'action=invoice.voided'],
];
const join = (path: string, qs: string) => `${path}${path.includes('?') ? '&' : '?'}${qs}`;
const itemsOf = (body: { items?: unknown[]; staff?: unknown[] }) => body.items ?? body.staff ?? [];

describe('hasAny (G17): "nothing yet" vs "no results"', () => {
  it.each(LISTS)('%s: true with rows, true with a filter that matches nothing, false in a fresh shop', async (path, noMatch) => {
    const all = (await A.owner.agent.get(path).expect(200)).body;
    expect(all.hasAny, path).toBe(true);
    const none = (await A.owner.agent.get(join(path, noMatch)).expect(200)).body;
    expect(itemsOf(none), path).toHaveLength(0);
    expect(none.hasAny, `${path} filtered`).toBe(true);
    // Shop A's rows never make a fresh shop's list look used (tenant isolation of the probe).
    const fresh = (await F.owner.agent.get(path).expect(200)).body;
    if (path.startsWith('/api/audit-events')) expect(fresh.hasAny).toBe(true); // shop.created / member events are always there
    else expect({ path, hasAny: fresh.hasAny }).toEqual({ path, hasAny: false });
  });

  it('respects what the viewer may see: receive-only users and DRAFT purchase orders', async () => {
    const shop = await shopTeam(app, adminDb, 'US', 'S6 Polish PO');
    const sup = (await shop.owner.agent.post('/api/suppliers').send({ name: 'Draft supplier' }).expect(201)).body;
    const part = await createPart(shop.owner.agent, { name: 'Draft part', sku: 'DR-1', price: { amountMinor: 100, currency: 'USD' } });
    await shop.owner.agent.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: part.id, qtyOrdered: 1 }] }).expect(201);
    expect((await shop.owner.agent.get('/api/purchase-orders?status=all').expect(200)).body.hasAny).toBe(true);
    expect((await shop.frontDesk.agent.get('/api/purchase-orders?status=all').expect(200)).body).toMatchObject({ items: [], hasAny: false });
  });
});

describe('keyset paging (P4.2): no OFFSET left on the lists', () => {
  async function pages(agent: Agent, path: string, limit: number): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i += 1) {
      const res: { body: { items: { id: string }[]; nextCursor: string | null } } = await agent.get(join(path, `limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`)).expect(200);
      ids.push(...res.body.items.map((x) => x.id));
      cursor = res.body.nextCursor;
      if (!cursor) break;
    }
    return ids;
  }

  it('products: every sort pages to the same order as one big page, without repeats', async () => {
    const o = A.owner.agent;
    for (const [i, name] of ['beta', 'Alpha', 'alpha', 'Gamma', 'delta', 'Epsilon', 'zeta'].entries()) {
      const p = await createPart(o, { name: `Page ${name}`, sku: `PG-${i}`, price: { amountMinor: 100, currency: 'USD' }, openingStock: i % 3 });
      if (i % 2) await o.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 1, reason: 'FOUND' }).expect(200);
    }
    for (const sort of ['name', 'on_hand', 'last_movement']) {
      const one = await pages(o, `/api/products?sort=${sort}`, 100);
      const paged = await pages(o, `/api/products?sort=${sort}`, 2);
      expect(paged, sort).toEqual(one);
      expect(new Set(paged).size, sort).toBe(paged.length);
      expect(one.length).toBeGreaterThanOrEqual(8);
    }
    // A malformed cursor is a 400, not a 500.
    expect((await o.get('/api/products?cursor=bm9wZQ').expect(400)).body.code).toBe('VALIDATION_FAILED');
  });

  it('stock counts page by (createdAt, id)', async () => {
    const o = A.owner.agent;
    for (let i = 0; i < 3; i += 1) {
      const c = (await o.post('/api/stock-counts').send({ scope: 'ALL' }).expect(201)).body;
      await o.post(`/api/stock-counts/${c.id}/cancel`).send({ version: c.version }).expect(200);
    }
    const one = await pages(o, '/api/stock-counts', 100);
    expect(one.length).toBe(4);
    expect(await pages(o, '/api/stock-counts', 1)).toEqual(one);
  });

  it('every list caps its page size at 100', async () => {
    for (const [path] of LISTS.filter(([p]) => !p.startsWith('/api/timesheets'))) {
      const res = await A.owner.agent.get(join(path, 'limit=101'));
      expect({ path, status: res.status }).toEqual({ path, status: 400 });
    }
  });
});

describe('purchase order prefill (G21, IR2.3)', () => {
  it('parses productId:qty lines (summed, capped), drops unknown/other-shop/archived products, gates cost', async () => {
    const o = A.owner.agent;
    const sup = (await o.post('/api/suppliers').send({ name: 'Prefill supplier' }).expect(201)).body;
    const p1 = await createPart(o, { name: 'Prefill 1', sku: 'PF-1', price: { amountMinor: 900, currency: 'USD' }, cost: { amountMinor: 400, currency: 'USD' } });
    const p2 = await createPart(o, { name: 'Prefill 2', sku: 'PF-2', price: { amountMinor: 900, currency: 'USD' } });
    const archived = await createPart(o, { name: 'Prefill gone', sku: 'PF-3', price: { amountMinor: 900, currency: 'USD' } });
    await o.post(`/api/products/${archived.id}/archive`).send({ version: archived.version }).expect(200);
    const other = await createPart(F.owner.agent, { name: 'Other shop part', sku: 'PF-X', price: { amountMinor: 900, currency: 'USD' } });
    const lines = `${p1.id}:3,${p2.id}:2,${p1.id}:1,${archived.id}:1,${other.id}:5,nope:1`;
    const res = PurchaseOrderPrefill.parse((await o.get(`/api/purchase-orders/prefill?supplierId=${sup.id}&lines=${lines}`).expect(200)).body);
    expect(res.supplier).toEqual({ id: sup.id, name: 'Prefill supplier', archived: false });
    expect(res.lines).toEqual([
      { productId: p1.id, name: 'Prefill 1', sku: 'PF-1', supplierSku: null, quantity: 4, unitCost: { amountMinor: 400, currency: 'USD' } },
      { productId: p2.id, name: 'Prefill 2', sku: 'PF-2', supplierSku: null, quantity: 2, unitCost: { amountMinor: 0, currency: 'USD' } },
    ]);
    expect(res.skipped).toBe(3);
    // Another shop's supplier is not confirmed either.
    const fSup = (await F.owner.agent.post('/api/suppliers').send({ name: 'F supplier' }).expect(201)).body;
    expect((await o.get(`/api/purchase-orders/prefill?supplierId=${fSup.id}&lines=${p1.id}:1`).expect(200)).body.supplier).toBeNull();
    // purchasing.manage only; bad pairs → 400; more than 100 lines → 400.
    await A.frontDesk.agent.get(`/api/purchase-orders/prefill?lines=${p1.id}:1`).expect(403);
    await o.get('/api/purchase-orders/prefill?lines=abc').expect(400);
    const many = Array.from({ length: 101 }, (_, i) => `p${i}:1`).join(',');
    await o.get(`/api/purchase-orders/prefill?lines=${many}`).expect(400);
    expect(PurchaseOrderPrefillQuery.parse({ lines: 'a:0,b:200000' }).lines).toEqual([
      { productId: 'a', quantity: 1 },
      { productId: 'b', quantity: 99_999 },
    ]);
  });
});

describe('request id (G18, P3.2)', () => {
  it('every response has x-request-id; error bodies carry the same id; CORS exposes it', async () => {
    const ok = await A.owner.agent.get('/api/health');
    expect(ok.headers['x-request-id']).toEqual(expect.any(String));
    const nf = await A.owner.agent.get('/api/tickets/does-not-exist').set('x-request-id', 'support-123');
    expect(nf.status).toBe(404);
    expect(nf.headers['x-request-id']).toBe('support-123');
    expect(nf.body).toMatchObject({ code: 'NOT_FOUND', requestId: 'support-123' });
    const bad = await A.owner.agent.post('/api/customers').set('Content-Type', 'application/json').send('{bad');
    expect(bad.body.requestId).toBe(bad.headers['x-request-id']);
    const unauth = await request(app.getHttpServer()).get('/api/dashboard').set('Origin', APP_URL);
    expect(unauth.status).toBe(401);
    expect(unauth.body.requestId).toBe(unauth.headers['x-request-id']);
    expect(String(unauth.headers['access-control-expose-headers']).toLowerCase()).toContain('x-request-id');
  });
});

describe('ticket item warrantyClaim (P6.4, Sprint 5 QA O5)', () => {
  it('every ticket item says whether it is a warranty claim', async () => {
    const t = await checkInNew(A.owner.agent);
    await A.owner.agent
      .post(`/api/tickets/${t.id}/items`)
      .send({ itemsVersion: (await items(A.owner.agent, t.id)).itemsVersion, item: { kind: 'CUSTOM', description: 'Fix', unitPrice: { amountMinor: 1000, currency: 'USD' }, taxClass: 'SERVICES' }, quantity: 1 })
      .expect(201);
    const list = await items(A.owner.agent, t.id);
    expect(list.items[0]).toMatchObject({ warrantyClaim: false });
  });
});

describe('slow-query log (P4.3)', () => {
  it('normalises SQL to one line, at most 500 characters, without parameters', () => {
    expect(normaliseSql('SELECT  *\n  FROM "x"\n WHERE "a" = $1')).toBe('SELECT * FROM "x" WHERE "a" = $1');
    expect(normaliseSql(`SELECT ${'a,'.repeat(400)}1`)).toHaveLength(501);
  });

  it('logs ALERT slow-query with the statement text and no parameter values', async () => {
    const slow = await createTestApp({ slowQueryMs: 5 });
    try {
      const prismaSvc = slow.get(PrismaService);
      // The Nest logger named SlowQuery (pino in production); spied here because Nest's static logger is shared by the
      // test apps of this worker.
      const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      // A statement that sleeps 20 ms with a parameter crosses the threshold.
      await prismaSvc.base.$queryRaw`SELECT pg_sleep(0.02)::text AS z, ${'SecretNeedle'}::text AS needle`;
      const alerts = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.startsWith('ALERT slow-query') && m.includes('pg_sleep'));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatch(/^ALERT slow-query ms=\d+ sql=SELECT pg_sleep\(0\.02\)::text AS z, \$1::text AS needle$/);
      expect(alerts[0]).not.toContain('SecretNeedle');
    } finally {
      vi.restoreAllMocks();
      await slow.close();
    }
  });
});
