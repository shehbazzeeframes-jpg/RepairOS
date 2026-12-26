/**
 * Sprint 4 purchasing API (story §7 suppliers, §8 purchase orders and receiving, §9 LS1/LS2/LS4; rulings R1–R4),
 * real Postgres with the app role:
 *  - every route per role (O/M/FD/T), cost fields absent without `inventory.view_cost` (C18), receive-only users see
 *    no DRAFTs and no internal note (R1, G8);
 *  - suppliers: duplicate active names, phone normalisation, version, archive/restore;
 *  - POs: gapless numbers (also under concurrency and failed creates), default costs, edit rules, the state machine;
 *  - receiving: partial / over (confirmOver) / close short, average cost, tracking auto-on, Idempotency-Key repeats,
 *    concurrent receipts (no double receive), Σ movements = on-hand;
 *  - low stock, summary, create-from-low-stock, print data; cross-shop 404s.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { InventoryProductListResponse, type LowStockResponse, type PurchaseOrderDetail, type ReceivePurchaseOrderResponse, type Supplier } from '@repairos/contracts';
import { PrismaClient, stockIntegrityCheck } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf, ownerWithShop, type OwnerWithShop } from './fixtures';
import { type Agent, createTestApp } from './helpers';
import { newKey } from './s2';
import { shopTeam, type ShopTeam, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let other: OwnerWithShop;
let O: Agent, M: Agent, FD: Agent, T: Agent;

const COST_KEYS = new Set(['costMinor', 'unitCostMinor', 'lineTotalMinor', 'totalCostMinor', 'valueMinor', 'stockValueMinor', 'avgCostAfterMinor']);
/** Every cost key anywhere in a JSON body (C18: absent, not null). */
function costKeysIn(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => costKeysIn(v, found));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (COST_KEYS.has(k)) found.push(k);
      costKeysIn(v, found);
    }
  }
  return found;
}

let seq = 0;
async function product(shopId: string, extra: Record<string, unknown> = {}) {
  seq += 1;
  return adminDb.product.create({
    data: {
      shopId,
      name: `Part ${seq}`,
      sku: `PO-T-${seq}`,
      priceMinor: 2000,
      createdByUserId: team.owner.userId,
      searchText: `part ${seq} po-t-${seq}`,
      trackStock: true,
      ...extra,
    },
  });
}

async function supplier(agent: Agent, name: string, extra: Record<string, unknown> = {}): Promise<Supplier> {
  const res = await agent.post('/api/suppliers').send({ name, ...extra });
  if (res.status !== 201) throw new Error(`supplier: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as Supplier;
}

async function newPo(agent: Agent, supplierId: string, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}): Promise<PurchaseOrderDetail> {
  const res = await agent.post('/api/purchase-orders').send({ supplierId, lines, ...extra });
  if (res.status !== 201) throw new Error(`po: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as PurchaseOrderDetail;
}

async function ordered(agent: Agent, po: PurchaseOrderDetail): Promise<PurchaseOrderDetail> {
  return (await agent.post(`/api/purchase-orders/${po.id}/order`).send({ version: po.version }).expect(200)).body as PurchaseOrderDetail;
}

const get = async (agent: Agent, id: string) => (await agent.get(`/api/purchase-orders/${id}`).expect(200)).body as PurchaseOrderDetail;

const onHand = async (productId: string) => (await adminDb.stockLevel.findFirst({ where: { productId } }))?.onHand ?? 0;
const integrity = (shopId: string) => stockIntegrityCheck(adminDb, shopId);

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'Purchasing Shop');
  other = await ownerWithShop(app, { country: 'GB', shopName: 'Other Purchasing Shop' });
  O = team.owner.agent;
  M = team.manager.agent;
  FD = team.frontDesk.agent;
  T = team.tech.agent;
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

// ---------------------------------------------------------------------------------------------------------------------

describe('suppliers (SU1)', () => {
  it('creates with a normalised phone, refuses duplicate active names (case-insensitive) and bad phones', async () => {
    const s = await supplier(O, 'Mobile Sentrix', { phone: '(212) 555-0142', email: 'Orders@Sentrix.test', leadTimeDays: 3 });
    expect(s).toMatchObject({ name: 'Mobile Sentrix', phone: '+12125550142', email: 'orders@sentrix.test', leadTimeDays: 3, openPoCount: 0, archivedAt: null });
    const dup = await O.post('/api/suppliers').send({ name: '  mobile sentrix ' }).expect(409);
    expect(dup.body.code).toBe('SUPPLIER_DUPLICATE');
    const bad = await O.post('/api/suppliers').send({ name: 'Bad Phone', phone: '12' }).expect(400);
    expect(bad.body.issues[0].path).toEqual(['phone']);
    const audit = await auditOf(adminDb, team.owner.shopId, 'supplier.created');
    expect(audit.find((e) => e.entityId === s.id)?.after).toEqual({ name: 'Mobile Sentrix' });
  });

  it('edits with version (STALE_RECORD), audits changed field names only, archives and restores', async () => {
    const s = await supplier(M, 'Injured Gadgets');
    const e = (await M.patch(`/api/suppliers/${s.id}`).send({ version: s.version, contactName: 'Dana', accountNumber: 'ACC-9' }).expect(200)).body as Supplier;
    expect(e).toMatchObject({ contactName: 'Dana', accountNumber: 'ACC-9', version: s.version + 1 });
    expect((await M.patch(`/api/suppliers/${s.id}`).send({ version: s.version, notes: 'x' }).expect(409)).body.code).toBe('STALE_RECORD');
    const upd = (await auditOf(adminDb, team.owner.shopId, 'supplier.updated')).find((x) => x.entityId === s.id);
    expect(upd?.after).toEqual({ fields: ['contactName', 'accountNumber'] });

    const a = (await M.post(`/api/suppliers/${s.id}/archive`).send({ version: e.version }).expect(200)).body as Supplier;
    expect(a.archivedAt).not.toBeNull();
    expect((await M.post(`/api/suppliers/${s.id}/archive`).send({ version: a.version }).expect(409)).body.code).toBe('SUPPLIER_ARCHIVED');
    // The name is free again while archived; restoring then collides.
    const twin = await supplier(M, 'injured gadgets');
    expect((await M.post(`/api/suppliers/${s.id}/restore`).send({ version: a.version }).expect(409)).body.code).toBe('SUPPLIER_DUPLICATE');
    const ta = (await M.post(`/api/suppliers/${twin.id}/archive`).send({ version: twin.version }).expect(200)).body as Supplier;
    const r = (await M.post(`/api/suppliers/${s.id}/restore`).send({ version: a.version }).expect(200)).body as Supplier;
    expect(r.archivedAt).toBeNull();
    expect(ta.archivedAt).not.toBeNull();
    for (const action of ['supplier.archived', 'supplier.restored']) {
      expect((await auditOf(adminDb, team.owner.shopId, action)).some((x) => x.entityId === s.id)).toBe(true);
    }
  });

  it('lists (manager) with counts, search and cursor; names=1 for every inventory.view role; full list refused to FD/T', async () => {
    const list = await O.get('/api/suppliers?limit=1').expect(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.nextCursor).toEqual(expect.any(String));
    const next = await O.get(`/api/suppliers?limit=1&cursor=${list.body.nextCursor}`).expect(200);
    expect(next.body.items[0].id).not.toBe(list.body.items[0].id);
    expect((await O.get('/api/suppliers?q=sentrix').expect(200)).body.items.map((s: Supplier) => s.name)).toEqual(['Mobile Sentrix']);
    const archived = (await O.get('/api/suppliers?archived=archived').expect(200)).body.items as Supplier[];
    expect(archived.every((s) => s.archivedAt !== null)).toBe(true);

    for (const agent of [O, M, FD, T]) {
      const names = (await agent.get('/api/suppliers?names=1').expect(200)).body.items as { id: string; name: string; archived: boolean }[];
      expect(names.length).toBeGreaterThan(0);
      expect(names.every((n) => Object.keys(n).sort().join() === 'archived,id,name' && !n.archived)).toBe(true);
    }
    for (const agent of [FD, T]) {
      await agent.get('/api/suppliers').expect(403);
      await agent.post('/api/suppliers').send({ name: 'Nope' }).expect(403);
    }
    const anyId = list.body.items[0].id as string;
    await FD.get(`/api/suppliers/${anyId}`).expect(403);
    await T.patch(`/api/suppliers/${anyId}`).send({ version: 1, notes: 'x' }).expect(403);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('purchase orders: create, numbers, edit, transitions (PO1, PO2)', () => {
  let sup: Supplier;
  beforeAll(async () => {
    sup = await supplier(O, 'Numbers Ltd');
  });

  it('needs ≥ 1 line (D7), an active supplier and active products; numbers are gapless and never burnt by a failed create', async () => {
    expect((await O.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [] }).expect(409)).body.code).toBe('PO_EMPTY');
    const p = await product(team.owner.shopId, { costMinor: 1500, supplierSku: 'SUP-1' });
    const archived = await product(team.owner.shopId, { archivedAt: new Date() });
    expect((await O.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: archived.id, qtyOrdered: 1 }] }).expect(409)).body.code).toBe(
      'PRODUCT_ARCHIVED',
    );
    const otherShopProduct = await product(other.shopId);
    expect((await O.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: otherShopProduct.id, qtyOrdered: 1 }] }).expect(400)).body.code).toBe(
      'VALIDATION_FAILED',
    );
    const dupe = await O.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: p.id, qtyOrdered: 1 }, { productId: p.id, qtyOrdered: 2 }] });
    expect(dupe.status).toBe(400);
    const tooBig = await O.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: p.id, qtyOrdered: 99_999, unitCost: usd(100_000_000) }] });
    expect(tooBig.status).toBe(400);
    expect((await O.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: p.id, qtyOrdered: 1, unitCost: { amountMinor: 100, currency: 'GBP' } }] })).status).toBe(400);

    const first = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 4 }], { expectedAt: '2030-01-15', supplierNote: 'Ship fast', internalNote: 'Haggle' });
    expect(first).toMatchObject({ status: 'DRAFT', numberLabel: 'PO-0001', number: 1, supplierName: 'Numbers Ltd', expectedAt: '2030-01-15', totalCostMinor: 6000 });
    // PO1.2: default cost = average (no earlier PO), supplier SKU = the product's.
    expect(first.lines[0]).toMatchObject({ qtyOrdered: 4, qtyReceived: 0, unitCostMinor: 1500, lineTotalMinor: 6000, supplierSku: 'SUP-1', description: p.name });
    expect(first.allowed).toEqual({ edit: true, order: true, receive: true, close: false, cancel: true, print: true });

    // Archived supplier.
    const gone = await supplier(O, 'Gone Supplies');
    await O.post(`/api/suppliers/${gone.id}/archive`).send({ version: gone.version }).expect(200);
    expect((await O.post('/api/purchase-orders').send({ supplierId: gone.id, lines: [{ productId: p.id, qtyOrdered: 1 }] }).expect(409)).body.code).toBe('SUPPLIER_ARCHIVED');

    // Next cost default = the last PO unit cost from this supplier.
    await O.patch(`/api/purchase-orders/${first.id}`).send({ version: first.version, lines: [{ id: first.lines[0]!.id, productId: p.id, qtyOrdered: 4, unitCost: usd(1400) }] }).expect(200);
    const second = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }]);
    expect(second.numberLabel).toBe('PO-0002');
    expect(second.lines[0]!.unitCostMinor).toBe(1400);
    expect((await auditOf(adminDb, team.owner.shopId, 'purchase_order.created')).find((e) => e.entityId === first.id)?.after).toEqual({ number: 1, supplierId: sup.id });

    for (const agent of [FD, T]) await agent.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: p.id, qtyOrdered: 1 }] }).expect(403);
  });

  it('gapless numbers under concurrency (with refused creates mixed in)', async () => {
    const p = await product(team.owner.shopId);
    const archived = await product(team.owner.shopId, { archivedAt: new Date() });
    const before = await adminDb.purchaseOrder.count({ where: { shopId: team.owner.shopId } });
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        (i % 4 === 3 ? M : O).post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: i % 3 === 2 ? archived.id : p.id, qtyOrdered: 1 }] }),
      ),
    );
    const ok = results.filter((r) => r.status === 201).length;
    expect(ok).toBe(8);
    expect(results.filter((r) => r.status === 409).length).toBe(4);
    const numbers = (await adminDb.purchaseOrder.findMany({ where: { shopId: team.owner.shopId }, select: { number: true }, orderBy: { number: 'asc' } })).map((r) => r.number);
    expect(numbers).toEqual(Array.from({ length: before + ok }, (_, i) => i + 1));
  });

  it('edit rules: DRAFT everything; ordered = supplier fixed, qty ≥ received, received lines stay; read-only after', async () => {
    const [a, b, c] = [await product(team.owner.shopId), await product(team.owner.shopId), await product(team.owner.shopId)];
    const sup2 = await supplier(O, 'Edit Supplier 2');
    let po = await newPo(O, sup.id, [
      { productId: a.id, qtyOrdered: 5, unitCost: usd(100) },
      { productId: b.id, qtyOrdered: 2, unitCost: usd(200) },
    ]);
    // DRAFT: supplier change, lines replaced (b removed, c added), header.
    po = (
      await O.patch(`/api/purchase-orders/${po.id}`)
        .send({ version: po.version, supplierId: sup2.id, expectedAt: '2031-02-03', lines: [{ id: po.lines[0]!.id, productId: a.id, qtyOrdered: 6 }, { productId: c.id, qtyOrdered: 1, unitCost: usd(50) }] })
        .expect(200)
    ).body;
    expect(po).toMatchObject({ supplierName: 'Edit Supplier 2', expectedAt: '2031-02-03', totalCostMinor: 650, lineCount: 2 });
    expect(po.lines.map((l) => [l.product.id, l.qtyOrdered, l.unitCostMinor, l.position])).toEqual([
      [a.id, 6, 100, 0],
      [c.id, 1, 50, 1],
    ]);
    expect((await O.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version - 1, internalNote: 'x' }).expect(409)).body.code).toBe('STALE_RECORD');
    expect((await O.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version, lines: [] }).expect(409)).body.code).toBe('PO_EMPTY');

    po = await ordered(O, po);
    expect(po.status).toBe('ORDERED');
    expect(po.orderedAt).not.toBeNull();
    expect((await O.post(`/api/purchase-orders/${po.id}/order`).send({ version: po.version }).expect(409)).body.code).toBe('PO_STATE_INVALID');
    expect((await O.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version, supplierId: sup.id }).expect(409)).body.code).toBe('PO_STATE_INVALID');
    const rec = (await O.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 4 }] }).expect(201))
      .body as ReceivePurchaseOrderResponse;
    po = rec.purchaseOrder;
    const lineA = po.lines[0]!;
    const low = await O.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version, lines: [{ id: lineA.id, productId: a.id, qtyOrdered: 3 }, { id: po.lines[1]!.id, productId: c.id, qtyOrdered: 1 }] });
    expect(low.status).toBe(400);
    expect(low.body.issues[0]).toMatchObject({ path: ['lines', 0, 'qtyOrdered'], message: "4 received; can't go lower" });
    expect((await O.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version, lines: [{ id: po.lines[1]!.id, productId: c.id, qtyOrdered: 1 }] }).expect(400)).body.code).toBe(
      'VALIDATION_FAILED',
    );
    // Ordered/partly: add a line, change cost of the rest, remove an unreceived line.
    po = (
      await O.patch(`/api/purchase-orders/${po.id}`)
        .send({ version: po.version, lines: [{ id: lineA.id, productId: a.id, qtyOrdered: 4, unitCost: usd(120) }, { productId: b.id, qtyOrdered: 3, unitCost: usd(10) }] })
        .expect(200)
    ).body;
    expect(po.lines.map((l) => [l.product.id, l.qtyOrdered, l.qtyReceived])).toEqual([
      [a.id, 4, 4],
      [b.id, 3, 0],
    ]);
    expect(po.status).toBe('PARTIALLY_RECEIVED');
    // Cancel refused once something was received; close short instead.
    expect((await O.post(`/api/purchase-orders/${po.id}/cancel`).send({ version: po.version }).expect(409)).body.code).toBe('PO_STATE_INVALID');
    po = (await M.post(`/api/purchase-orders/${po.id}/close`).send({ version: po.version }).expect(200)).body;
    expect(po).toMatchObject({ status: 'RECEIVED', closedShort: true });
    expect(po.receivedAt).not.toBeNull();
    expect((await auditOf(adminDb, team.owner.shopId, 'purchase_order.closed')).find((e) => e.entityId === po.id)?.after).toMatchObject({ shortUnits: 3 });
    expect(po.allowed).toEqual({ edit: false, order: false, receive: false, close: false, cancel: false, print: true });
    expect((await O.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version, internalNote: 'late' }).expect(409)).body.code).toBe('PO_STATE_INVALID');
    expect((await O.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[1]!.id, quantity: 1 }] }).expect(409)).body.code).toBe(
      'PO_STATE_INVALID',
    );
    expect((await O.post(`/api/purchase-orders/${po.id}/close`).send({ version: po.version }).expect(409)).body.code).toBe('PO_STATE_INVALID');
    expect(await integrity(team.owner.shopId)).toEqual([]);
  });

  it('cancel: DRAFT or ORDERED with nothing received; reason not stored in the audit', async () => {
    const p = await product(team.owner.shopId);
    const d = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }]);
    const c = (await O.post(`/api/purchase-orders/${d.id}/cancel`).send({ version: d.version, reason: 'Found cheaper' }).expect(200)).body as PurchaseOrderDetail;
    expect(c).toMatchObject({ status: 'CANCELLED' });
    expect(c.cancelledAt).not.toBeNull();
    const e = (await auditOf(adminDb, team.owner.shopId, 'purchase_order.cancelled')).find((x) => x.entityId === d.id);
    expect(e?.after).toEqual({ number: d.number, supplierId: sup.id, reasonGiven: true });
    expect((await O.post(`/api/purchase-orders/${d.id}/cancel`).send({ version: c.version }).expect(409)).body.code).toBe('PO_STATE_INVALID');
    const o = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }]));
    expect((await O.post(`/api/purchase-orders/${o.id}/cancel`).send({ version: o.version }).expect(200)).body.status).toBe('CANCELLED');
    expect((await auditOf(adminDb, team.owner.shopId, 'purchase_order.ordered')).some((x) => x.entityId === o.id)).toBe(true);
    for (const agent of [FD, T]) {
      await agent.post(`/api/purchase-orders/${o.id}/cancel`).send({ version: 1 }).expect(403);
      await agent.post(`/api/purchase-orders/${o.id}/order`).send({ version: 1 }).expect(403);
      await agent.post(`/api/purchase-orders/${o.id}/close`).send({ version: 1 }).expect(403);
      await agent.patch(`/api/purchase-orders/${o.id}`).send({ version: 1 }).expect(403);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('receiving (PO3, R1, C26, C29)', () => {
  let sup: Supplier;
  beforeAll(async () => {
    sup = await supplier(O, 'Receiving Co');
  });

  it('partial then rest: movements, weighted average, tracking auto-on, status, audit; over-receipt needs confirmOver', async () => {
    const p = await product(team.owner.shopId, { trackStock: false, costMinor: 1000 });
    const q = await product(team.owner.shopId, { costMinor: null });
    let po = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 10, unitCost: usd(1300) }, { productId: q.id, qtyOrdered: 2, unitCost: usd(500) }]));
    const [lp, lq] = po.lines;
    const r1 = await O.post(`/api/purchase-orders/${po.id}/receipts`)
      .set('Idempotency-Key', newKey())
      .send({ version: po.version, note: 'INV-1', lines: [{ lineId: lp!.id, quantity: 4, unitCost: usd(1200) }, { lineId: lq!.id, quantity: 0 }] })
      .expect(201);
    const body = r1.body as ReceivePurchaseOrderResponse;
    expect(body.purchaseOrder.status).toBe('PARTIALLY_RECEIVED');
    expect(body.receipt).toMatchObject({ number: 1, note: 'INV-1', lines: [{ purchaseOrderLineId: lp!.id, productId: p.id, quantity: 4, unitCostMinor: 1200 }] });
    expect(body.labelItems).toEqual([{ productId: p.id, quantity: 4 }]);
    expect(body.warnings).toEqual([expect.objectContaining({ code: 'TRACKING_TURNED_ON', productId: p.id, onHandAfter: 4 })]);
    const prod = await adminDb.product.findUniqueOrThrow({ where: { id: p.id } });
    // Untracked → tracked; on-hand before 0, so the average becomes the receipt cost (§2.3).
    expect(prod).toMatchObject({ trackStock: true, costMinor: 1200 });
    const mv = await adminDb.stockMovement.findMany({ where: { purchaseOrderId: po.id } });
    expect(mv).toEqual([expect.objectContaining({ kind: 'RECEIVE_PO', quantity: 4, unitCostMinor: 1200, avgCostAfterMinor: 1200, receiptId: body.receipt.id, purchaseOrderLineId: lp!.id })]);

    // Over-receipt: refused without confirmation, with the line in the issues.
    po = body.purchaseOrder;
    const over = await O.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: lp!.id, quantity: 8 }, { lineId: lq!.id, quantity: 2 }] }).expect(409);
    expect(over.body).toMatchObject({ code: 'CONFLICT', issues: [{ path: ['lines', 0, 'quantity'], message: '2 more than ordered' }] });
    const r2 = (
      await O.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, confirmOver: true, lines: [{ lineId: lp!.id, quantity: 8 }, { lineId: lq!.id, quantity: 2 }] }).expect(201)
    ).body as ReceivePurchaseOrderResponse;
    expect(r2.purchaseOrder.status).toBe('RECEIVED');
    expect(r2.purchaseOrder.receivedAt).not.toBeNull();
    expect(r2.purchaseOrder.lines.map((l) => l.qtyReceived)).toEqual([12, 2]);
    expect(r2.purchaseOrder.receipts.map((r) => r.number)).toEqual([1, 2]);
    expect(r2.purchaseOrder.unitsReceived).toBe(14);
    // (4 × 1200 + 8 × 1300) / 12 = 1266.67 → 1267; unknown average → receipt cost.
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p.id } })).costMinor).toBe(1267);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: q.id } })).costMinor).toBe(500);
    expect(await onHand(p.id)).toBe(12);
    expect(await onHand(q.id)).toBe(2);
    const audits = (await auditOf(adminDb, team.owner.shopId, 'purchase_order.received')).filter((e) => e.entityId === po.id);
    expect(audits.map((a) => a.after)).toEqual([
      expect.objectContaining({ receiptNumber: 1, lines: 1, units: 4, status: 'PARTIALLY_RECEIVED' }),
      expect.objectContaining({ receiptNumber: 2, lines: 2, units: 10, status: 'RECEIVED' }),
    ]);
    expect(await integrity(team.owner.shopId)).toEqual([]);
  });

  it('a manager can receive a DRAFT directly (marks it ordered); zero-cost receipts warn; bad lines are 400', async () => {
    const p = await product(team.owner.shopId);
    let po = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 4, unitCost: usd(1000) }]);
    po = ((await M.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 2 }] }).expect(201)).body as ReceivePurchaseOrderResponse)
      .purchaseOrder;
    expect(po.status).toBe('PARTIALLY_RECEIVED');
    expect(po.orderedAt).not.toBeNull();
    expect((await auditOf(adminDb, team.owner.shopId, 'purchase_order.ordered')).some((e) => e.entityId === po.id)).toBe(true);
    const free = (await M.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 2, unitCost: usd(0) }] }).expect(201))
      .body as ReceivePurchaseOrderResponse;
    expect(free.warnings).toEqual([expect.objectContaining({ code: 'ZERO_COST_RECEIPT', productId: p.id })]);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p.id } })).costMinor).toBe(500);
    po = free.purchaseOrder;
    const other2 = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }]);
    const bad = await M.post(`/api/purchase-orders/${other2.id}/receipts`).send({ version: other2.version, lines: [{ lineId: po.lines[0]!.id, quantity: 1 }] }).expect(400);
    expect(bad.body.issues[0].path).toEqual(['lines', 0, 'lineId']);
    await M.post(`/api/purchase-orders/${other2.id}/receipts`).send({ version: other2.version, lines: [{ lineId: other2.lines[0]!.id, quantity: 0 }] }).expect(400);
    await M.post(`/api/purchase-orders/${other2.id}/receipts`).set('Idempotency-Key', 'bad key!').send({ version: other2.version, lines: [{ lineId: other2.lines[0]!.id, quantity: 1 }] }).expect(400);
  });

  it('front desk (purchasing.receive): no DRAFTs, no costs, no internal note; receives at the line cost; may over-receive after confirmation', async () => {
    const p = await product(team.owner.shopId, { costMinor: 800 });
    const draft = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }], { internalNote: 'secret price' });
    let po = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 3, unitCost: usd(900) }], { internalNote: 'secret price', supplierNote: 'Hello' }));

    const list = (await FD.get('/api/purchase-orders?status=all&limit=100').expect(200)).body;
    expect(list.items.some((x: { id: string }) => x.id === draft.id)).toBe(false);
    expect(list.items.some((x: { id: string }) => x.id === po.id)).toBe(true);
    expect(list.items.every((x: { status: string }) => x.status !== 'DRAFT')).toBe(true);
    expect((await FD.get('/api/purchase-orders?status=DRAFT').expect(200)).body.items).toEqual([]);
    expect(costKeysIn(list)).toEqual([]);
    await FD.get(`/api/purchase-orders/${draft.id}`).expect(404);
    await FD.post(`/api/purchase-orders/${draft.id}/receipts`).send({ version: draft.version, lines: [{ lineId: draft.lines[0]!.id, quantity: 1 }] }).expect(404);
    const detail = await get(FD, po.id);
    expect(costKeysIn(detail)).toEqual([]);
    expect('internalNote' in detail).toBe(false);
    expect(detail.supplierNote).toBe('Hello');
    expect(detail.allowed).toEqual({ edit: false, order: false, receive: true, close: false, cancel: false, print: false });
    expect((await get(O, po.id)).internalNote).toBe('secret price');

    // Receives at the line cost even when a cost is sent; over-receive after confirmation (G4).
    expect((await FD.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 4 }] }).expect(409)).body.code).toBe('CONFLICT');
    const res = await FD.post(`/api/purchase-orders/${po.id}/receipts`)
      .set('Idempotency-Key', newKey())
      .send({ version: po.version, confirmOver: true, lines: [{ lineId: po.lines[0]!.id, quantity: 4, unitCost: usd(1) }] })
      .expect(201);
    expect(costKeysIn(res.body)).toEqual([]);
    po = (res.body as ReceivePurchaseOrderResponse).purchaseOrder;
    expect(po.status).toBe('RECEIVED');
    const mv = await adminDb.stockMovement.findFirstOrThrow({ where: { purchaseOrderId: po.id } });
    expect(mv.unitCostMinor).toBe(900);
    expect(mv.createdByUserId).toBe(team.frontDesk.userId);
    // Print data is a manager thing.
    await FD.get(`/api/purchase-orders/${po.id}/print-data`).expect(403);
  });

  it('technicians have no purchasing access at all', async () => {
    const p = await product(team.owner.shopId);
    const po = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }]));
    await T.get('/api/purchase-orders').expect(403);
    await T.get(`/api/purchase-orders/${po.id}`).expect(403);
    await T.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 1 }] }).expect(403);
    await T.get(`/api/purchase-orders/${po.id}/print-data`).expect(403);
    await T.post('/api/purchase-orders/from-low-stock').send({ groups: [{ supplierId: sup.id, lines: [{ productId: p.id, quantity: 1 }] }] }).expect(403);
  });

  it('Idempotency-Key: a repeat (sequential or concurrent) returns the same receipt; stock moves once', async () => {
    const p = await product(team.owner.shopId);
    const po = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 10, unitCost: usd(100) }]));
    const key = newKey();
    const send = () => FD.post(`/api/purchase-orders/${po.id}/receipts`).set('Idempotency-Key', key).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 3 }] });
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.receipt.id).toBe(b.body.receipt.id);
    const c = await send().expect(200);
    expect(c.body.receipt.id).toBe(a.body.receipt.id);
    expect(c.body.labelItems).toEqual([{ productId: p.id, quantity: 3 }]);
    expect(await adminDb.purchaseOrderReceipt.count({ where: { purchaseOrderId: po.id } })).toBe(1);
    expect(await onHand(p.id)).toBe(3);
    // The same key on another PO is a conflict, not a silent repeat.
    const po2 = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1 }]));
    await FD.post(`/api/purchase-orders/${po2.id}/receipts`).set('Idempotency-Key', key).send({ version: po2.version, lines: [{ lineId: po2.lines[0]!.id, quantity: 1 }] }).expect(409);
  });

  it('concurrent receipts with different keys on the same version: one wins, the rest are STALE_RECORD (no double receive)', async () => {
    const p = await product(team.owner.shopId);
    const po = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 5, unitCost: usd(100) }]));
    const results = await Promise.all(
      [O, M, FD, O, M, FD].map((agent) =>
        agent.post(`/api/purchase-orders/${po.id}/receipts`).set('Idempotency-Key', newKey()).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 5 }] }),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409).every((r) => r.body.code === 'STALE_RECORD')).toBe(true);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    expect((await adminDb.purchaseOrderLine.findFirstOrThrow({ where: { purchaseOrderId: po.id } })).qtyReceived).toBe(5);
    expect(await onHand(p.id)).toBe(5);

    // Sequential receipts on fresh versions racing other stock writers keep Σ movements = on-hand.
    const many = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 50, unitCost: usd(100) }]));
    let version = many.version;
    for (let i = 0; i < 5; i++) {
      const r = await O.post(`/api/purchase-orders/${many.id}/receipts`).send({ version, lines: [{ lineId: many.lines[0]!.id, quantity: 2 }] }).expect(201);
      version = r.body.purchaseOrder.version;
    }
    expect(await onHand(p.id)).toBe(15);
    const sum = await adminDb.stockMovement.aggregate({ where: { productId: p.id }, _sum: { quantity: true } });
    expect(sum._sum.quantity).toBe(15);
    expect(await integrity(team.owner.shopId)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('lists, print data (PO4, PO5)', () => {
  it('filters by status, supplier, product, number/product search and pages with a cursor; managers see totals', async () => {
    const sup = await supplier(O, 'Listing Parts');
    const p = await product(team.owner.shopId, { name: 'Pixel 7 battery', sku: 'PX7-BAT' });
    const a = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 1, unitCost: usd(300) }]);
    const b = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 2, unitCost: usd(300) }]));
    const bySupplier = (await M.get(`/api/purchase-orders?supplierId=${sup.id}`).expect(200)).body;
    expect(bySupplier.items.map((x: { id: string }) => x.id)).toEqual([b.id, a.id]);
    expect(bySupplier.items[0]).toMatchObject({ supplierName: 'Listing Parts', lineCount: 1, unitsOrdered: 2, unitsReceived: 0, totalCostMinor: 600, currency: 'USD' });
    expect((await M.get(`/api/purchase-orders?supplierId=${sup.id}&status=ORDERED`).expect(200)).body.items.map((x: { id: string }) => x.id)).toEqual([b.id]);
    expect((await M.get(`/api/purchase-orders?productId=${p.id}&status=all`).expect(200)).body.items).toHaveLength(2);
    expect((await M.get('/api/purchase-orders?q=px7-bat&status=all').expect(200)).body.items).toHaveLength(2);
    expect((await M.get(`/api/purchase-orders?q=${encodeURIComponent(b.numberLabel)}&status=all`).expect(200)).body.items.map((x: { id: string }) => x.id)).toEqual([b.id]);
    expect((await M.get(`/api/purchase-orders?q=${b.number}&status=all`).expect(200)).body.items.map((x: { id: string }) => x.id)).toContain(b.id);
    const page1 = (await M.get(`/api/purchase-orders?supplierId=${sup.id}&limit=1`).expect(200)).body;
    const page2 = (await M.get(`/api/purchase-orders?supplierId=${sup.id}&limit=1&cursor=${page1.nextCursor}`).expect(200)).body;
    expect([...page1.items, ...page2.items].map((x: { id: string }) => x.id)).toEqual([b.id, a.id]);
    expect(page2.nextCursor).toBeNull();
    await M.get('/api/purchase-orders?cursor=garbage').expect(400);
    expect((await M.get(`/api/purchase-orders?supplierId=${sup.id}&status=all&from=2000-01-01&to=2100-01-01`).expect(200)).body.items.map((x: { id: string }) => x.id)).toEqual([b.id]);
    // Supplier counts follow.
    expect(((await O.get(`/api/suppliers/${sup.id}`).expect(200)).body as Supplier).openPoCount).toBe(2);
  });

  it('print data: shop, supplier, lines with costs, DRAFT flag, no-store', async () => {
    const sup = await supplier(O, 'Print Parts', { accountNumber: 'ACC-77', phone: '+12125550199' });
    const p = await product(team.owner.shopId, { sku: 'PRT-1' });
    const po = await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 3, unitCost: usd(250), supplierSku: 'S-PRT' }], { supplierNote: 'Please ship by Friday' });
    const res = await M.get(`/api/purchase-orders/${po.id}/print-data`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      document: 'purchase_order',
      paperSize: 'LETTER',
      title: `Purchase order ${po.numberLabel}`,
      isDraft: true,
      status: 'DRAFT',
      supplier: { name: 'Print Parts', accountNumber: 'ACC-77' },
      lines: [{ supplierSku: 'S-PRT', sku: 'PRT-1', quantity: 3, unitCostMinor: 250, lineTotalMinor: 750 }],
      totalMinor: 750,
      taxNote: 'Prices exclude tax',
      supplierNote: 'Please ship by Friday',
      shop: { name: 'Purchasing Shop', country: 'US', currency: 'USD' },
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('low stock, summary and create-from-low-stock (LS1, LS2, LS4)', () => {
  let shop: OwnerWithShop;
  let ids: Record<string, string>;
  let alpha: Supplier, beta: Supplier;
  beforeAll(async () => {
    // A fresh shop so the counts are exact.
    shop = await ownerWithShop(app, { country: 'US', shopName: 'Low Stock Shop' });
    alpha = await supplier(shop.agent, 'Alpha Parts');
    beta = await supplier(shop.agent, 'beta supplies');
    const mk = (extra: Record<string, unknown>) => product(shop.shopId, extra);
    const low = await mk({ name: 'Low screen', reorderPoint: 3, reorderQty: 5, preferredSupplierId: beta.id, costMinor: 1000 });
    const neg = await mk({ name: 'Negative battery', preferredSupplierId: alpha.id, costMinor: 400 });
    const out = await mk({ name: 'Out cable', reorderPoint: 0, costMinor: null });
    const fine = await mk({ name: 'Fine glass', reorderPoint: 1, costMinor: 200 });
    const covered = await mk({ name: 'Covered port', reorderPoint: 2, preferredSupplierId: alpha.id, costMinor: 300 });
    await mk({ name: 'Untracked thing', trackStock: false });
    await mk({ name: 'Archived low', reorderPoint: 5, archivedAt: new Date() });
    ids = { low: low.id, neg: neg.id, out: out.id, fine: fine.id, covered: covered.id };
    const loc = await adminDb.location.findFirstOrThrow({ where: { shopId: shop.shopId, isPrimary: true } });
    const level = async (productId: string, n: number) => {
      await adminDb.stockLevel.create({ data: { shopId: shop.shopId, productId, locationId: loc.id, onHand: n } });
      await adminDb.stockMovement.create({ data: { shopId: shop.shopId, locationId: loc.id, productId, kind: 'ADJUSTMENT', reason: n > 0 ? 'FOUND' : 'DAMAGED', quantity: n, onHandAfter: n } });
    };
    await level(low.id, 2);
    await level(neg.id, -1);
    await level(fine.id, 5);
    await level(covered.id, 1);
    // An ordered PO bringing "Covered port" above its reorder point.
    const po = await newPo(shop.agent, alpha.id, [{ productId: covered.id, qtyOrdered: 4 }]);
    await ordered(shop.agent, po);
    ids.coverPo = po.id;
  });

  it('BF4 (G35): one low-stock rule: list filter = summary = low-stock list (digest) = report = dashboard tile', async () => {
    const listLow = InventoryProductListResponse.parse((await shop.agent.get('/api/products?stock=low&limit=100').expect(200)).body).items.map((i) => i.id).sort();
    const summary = (await shop.agent.get('/api/inventory/summary').expect(200)).body;
    const lowList = (await shop.agent.get('/api/inventory/low-stock').expect(200)).body as LowStockResponse;
    const lowListIds = lowList.groups.flatMap((g) => g.items.map((i) => i.productId)).sort();
    const report = (await shop.agent.get('/api/reports/low-stock').expect(200)).body;
    const reportIds = (report.groups as { rows: { productId: string }[] }[]).flatMap((g) => g.rows.map((r) => r.productId)).sort();
    const tile = (await shop.agent.get('/api/dashboard').expect(200)).body.business.lowStock as number;
    const want = [ids.low!, ids.neg!, ids.out!, ids.covered!].sort();
    expect(listLow).toEqual(want);
    expect(summary.byStatus.low).toBe(want.length);
    expect(lowListIds).toEqual(want);
    expect(reportIds).toEqual(want);
    expect(report.totals.products).toBe(want.length);
    expect(tile).toBe(want.length);
    // The negative product without a reorder point is in the report's "Below zero" group (last); covered → 0.
    const last = report.groups[report.groups.length - 1];
    expect(last).toMatchObject({ belowZero: true, rows: [expect.objectContaining({ productId: ids.neg, reorderPoint: null, suggestedOrder: 1 })] });
    const covered = (report.groups as { rows: { productId: string; covered?: boolean; suggestedOrder: number }[] }[]).flatMap((g) => g.rows).find((r) => r.productId === ids.covered);
    expect(covered).toMatchObject({ covered: true, suggestedOrder: 0 });
    // Same suggestions as the Sprint 4 list (suggestReorderQty).
    const listItem = lowList.groups.flatMap((g) => g.items).find((i) => i.productId === ids.low)!;
    const reportRow = (report.groups as { rows: { productId: string; suggestedOrder: number }[] }[]).flatMap((g) => g.rows).find((r) => r.productId === ids.low)!;
    expect(reportRow.suggestedOrder).toBe(listItem.suggestedQty);
  });

  it('summary: Low incl. negative, out = exactly 0, value only with view_cost', async () => {
    const s = (await shop.agent.get('/api/inventory/summary').expect(200)).body;
    expect(s).toEqual({
      currency: 'USD',
      trackedCount: 5,
      untrackedCount: 1,
      byStatus: { in: 1, low: 4, out: 1, negative: 1, untracked: 1 },
      unknownCostCount: 1,
      valueMinor: 2 * 1000 + 5 * 200 + 1 * 300,
    });
    for (const agent of [FD, T]) {
      const b = (await agent.get('/api/inventory/summary').expect(200)).body;
      expect('valueMinor' in b).toBe(false);
    }
  });

  it('low-stock list: grouped by preferred supplier A–Z then "No supplier", suggested qty, covered by PO', async () => {
    const body = (await shop.agent.get('/api/inventory/low-stock').expect(200)).body as LowStockResponse;
    expect(body.lowCount).toBe(4);
    expect(body.negativeCount).toBe(1);
    expect(body.groups.map((g) => g.supplier?.name ?? null)).toEqual(['Alpha Parts', 'beta supplies', null]);
    const [a, b, none] = body.groups;
    expect(a!.items.map((i) => [i.name, i.onHand, i.onOrder, i.suggestedQty, i.covered, i.coveredByPoNumber])).toEqual([
      ['Covered port', 1, 4, 1, true, expect.stringMatching(/^PO-\d{4}$/)],
      ['Negative battery', -1, 0, 1, false, null],
    ]);
    expect(a!.existingDraft).toBeNull();
    expect(b!.items.map((i) => [i.name, i.suggestedQty])).toEqual([['Low screen', 5]]);
    expect(none!.items.map((i) => [i.name, i.suggestedQty])).toEqual([['Out cable', 1]]);
    expect(costKeysIn(body)).toEqual([]);
  });

  it('creates POs per supplier in name order with gapless numbers, adds to an existing draft, can set the preferred supplier', async () => {
    const draft = await newPo(shop.agent, beta.id, [{ productId: ids.low!, qtyOrdered: 1 }]);
    const withDraft = (await shop.agent.get('/api/inventory/low-stock').expect(200)).body as LowStockResponse;
    expect(withDraft.groups.find((g) => g.supplier?.id === beta.id)?.existingDraft).toEqual({ purchaseOrderId: draft.id, numberLabel: draft.numberLabel });
    const before = await adminDb.shopInventorySettings.findFirstOrThrow({ where: { shopId: shop.shopId } });
    const key = newKey();
    const send = () =>
      shop.agent
        .post('/api/purchase-orders/from-low-stock')
        .set('Idempotency-Key', key)
        .send({
          groups: [
            // "No supplier" products ordered from Alpha, made preferred; listed before the beta draft on purpose.
            { supplierId: alpha.id, makePreferred: true, lines: [{ productId: ids.out!, quantity: 3 }, { productId: ids.neg!, quantity: 2 }] },
            { supplierId: beta.id, addToPoId: draft.id, lines: [{ productId: ids.low!, quantity: 5 }, { productId: ids.fine!, quantity: 2 }] },
          ],
        });
    const res = await send().expect(201);
    expect(res.body.purchaseOrders).toEqual([
      { id: draft.id, numberLabel: draft.numberLabel, created: false, lineCount: 2 },
      { id: expect.any(String), numberLabel: `PO-${String(before.nextPoNumber).padStart(4, '0')}`, created: true, lineCount: 2 },
    ]);
    expect((await send().expect(200)).body).toEqual(res.body);
    const d = await get(shop.agent, draft.id);
    expect(d.lines.map((l) => [l.product.id, l.qtyOrdered])).toEqual([
      [ids.low, 6],
      [ids.fine, 2],
    ]);
    expect(d.totalCostMinor).toBe(6 * 1000 + 2 * 200);
    const created = await get(shop.agent, res.body.purchaseOrders[1].id);
    expect(created).toMatchObject({ status: 'DRAFT', supplierName: 'Alpha Parts' });
    expect(created.lines.map((l) => [l.product.id, l.qtyOrdered, l.unitCostMinor])).toEqual([
      [ids.out, 3, 0],
      [ids.neg, 2, 400],
    ]);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: ids.out! } })).preferredSupplierId).toBe(alpha.id);
    expect((await auditOf(adminDb, shop.shopId, 'product.updated')).some((e) => e.entityId === ids.out)).toBe(true);

    // The draft is ordered meanwhile → PO_STATE_INVALID; an archived supplier → SUPPLIER_ARCHIVED.
    await ordered(shop.agent, d);
    const stale = await shop.agent
      .post('/api/purchase-orders/from-low-stock')
      .send({ groups: [{ supplierId: beta.id, addToPoId: draft.id, lines: [{ productId: ids.low!, quantity: 1 }] }] })
      .expect(409);
    expect(stale.body.code).toBe('PO_STATE_INVALID');
    const gamma = await supplier(shop.agent, 'Gamma');
    await shop.agent.post(`/api/suppliers/${gamma.id}/archive`).send({ version: gamma.version }).expect(200);
    expect(
      (await shop.agent.post('/api/purchase-orders/from-low-stock').send({ groups: [{ supplierId: gamma.id, lines: [{ productId: ids.low!, quantity: 1 }] }] }).expect(409)).body.code,
    ).toBe('SUPPLIER_ARCHIVED');
    await shop.agent
      .post('/api/purchase-orders/from-low-stock')
      .send({ groups: [{ supplierId: alpha.id, lines: [{ productId: ids.low!, quantity: 1 }] }, { supplierId: alpha.id, lines: [{ productId: ids.fine!, quantity: 1 }] }] })
      .expect(400);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe('tenant isolation (cross-shop 404)', () => {
  it("another shop's suppliers and purchase orders are not found", async () => {
    const sup = await supplier(O, 'Isolated Supplier');
    const p = await product(team.owner.shopId);
    const po = await ordered(O, await newPo(O, sup.id, [{ productId: p.id, qtyOrdered: 2 }]));
    const x = other.agent;
    await x.get(`/api/suppliers/${sup.id}`).expect(404);
    await x.patch(`/api/suppliers/${sup.id}`).send({ version: sup.version, notes: 'x' }).expect(404);
    await x.post(`/api/suppliers/${sup.id}/archive`).send({ version: sup.version }).expect(404);
    await x.get(`/api/purchase-orders/${po.id}`).expect(404);
    await x.get(`/api/purchase-orders/${po.id}/print-data`).expect(404);
    await x.patch(`/api/purchase-orders/${po.id}`).send({ version: po.version, internalNote: 'x' }).expect(404);
    await x.post(`/api/purchase-orders/${po.id}/cancel`).send({ version: po.version }).expect(404);
    await x.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: po.version, lines: [{ lineId: po.lines[0]!.id, quantity: 1 }] }).expect(404);
    // Another shop's supplier/product cannot be used on this shop's PO.
    const theirs = await supplier(x, 'Their Supplier');
    await O.post('/api/purchase-orders').send({ supplierId: theirs.id, lines: [{ productId: p.id, qtyOrdered: 1 }] }).expect(400);
    expect((await x.get('/api/purchase-orders?status=all').expect(200)).body.items).toEqual([]);
    expect((await x.get('/api/suppliers?names=1').expect(200)).body.items.map((s: Supplier) => s.name)).toEqual(['Their Supplier']);
    expect(await adminDb.purchaseOrderLine.findFirstOrThrow({ where: { purchaseOrderId: po.id } })).toMatchObject({ qtyReceived: 0 });
  });
});
