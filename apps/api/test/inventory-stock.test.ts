/**
 * Sprint 4 §2 / §4 stock: adjustments, manual receive (Idempotency-Key), ledger + CSV, stock takes, Settings →
 * Inventory, membership low-stock digest, BK6 tax-mode notice, integrity check. Permission matrix O/M/FD/T, cost
 * fields absent for FD/T, tenant isolation, Σ movements = on-hand.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  InventoryProductDetail,
  InventorySettings,
  MeResponse,
  StockCountDetail,
  StockMovementListResponse,
  StockWriteResponse,
  TicketDetail,
} from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StockService } from '../src/inventory/stock.service';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew, newKey } from './s2';
import { shopTeam, type ShopTeam, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let other: ShopTeam;
let seq = 0;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  [team, other] = await Promise.all([shopTeam(app, adminDb, 'US', 'Inv Stock'), shopTeam(app, adminDb, 'US', 'Inv Stock Other')]);
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

async function part(body: Record<string, unknown> = {}, agent = team.owner.agent) {
  const res = await agent.post('/api/products').send({ name: `Stock part ${++seq}`, sku: `STK-${seq}`, price: usd(1000), ...body });
  if (res.status !== 201) throw new Error(`create failed ${res.status} ${JSON.stringify(res.body)}`);
  return InventoryProductDetail.parse(res.body);
}

async function ledgerMatches(productId: string) {
  const [sum, level] = await Promise.all([
    adminDb.stockMovement.aggregate({ where: { productId }, _sum: { quantity: true } }),
    adminDb.stockLevel.findFirst({ where: { productId } }),
  ]);
  expect(sum._sum.quantity ?? 0).toBe(level?.onHand ?? 0);
}

describe('adjust (AD1)', () => {
  it('ADD / REMOVE / SET; below zero refused; note required for OTHER; FD/T forbidden', async () => {
    const p = await part({ openingStock: 5 });
    const add = StockWriteResponse.parse((await team.manager.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 2, reason: 'FOUND' }).expect(200)).body);
    expect(add.product.stock.onHand).toBe(7);
    expect(add.movement).toMatchObject({ kind: 'ADJUSTMENT', quantity: 2, reason: 'FOUND' });
    const rm = (await team.manager.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'REMOVE', quantity: 8, reason: 'DAMAGED' }).expect(409)).body;
    expect(rm).toMatchObject({ code: 'ADJUSTMENT_BELOW_ZERO', details: { available: 7 } });
    await team.manager.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'REMOVE', quantity: 1, reason: 'OTHER' }).expect(400);
    const set = StockWriteResponse.parse((await team.manager.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'SET', countedQuantity: 3 }).expect(200)).body);
    expect(set.movement).toMatchObject({ kind: 'ADJUSTMENT', quantity: -4, reason: 'CORRECTION', onHandAfter: 3 });
    const same = StockWriteResponse.parse((await team.manager.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'SET', countedQuantity: 3 }).expect(200)).body);
    expect(same.movement).toBeNull();
    for (const m of [team.frontDesk, team.tech]) {
      await m.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 1, reason: 'FOUND' }).expect(403);
    }
    expect((await auditOf(adminDb, team.owner.shopId, 'stock.adjusted')).length).toBe(2);
    await ledgerMatches(p.id);
  });

  it('adjusting an untracked product turns tracking on (TRACKING_TURNED_ON)', async () => {
    const p = await part({ trackStock: false });
    const r = StockWriteResponse.parse((await team.owner.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 3, reason: 'FOUND' }).expect(200)).body);
    expect(r.product.stock).toMatchObject({ trackStock: true, onHand: 3 });
    expect(r.warnings.map((w) => w.code)).toEqual(['TRACKING_TURNED_ON']);
  });

  it('Idempotency-Key: a repeat returns the first result and writes nothing', async () => {
    const p = await part();
    const key = newKey();
    const send = () => team.owner.agent.post(`/api/products/${p.id}/adjust`).set('Idempotency-Key', key).send({ mode: 'ADD', quantity: 1, reason: 'FOUND' }).expect(200);
    const [a, b] = await Promise.all([send(), send()]);
    expect(a.body.movement.id).toBe(b.body.movement.id);
    expect(await adminDb.stockMovement.count({ where: { productId: p.id } })).toBe(1);
  });

  it('20 parallel removes of 1 from 10: exactly 10 succeed, never below zero', async () => {
    const p = await part({ openingStock: 10 });
    const res = await Promise.all(
      Array.from({ length: 20 }, () => team.owner.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'REMOVE', quantity: 1, reason: 'DAMAGED' })),
    );
    expect(res.filter((r) => r.status === 200)).toHaveLength(10);
    expect(res.filter((r) => r.status === 409)).toHaveLength(10);
    expect((await adminDb.stockLevel.findFirst({ where: { productId: p.id } }))?.onHand).toBe(0);
    await ledgerMatches(p.id);
  });
});

describe('manual receive (AD2)', () => {
  it('moves the weighted average; cost needs view_cost; FD may not receive (inventory.adjust)', async () => {
    const p = await part({ cost: usd(100), openingStock: 2 });
    const r = StockWriteResponse.parse((await team.manager.agent.post(`/api/products/${p.id}/receive`).send({ quantity: 2, unitCost: usd(300) }).expect(200)).body);
    expect(r.product.costMinor).toBe(200);
    expect(r.movement).toMatchObject({ kind: 'MANUAL_RECEIVE', quantity: 2, unitCostMinor: 300 });
    const zero = StockWriteResponse.parse((await team.manager.agent.post(`/api/products/${p.id}/receive`).send({ quantity: 1, unitCost: usd(0) }).expect(200)).body);
    expect(zero.warnings.map((w) => w.code)).toContain('ZERO_COST_RECEIPT');
    await team.frontDesk.agent.post(`/api/products/${p.id}/receive`).send({ quantity: 1 }).expect(403);
    await team.tech.agent.post(`/api/products/${p.id}/receive`).send({ quantity: 1 }).expect(403);
    expect((await auditOf(adminDb, team.owner.shopId, 'stock.received_manual')).map((e) => e.after)).toContainEqual(expect.objectContaining({ quantity: 1, unitCostMinor: 0 }));
    await ledgerMatches(p.id);
  });
});

describe('ledger (SL1)', () => {
  it('lists newest first with filters and cursor; cost fields absent for FD/T; CSV columns per role', async () => {
    const p = await part({ cost: usd(150), openingStock: 4 });
    await team.owner.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'REMOVE', quantity: 1, reason: 'DAMAGED' }).expect(200);
    await team.owner.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 2, reason: 'FOUND' }).expect(200);
    const all = StockMovementListResponse.parse((await team.manager.agent.get(`/api/stock-movements?productId=${p.id}`).expect(200)).body);
    expect(all.items.map((m) => m.quantity)).toEqual([2, -1, 4]);
    expect(all.items[2]).toMatchObject({ kind: 'IMPORT', unitCostMinor: 150, valueMinor: 600 });
    const page = (await team.manager.agent.get(`/api/stock-movements?productId=${p.id}&limit=2`).expect(200)).body;
    const next = (await team.manager.agent.get(`/api/stock-movements?productId=${p.id}&limit=2&cursor=${page.nextCursor}`).expect(200)).body;
    expect(next.items.map((m: { quantity: number }) => m.quantity)).toEqual([4]);
    const adj = (await team.manager.agent.get(`/api/stock-movements?productId=${p.id}&kind=ADJUSTMENT`).expect(200)).body;
    expect(adj.items).toHaveLength(2);
    for (const m of [team.frontDesk, team.tech]) {
      const list = (await m.agent.get(`/api/stock-movements?productId=${p.id}`).expect(200)).body;
      for (const it of list.items) {
        for (const k of ['unitCostMinor', 'valueMinor', 'avgCostAfterMinor']) expect(it).not.toHaveProperty(k);
      }
      const csv = await m.agent.get(`/api/stock-movements/export.csv?productId=${p.id}`).expect(200);
      expect(csv.headers['content-type']).toMatch(/text\/csv/);
      expect(csv.text.split('\n')[0]).not.toMatch(/unit_cost/);
    }
    const csv = await team.owner.agent.get(`/api/stock-movements/export.csv?productId=${p.id}`).expect(200);
    expect(csv.text.split(/\r?\n/)[0]).toMatch(/unit_cost,value/);
    // other shop sees nothing
    expect((await other.owner.agent.get(`/api/stock-movements?productId=${p.id}`).expect(200)).body.items).toHaveLength(0);
  });
});

describe('stock takes (AD3)', () => {
  it('one open count; save lines; post writes COUNT deltas from expected-at-count; conflicts after post', async () => {
    const a = await part({ openingStock: 5 });
    const b = await part({ openingStock: 2 });
    const c = await part({ trackStock: false });
    await team.frontDesk.agent.post('/api/stock-counts').send({ scope: 'SELECTED', productIds: [a.id] }).expect(403);
    const count = StockCountDetail.parse((await team.manager.agent.post('/api/stock-counts').send({ scope: 'SELECTED', productIds: [a.id, b.id, c.id] }).expect(201)).body);
    expect(count.lines).toHaveLength(3);
    const dup = (await team.owner.agent.post('/api/stock-counts').send({ scope: 'ALL' }).expect(409)).body;
    expect(dup).toMatchObject({ code: 'STOCK_COUNT_OPEN', details: { countId: count.id } });
    await team.manager.agent.put(`/api/stock-counts/${count.id}/lines/${a.id}`).send({ countedQty: 4 }).expect(200);
    await team.manager.agent.put(`/api/stock-counts/${count.id}/lines/${c.id}`).send({ add: 1 }).expect(200);
    const line = (await team.manager.agent.put(`/api/stock-counts/${count.id}/lines/${c.id}`).send({ add: 1 }).expect(200)).body;
    expect(line.countedQty).toBe(2);
    // stock moves after counting: the delta is still counted − expected-at-count
    await team.owner.agent.post(`/api/products/${a.id}/adjust`).send({ mode: 'REMOVE', quantity: 1, reason: 'DAMAGED' }).expect(200);
    const posted = StockCountDetail.parse(
      (await team.manager.agent.post(`/api/stock-counts/${count.id}/post`).send({ version: count.version, setUncountedToZero: false }).expect(200)).body,
    );
    expect(posted.status).toBe('POSTED');
    expect((await adminDb.stockLevel.findFirst({ where: { productId: a.id } }))?.onHand).toBe(3); // 5 −1 (adjust) −1 (count)
    expect((await adminDb.stockLevel.findFirst({ where: { productId: b.id } }))?.onHand).toBe(2); // uncounted, skipped
    expect((await adminDb.product.findUnique({ where: { id: c.id } }))?.trackStock).toBe(true);
    expect((await adminDb.stockLevel.findFirst({ where: { productId: c.id } }))?.onHand).toBe(2);
    const late = (await team.owner.agent.put(`/api/stock-counts/${count.id}/lines/${b.id}`).send({ countedQty: 1 }).expect(409)).body;
    expect(late).toMatchObject({ code: 'STOCK_COUNT_NOT_OPEN', details: { status: 'POSTED', postedByName: 'Maria Manager' } });
    await team.owner.agent.post(`/api/stock-counts/${count.id}/post`).send({ version: posted.version, setUncountedToZero: false }).expect(409);
    for (const p of [a, b, c]) await ledgerMatches(p.id);
    // FD/T never see variance values; tech has no inventory.adjust at all
    await team.tech.agent.get(`/api/stock-counts/${count.id}`).expect(403);
    await other.owner.agent.get(`/api/stock-counts/${count.id}`).expect(404);
  });

  it('setUncountedToZero zeroes uncounted lines; cancel; stale version', async () => {
    const a = await part({ openingStock: 3 });
    const count = StockCountDetail.parse((await team.owner.agent.post('/api/stock-counts').send({ scope: 'SELECTED', productIds: [a.id] }).expect(201)).body);
    await team.owner.agent.post(`/api/stock-counts/${count.id}/post`).send({ version: count.version + 1, setUncountedToZero: true }).expect(409);
    await team.owner.agent.post(`/api/stock-counts/${count.id}/post`).send({ version: count.version, setUncountedToZero: true }).expect(200);
    expect((await adminDb.stockLevel.findFirst({ where: { productId: a.id } }))?.onHand).toBe(0);
    const c2 = StockCountDetail.parse((await team.owner.agent.post('/api/stock-counts').send({ scope: 'ALL' }).expect(201)).body);
    const cancelled = StockCountDetail.parse((await team.owner.agent.post(`/api/stock-counts/${c2.id}/cancel`).send({ version: c2.version }).expect(200)).body);
    expect(cancelled.status).toBe('CANCELLED');
    const list = (await team.owner.agent.get('/api/stock-counts').expect(200)).body;
    expect(list.items[0].id).toBe(c2.id);
    await ledgerMatches(a.id);
  });
});

describe('Settings → Inventory, membership digest, tax-mode notice (BK6)', () => {
  it('GET settings.view / PATCH settings.manage with version', async () => {
    const s = InventorySettings.parse((await team.manager.agent.get('/api/shop/inventory-settings').expect(200)).body);
    await team.frontDesk.agent.get('/api/shop/inventory-settings').expect(403);
    await team.tech.agent.patch('/api/shop/inventory-settings').send({ version: s.version, preventNegativeStock: true }).expect(403);
    const u = InventorySettings.parse(
      (await team.manager.agent.patch('/api/shop/inventory-settings').send({ version: s.version, skuPrefixPart: 'PT-' }).expect(200)).body,
    );
    expect(u).toMatchObject({ skuPrefixPart: 'PT-', version: s.version + 1 });
    await team.manager.agent.patch('/api/shop/inventory-settings').send({ version: s.version, skuPrefixPart: 'X-' }).expect(409);
    expect((await team.manager.agent.get('/api/products/sku-suggestion').expect(200)).body.sku).toMatch(/^PT-/);
    expect((await auditOf(adminDb, team.owner.shopId, 'shop.inventory_settings_updated')).length).toBeGreaterThan(0);
  });

  it('PATCH /api/me/memberships/:id: own membership only', async () => {
    const me = MeResponse.parse((await team.tech.agent.get('/api/me').expect(200)).body);
    const mine = me.memberships[0]!;
    const r = (await team.tech.agent.patch(`/api/me/memberships/${mine.membershipId}`).send({ lowStockDigest: false }).expect(200)).body;
    expect(r).toEqual({ membershipId: mine.membershipId, shopId: team.owner.shopId, lowStockDigest: false });
    const again = MeResponse.parse((await team.tech.agent.get('/api/me').expect(200)).body);
    expect(again.memberships[0]!.lowStockDigest).toBe(false);
    await team.frontDesk.agent.patch(`/api/me/memberships/${mine.membershipId}`).send({ lowStockDigest: true }).expect(404);
    await other.owner.agent.patch(`/api/me/memberships/${mine.membershipId}`).send({ lowStockDigest: true }).expect(404);
  });

  it('tax-mode flip sets the notice (counts services/products entered before); dismiss is audited; FD/T forbidden', async () => {
    const t = other;
    await part({}, t.owner.agent);
    expect((await t.owner.agent.get('/api/shop/tax-mode-notice').expect(200)).body).toBeNull();
    const shop = await adminDb.shop.findUnique({ where: { id: t.owner.shopId } });
    await t.owner.agent.patch('/api/shop/tax-settings').send({ pricesIncludeTax: !shop!.pricesIncludeTax }).expect(200);
    const n = (await t.manager.agent.get('/api/shop/tax-mode-notice').expect(200)).body;
    expect(n).toMatchObject({ enteredIncludingTax: shop!.pricesIncludeTax });
    expect(n.products).toBeGreaterThanOrEqual(1);
    await t.frontDesk.agent.get('/api/shop/tax-mode-notice').expect(403);
    await t.tech.agent.post('/api/shop/tax-mode-notice/dismiss').expect(403);
    await t.manager.agent.post('/api/shop/tax-mode-notice/dismiss').expect(204);
    expect((await t.owner.agent.get('/api/shop/tax-mode-notice').expect(200)).body).toBeNull();
    expect((await auditOf(adminDb, t.owner.shopId, 'shop.tax_mode_notice_dismissed'))[0]?.before).toMatchObject({ pricesEnteredIncludingTax: shop!.pricesIncludeTax });
    // Flipping back before dismissing clears the notice instead.
    await t.owner.agent.patch('/api/shop/tax-settings').send({ pricesIncludeTax: shop!.pricesIncludeTax }).expect(200);
    await t.owner.agent.patch('/api/shop/tax-settings').send({ pricesIncludeTax: !shop!.pricesIncludeTax }).expect(200);
    expect((await t.owner.agent.get('/api/shop/tax-mode-notice').expect(200)).body).toBeNull();
  });
});

describe('BK5 signature modes on TicketDetail', () => {
  it('a front desk user without settings.view sees pickup REQUIRED on the ticket', async () => {
    const t = other;
    await t.owner.agent.patch('/api/shop/quote-settings').send({ pickupSignature: 'REQUIRED' }).expect(200);
    await t.frontDesk.agent.get('/api/shop/quote-settings').expect(403);
    const ticket = await checkInNew(t.frontDesk.agent);
    const d = TicketDetail.parse((await t.frontDesk.agent.get(`/api/tickets/${ticket.id}`).expect(200)).body);
    expect(d.signatureModes.pickup).toBe('REQUIRED');
  });
});

describe('integrity check (SL2)', () => {
  it('reports no problems for a consistent ledger and finds a tampered level', async () => {
    const svc = app.get(StockService);
    const p = await part({ openingStock: 2 });
    expect((await svc.integrityCheck(team.owner.shopId)).filter((x) => x.productId === p.id)).toHaveLength(0);
    await adminDb.$executeRaw`UPDATE "stock_levels" SET "onHand" = 9 WHERE "productId" = ${p.id}`;
    const problems = await svc.integrityCheck(team.owner.shopId);
    expect(problems.find((x) => x.productId === p.id)).toMatchObject({ onHand: 9, ledger: 2 });
    await adminDb.$executeRaw`UPDATE "stock_levels" SET "onHand" = 2 WHERE "productId" = ${p.id}`;
  });
});

describe('tenant isolation', () => {
  it('another shop’s product ids are 404 on adjust / receive / count lines', async () => {
    const p = await part({ openingStock: 1 });
    await other.owner.agent.post(`/api/products/${p.id}/adjust`).send({ mode: 'ADD', quantity: 1, reason: 'FOUND' }).expect(404);
    await other.owner.agent.post(`/api/products/${p.id}/receive`).send({ quantity: 1 }).expect(404);
    const theirCount = (await other.owner.agent.post('/api/stock-counts').send({ scope: 'ALL' }).expect(201)).body;
    await other.owner.agent.put(`/api/stock-counts/${theirCount.id}/lines/${p.id}`).send({ countedQty: 1 }).expect(404);
    await other.owner.agent.post(`/api/stock-counts/${theirCount.id}/cancel`).send({ version: theirCount.version }).expect(200);
    await ledgerMatches(p.id);
  });
});
