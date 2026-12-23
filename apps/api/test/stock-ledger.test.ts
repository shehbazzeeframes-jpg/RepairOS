/**
 * Sprint 4 foundation (real Postgres, app role + RLS):
 *  - tenant isolation of the 12 new tables (scoped client and raw RLS), composite FKs across shops;
 *  - append-only ledger and restricted grants;
 *  - `applyStockMovements`: on-hand, weighted average cost, preventNegative, validation, integrity check;
 *  - concurrency: 20 parallel writers on one product keep Σ movements = on-hand; preventNegative never oversells.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { weightedAverageCost } from '@repairos/contracts';
import {
  InsufficientStockError,
  InvalidStockMoveError,
  PrismaClient,
  StockProductError,
  applyStockMovements,
  nextPurchaseOrderNumber,
  stockIntegrityCheck,
  tenantDb,
  weightedAverageCostDb,
  type StockMove,
} from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let a: OwnerWithShop;
let b: OwnerWithShop;
const ids = { a: {} as Fixture, b: {} as Fixture };

interface Fixture {
  productId: string;
  untrackedId: string;
  categoryId: string;
  supplierId: string;
  poId: string;
  poLineId: string;
  receiptId: string;
  countId: string;
  ticketId: string;
}

let seq = 0;
async function makeProduct(shopId: string, userId: string, extra: Record<string, unknown> = {}) {
  seq += 1;
  return adminDb.product.create({
    data: { shopId, name: `Part ${seq}`, sku: `S4-${seq}`, priceMinor: 1000, createdByUserId: userId, searchText: `part ${seq}`, trackStock: true, ...extra },
  });
}

const db = (o: OwnerWithShop) => tenantDb(appDb, { shopId: o.shopId, userId: o.userId });
const apply = (o: OwnerWithShop, moves: StockMove[], opts: { preventNegative?: boolean } = {}) =>
  db(o).tx((tx) => applyStockMovements(tx, { shopId: o.shopId, userId: o.userId, ...opts }, moves));
const onHandOf = async (o: OwnerWithShop, productId: string) =>
  (await adminDb.stockLevel.findFirst({ where: { shopId: o.shopId, productId } }))?.onHand ?? null;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await ownerWithShop(app, { country: 'US', shopName: 'S4 A' });
  b = await ownerWithShop(app, { country: 'PK', shopName: 'S4 B' });
  for (const [o, f] of [
    [a, ids.a],
    [b, ids.b],
  ] as const) {
    const t = await checkInNew(o.agent, { phone: o === a ? undefined : '+923001234567' });
    const cat = await adminDb.productCategory.create({ data: { shopId: o.shopId, name: 'Screens' } });
    const supplier = await adminDb.supplier.create({ data: { shopId: o.shopId, name: 'Parts Co', createdByUserId: o.userId } });
    const p = await makeProduct(o.shopId, o.userId, { categoryId: cat.id, preferredSupplierId: supplier.id, barcode: `019425270${o === a ? '7234' : '7235'}` });
    const untracked = await makeProduct(o.shopId, o.userId, { trackStock: false });
    await adminDb.productCompatibleModel.create({ data: { shopId: o.shopId, productId: p.id, deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13', modelKey: 'iphone 13', position: 0 } });
    const number = await db(o).tx((tx) => nextPurchaseOrderNumber(tx, o.shopId));
    const po = await adminDb.purchaseOrder.create({ data: { shopId: o.shopId, number, supplierId: supplier.id, status: 'ORDERED', createdByUserId: o.userId } });
    const line = await adminDb.purchaseOrderLine.create({
      data: { shopId: o.shopId, purchaseOrderId: po.id, position: 0, productId: p.id, description: 'Part', qtyOrdered: 5, unitCostMinor: 1200, lineTotalMinor: 6000 },
    });
    const receipt = await adminDb.purchaseOrderReceipt.create({ data: { shopId: o.shopId, purchaseOrderId: po.id, number: 1, receivedByUserId: o.userId } });
    await apply(o, [{ productId: p.id, kind: 'RECEIVE_PO', quantity: 2, unitCostMinor: 1200, purchaseOrderId: po.id, purchaseOrderLineId: line.id, receiptId: receipt.id }]);
    const count = await adminDb.stockCount.create({ data: { shopId: o.shopId, number: 1, scope: 'ALL', createdByUserId: o.userId } });
    await adminDb.stockCountLine.create({ data: { shopId: o.shopId, countId: count.id, productId: p.id, expectedAtCount: 2 } });
    await adminDb.stockIdempotencyKey.create({ data: { shopId: o.shopId, userId: o.userId, scope: 'stock.adjust', key: `key-${o.shopId}` } });
    Object.assign(f, { productId: p.id, untrackedId: untracked.id, categoryId: cat.id, supplierId: supplier.id, poId: po.id, poLineId: line.id, receiptId: receipt.id, countId: count.id, ticketId: t.id });
  }
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const TABLES = [
  { model: 'productCategory', table: 'product_categories', update: '"name" = \'x\'' },
  { model: 'productCompatibleModel', table: 'product_compatible_models', update: '"brand" = \'x\'' },
  { model: 'shopInventorySettings', table: 'shop_inventory_settings', update: '"nextPoNumber" = "nextPoNumber" + 1' },
  { model: 'stockLevel', table: 'stock_levels', update: '"onHand" = 99' },
  { model: 'stockMovement', table: 'stock_movements', update: null },
  { model: 'stockCount', table: 'stock_counts', update: '"name" = \'x\'' },
  { model: 'stockCountLine', table: 'stock_count_lines', update: '"countedQty" = 1' },
  { model: 'supplier', table: 'suppliers', update: '"name" = \'x\'' },
  { model: 'purchaseOrder', table: 'purchase_orders', update: '"internalNote" = \'x\'' },
  { model: 'purchaseOrderLine', table: 'purchase_order_lines', update: '"supplierSku" = \'x\'' },
  { model: 'purchaseOrderReceipt', table: 'purchase_order_receipts', update: null },
  { model: 'stockIdempotencyKey', table: 'stock_idempotency_keys', update: '"resultId" = \'x\'' },
] as const;

type Delegate = { findMany: (args?: unknown) => Promise<{ shopId: string }[]> };

describe('Sprint 4 tenant isolation', () => {
  for (const { model, table } of TABLES) {
    it(`${model}: the scoped client sees only its shop`, async () => {
      const delegate = (db(a).client as unknown as Record<string, Delegate>)[model]!;
      const rows = await delegate.findMany();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.shopId === a.shopId)).toBe(true);
      expect(await delegate.findMany({ where: { shopId: b.shopId } })).toEqual([]);
      const [n] = await adminDb.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table}" WHERE "shopId" = $1`, b.shopId);
      expect(n!.n).toBeGreaterThan(0);
    });
  }

  const inShopA = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
    appDb.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.shop_id', ${a.shopId}, true)`;
      return fn(tx);
    });

  for (const { table, update } of TABLES) {
    it(`${table}: RLS hides everything without a context and shop B's rows from shop A`, async () => {
      expect(await appDb.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}"`)).toEqual([]);
      expect(await inShopA((tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}" WHERE "shopId" = $1`, b.shopId))).toEqual([]);
      if (update) expect(await inShopA((tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${update} WHERE "shopId" = $1`, b.shopId))).toBe(0);
    });
  }

  it('composite FKs refuse references to another shop (even though RLS hides them)', async () => {
    await expect(db(a).tx((tx) => tx.stockLevel.create({ data: { shopId: a.shopId, productId: ids.b.productId, locationId: 'x', onHand: 1 } }))).rejects.toThrow();
    await expect(
      db(a).tx((tx) => tx.purchaseOrder.create({ data: { shopId: a.shopId, number: 99, supplierId: ids.b.supplierId, createdByUserId: a.userId } })),
    ).rejects.toThrow();
    await expect(db(a).tx((tx) => tx.product.update({ where: { id: ids.a.productId }, data: { categoryId: ids.b.categoryId } }))).rejects.toThrow();
    // the helper cannot touch another shop's product (not found under the shop filter)
    await expect(apply(a, [{ productId: ids.b.productId, kind: 'MANUAL_RECEIVE', quantity: 1 }])).rejects.toBeInstanceOf(StockProductError);
  });

  it('the ledger is append-only and levels/POs/suppliers/counts cannot be deleted by the app role', async () => {
    await expect(inShopA((tx) => tx.$executeRaw`UPDATE stock_movements SET "note" = 'x' WHERE "shopId" = ${a.shopId}`)).rejects.toThrow(/permission denied/);
    await expect(inShopA((tx) => tx.$executeRaw`DELETE FROM stock_movements WHERE "shopId" = ${a.shopId}`)).rejects.toThrow(/permission denied/);
    await expect(inShopA((tx) => tx.$executeRaw`UPDATE purchase_order_receipts SET "note" = 'x' WHERE "shopId" = ${a.shopId}`)).rejects.toThrow(/permission denied/);
    for (const table of ['stock_levels', 'purchase_orders', 'suppliers', 'stock_counts', 'shop_inventory_settings', 'purchase_order_receipts']) {
      await expect(inShopA((tx) => tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "shopId" = $1`, a.shopId))).rejects.toThrow(/permission denied/);
    }
    // even the owner role cannot rewrite a movement (trigger)
    await expect(adminDb.$executeRaw`UPDATE stock_movements SET "note" = 'x' WHERE "shopId" = ${a.shopId}`).rejects.toThrow(/append-only/);
  });

  it('unique rules: barcode per shop (case-insensitive), one open count, active supplier names, one primary location', async () => {
    await expect(makeProduct(a.shopId, a.userId, { barcode: '0194252707234' })).rejects.toMatchObject({ code: 'P2002' });
    await expect(makeProduct(b.shopId, b.userId, { barcode: '0194252707234' })).resolves.toBeTruthy(); // other shop: fine
    await expect(adminDb.stockCount.create({ data: { shopId: a.shopId, number: 2, scope: 'ALL', createdByUserId: a.userId } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(adminDb.supplier.create({ data: { shopId: a.shopId, name: 'PARTS CO', createdByUserId: a.userId } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(adminDb.location.create({ data: { shopId: a.shopId, name: 'Second', isPrimary: true } })).rejects.toMatchObject({ code: 'P2002' });
    await expect(makeProduct(a.shopId, a.userId, { barcode: ' 123' })).rejects.toThrow(/products_barcode_check/);
  });

  it('shop creation makes the inventory settings row; PO numbers are gapless per shop', async () => {
    const s = await adminDb.shopInventorySettings.findUniqueOrThrow({ where: { shopId: a.shopId } });
    expect(s).toMatchObject({ preventNegativeStock: false, skuPrefixPart: 'P-', skuPrefixAccessory: 'A-', nextPoNumber: 2 });
    const n = await db(a).tx(async (tx) => [await nextPurchaseOrderNumber(tx, a.shopId), await nextPurchaseOrderNumber(tx, a.shopId)]);
    expect(n).toEqual([2, 3]);
    await expect(db(a).tx(async (tx) => { await nextPurchaseOrderNumber(tx, a.shopId); throw new Error('rollback'); })).rejects.toThrow('rollback');
    expect(await db(a).tx((tx) => nextPurchaseOrderNumber(tx, a.shopId))).toBe(4);
  });
});

describe('applyStockMovements', () => {
  it('receives, uses, returns and adjusts with the running on-hand and weighted average', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    const r1 = await apply(a, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 4, unitCostMinor: 1000 }]);
    expect(r1[0]).toMatchObject({ onHandBefore: 0, onHandAfter: 4, unitCostMinor: 1000, avgCostBeforeMinor: null, avgCostAfterMinor: 1000 });
    const r2 = await apply(a, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 4, unitCostMinor: 1400 }]);
    expect(r2[0]!.avgCostAfterMinor).toBe(1200);
    const use = await apply(a, [{ productId: p.id, kind: 'TICKET_USE', quantity: -3, ticketId: ids.a.ticketId, ticketItemId: 'line-1' }]);
    expect(use[0]).toMatchObject({ onHandAfter: 5, unitCostMinor: 1200, avgCostAfterMinor: 1200 });
    await apply(a, [{ productId: p.id, kind: 'TICKET_RETURN', quantity: 1, ticketId: ids.a.ticketId, ticketItemId: 'line-1' }]);
    await apply(a, [{ productId: p.id, kind: 'ADJUSTMENT', quantity: -2, reason: 'DAMAGED' }]);
    // a receipt without a cost keeps the average
    const r3 = await apply(a, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1, unitCostMinor: null }]);
    expect(r3[0]!.avgCostAfterMinor).toBe(1200);
    expect(await onHandOf(a, p.id)).toBe(5);
    expect((await adminDb.product.findUniqueOrThrow({ where: { id: p.id } })).costMinor).toBe(1200);
    const moves = await adminDb.stockMovement.findMany({ where: { productId: p.id }, orderBy: { seq: 'asc' } });
    expect(moves.map((m) => [m.kind, m.quantity, m.onHandAfter])).toEqual([
      ['MANUAL_RECEIVE', 4, 4],
      ['MANUAL_RECEIVE', 4, 8],
      ['TICKET_USE', -3, 5],
      ['TICKET_RETURN', 1, 6],
      ['ADJUSTMENT', -2, 4],
      ['MANUAL_RECEIVE', 1, 5],
    ]);
    expect(moves[0]!.createdByUserId).toBe(a.userId);
    expect(await db(a).tx((tx) => stockIntegrityCheck(tx, a.shopId))).toEqual([]);
  });

  it('negative stock is allowed by default and a receipt on negative stock resets the average (C3)', async () => {
    const p = await makeProduct(a.shopId, a.userId, { costMinor: 900 });
    const use = await apply(a, [{ productId: p.id, kind: 'TICKET_USE', quantity: -2, ticketId: ids.a.ticketId }]);
    expect(use[0]).toMatchObject({ onHandAfter: -2, unitCostMinor: 900 });
    const r = await apply(a, [{ productId: p.id, kind: 'RECEIVE_PO', quantity: 5, unitCostMinor: 1500, purchaseOrderId: ids.a.poId, purchaseOrderLineId: ids.a.poLineId, receiptId: ids.a.receiptId }]);
    expect(r[0]).toMatchObject({ onHandBefore: -2, onHandAfter: 3, avgCostAfterMinor: 1500 });
  });

  it('preventNegative refuses the whole call and writes nothing', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    const q = await makeProduct(a.shopId, a.userId);
    await apply(a, [
      { productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1 },
      { productId: q.id, kind: 'MANUAL_RECEIVE', quantity: 5 },
    ]);
    const err = await apply(a, [
      { productId: q.id, kind: 'TICKET_USE', quantity: -1, ticketId: ids.a.ticketId },
      { productId: p.id, kind: 'TICKET_USE', quantity: -2, ticketId: ids.a.ticketId },
    ], { preventNegative: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InsufficientStockError);
    expect((err as InsufficientStockError).shortParts).toEqual([{ productId: p.id, available: 1, requested: 2 }]);
    expect([await onHandOf(a, p.id), await onHandOf(a, q.id)]).toEqual([1, 5]);
    expect(await adminDb.stockMovement.count({ where: { productId: { in: [p.id, q.id] } } })).toBe(2);
  });

  it('several moves of one product in one call apply in order', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    const r = await apply(a, [
      { productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 2, unitCostMinor: 1000 },
      { productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1, unitCostMinor: 1001 },
      { productId: p.id, kind: 'COUNT', quantity: -1, stockCountId: ids.a.countId },
    ]);
    expect(r.map((m) => m.onHandAfter)).toEqual([2, 3, 2]);
    expect(r[1]!.avgCostAfterMinor).toBe(1000);
    expect(await onHandOf(a, p.id)).toBe(2);
  });

  it('refuses bad moves (sign, zero, untracked product) before writing', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    await expect(apply(a, [{ productId: p.id, kind: 'TICKET_USE', quantity: 1, ticketId: ids.a.ticketId }])).rejects.toBeInstanceOf(InvalidStockMoveError);
    await expect(apply(a, [{ productId: p.id, kind: 'ADJUSTMENT', quantity: 0, reason: 'FOUND' }])).rejects.toBeInstanceOf(InvalidStockMoveError);
    await expect(apply(a, [{ productId: ids.a.untrackedId, kind: 'MANUAL_RECEIVE', quantity: 1 }])).rejects.toMatchObject({ reason: 'not_tracked' });
    // CHECKs back the helper up: an ADJUSTMENT needs a reason
    await expect(apply(a, [{ productId: p.id, kind: 'ADJUSTMENT', quantity: 1 }])).rejects.toThrow(/stock_movements_reason_check/);
    expect(await adminDb.stockMovement.count({ where: { productId: p.id } })).toBe(0);
  });

  it('the integrity check reports a level that disagrees with its ledger', async () => {
    const p = await makeProduct(b.shopId, b.userId);
    await apply(b, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 3 }]);
    await adminDb.stockLevel.updateMany({ where: { productId: p.id }, data: { onHand: 4 } });
    const problems = await db(b).tx((tx) => stockIntegrityCheck(tx, b.shopId));
    expect(problems).toEqual([expect.objectContaining({ productId: p.id, onHand: 4, ledger: 3 })]);
    // the worker form (no tenant context) sees every shop
    expect((await stockIntegrityCheck(appDb, null)).map((x) => x.productId)).toContain(p.id);
    await adminDb.stockLevel.updateMany({ where: { productId: p.id }, data: { onHand: 3 } });
    expect(await db(b).tx((tx) => stockIntegrityCheck(tx, b.shopId))).toEqual([]);
  });

  it('the db average matches the contracts helper (large and rounding cases)', () => {
    const cases: [number, number | null, number, number | null][] = [
      [0, null, 5, 1200],
      [-3, 1000, 2, 1500],
      [1, 1000, 1, 1001],
      [2, 1000, 1, 1001],
      [3, 1500, 2, null],
      [99_999, 100_000_000, 99_999, 99_999_999],
      [7, 253_333, 3, 260_000],
    ];
    for (const [onHandBefore, avgCostMinor, quantity, unitCostMinor] of cases) {
      expect(weightedAverageCostDb(onHandBefore, avgCostMinor, quantity, unitCostMinor)).toBe(weightedAverageCost({ onHandBefore, avgCostMinor, quantity, unitCostMinor }));
    }
  });
});

describe('concurrency', () => {
  it('20 parallel writers on one product: Σ movements = on-hand, every onHandAfter distinct', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        i % 2 === 0
          ? apply(a, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 3, unitCostMinor: 1000 + i }])
          : apply(a, [{ productId: p.id, kind: 'TICKET_USE', quantity: -1, ticketId: ids.a.ticketId }]),
      ),
    );
    expect(await onHandOf(a, p.id)).toBe(10 * 3 - 10);
    const moves = await adminDb.stockMovement.findMany({ where: { productId: p.id }, orderBy: { seq: 'asc' } });
    expect(moves).toHaveLength(20);
    // serialised: each movement's onHandAfter is the previous one's plus its quantity
    let running = 0;
    for (const m of moves) {
      running += m.quantity;
      expect(m.onHandAfter).toBe(running);
    }
    expect(results.flat()).toHaveLength(20);
    expect(await db(a).tx((tx) => stockIntegrityCheck(tx, a.shopId))).toEqual([]);
  });

  it('preventNegative under contention never oversells (5 in stock, 12 buyers of 1)', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    await apply(a, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 5 }]);
    const settled = await Promise.allSettled(
      Array.from({ length: 12 }, () => apply(a, [{ productId: p.id, kind: 'TICKET_USE', quantity: -1, ticketId: ids.a.ticketId }], { preventNegative: true })),
    );
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(5);
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
    expect(rejected).toHaveLength(7);
    expect(rejected.every((r) => r.reason instanceof InsufficientStockError)).toBe(true);
    expect(await onHandOf(a, p.id)).toBe(0);
  });

  it('first use of a product from many writers at once creates one level row (no unique violation)', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    await Promise.all(Array.from({ length: 10 }, () => apply(a, [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1 }])));
    expect(await adminDb.stockLevel.count({ where: { productId: p.id } })).toBe(1);
    expect(await onHandOf(a, p.id)).toBe(10);
  });

  it('writers of overlapping product sets in opposite orders do not deadlock (sorted locks)', async () => {
    const p = await makeProduct(a.shopId, a.userId);
    const q = await makeProduct(a.shopId, a.userId);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        apply(
          a,
          i % 2
            ? [{ productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1 }, { productId: q.id, kind: 'MANUAL_RECEIVE', quantity: 1 }]
            : [{ productId: q.id, kind: 'MANUAL_RECEIVE', quantity: 1 }, { productId: p.id, kind: 'MANUAL_RECEIVE', quantity: 1 }],
        ),
      ),
    );
    expect([await onHandOf(a, p.id), await onHandOf(a, q.id)]).toEqual([10, 10]);
  });
});
