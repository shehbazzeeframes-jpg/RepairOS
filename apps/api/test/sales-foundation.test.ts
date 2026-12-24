/**
 * Sprint 5 foundation (real Postgres, app role + RLS):
 *  - tenant isolation of the 11 new tables (scoped client and raw RLS), composite FKs across shops;
 *  - immutable money records: grants, append-only triggers, invoice and session guards;
 *  - gapless invoice / credit-note numbers (concurrent), cached balances = contracts `invoiceBalance`, ticket payment
 *    state, idempotency claims, SALE / SALE_RETURN through the ledger, erase keeps the bill-to snapshot (R4);
 *  - shop creation makes Settings → Sales and "Main register" with market defaults.
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { invoiceBalance, SALES_IDEMPOTENCY_SCOPES, ticketPaymentState, type InvoiceStatus } from '@repairos/contracts';
import {
  PrismaClient,
  SALES_IDEMPOTENCY_SCOPES_DB,
  applyStockMovements,
  claimSalesIdempotencyKey,
  completeSalesIdempotencyKey,
  eraseCustomer,
  nextCreditNoteNumber,
  nextInvoiceNumber,
  nextRegisterSessionNumber,
  recomputeInvoiceBalance,
  recomputeTicketPayment,
  salesRequestHash,
  sessionExpectedCash,
  stockIntegrityCheck,
  tenantDb,
  type ScopedTx,
} from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lockCustomersKeyShare, lockInvoices, lockRegisterSession, lockRegisters } from '../src/repair/locks';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let a: OwnerWithShop;
let b: OwnerWithShop;

interface Fixture {
  registerId: string;
  sessionId: string;
  ticketId: string;
  customerId: string;
  productId: string;
  invoiceId: string;
  invoiceLineId: string;
  refundId: string;
}
const fx = { a: {} as Fixture, b: {} as Fixture };

const db = (o: OwnerWithShop) => tenantDb(appDb, { shopId: o.shopId, userId: o.userId });
const today = () => new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);

async function openSession(o: OwnerWithShop, registerId: string, floatMinor = 10_000) {
  return db(o).tx(async (tx) => {
    await lockRegisters(tx, [registerId]);
    const number = await nextRegisterSessionNumber(tx, o.shopId, registerId);
    return tx.registerSession.create({
      data: { shopId: o.shopId, registerId, number, openedByUserId: o.userId, openingFloatMinor: floatMinor, businessDateOpened: today() },
    });
  });
}

interface SaleOpts {
  totalMinor: number;
  cashMinor?: number;
  cardMinor?: number;
  customerId?: string | null;
  ticketId?: string | null;
  productId?: string | null;
  depositsAppliedMinor?: number;
}

/** A minimal checkout in the documented lock order: session (share) → customer → tickets → stock → number → rows. */
async function sell(o: OwnerWithShop, f: Fixture, s: SaleOpts) {
  return db(o).tx(async (tx) => {
    await lockRegisterSession(tx, f.sessionId, 'share');
    await lockCustomersKeyShare(tx, [s.customerId]);
    const invoiceId = randomUUID();
    const lineId = randomUUID();
    if (s.productId) {
      await applyStockMovements(tx, { shopId: o.shopId, userId: o.userId }, [{ productId: s.productId, kind: 'SALE', quantity: -1, invoiceId, invoiceLineId: lineId }]);
    }
    const { number, prefix } = await nextInvoiceNumber(tx, o.shopId);
    await insertInvoice(tx, o, f, { ...s, invoiceId, lineId, number, numberDisplay: `${prefix}${String(number).padStart(5, '0')}` });
    for (const [method, amount] of [
      ['CASH', s.cashMinor],
      ['CARD', s.cardMinor],
    ] as const) {
      if (!amount) continue;
      await tx.payment.create({
        data: {
          shopId: o.shopId, kind: 'SALE', invoiceId, customerId: s.customerId ?? null, method, methodLabel: method === 'CASH' ? 'Cash' : 'Card', amountMinor: amount,
          tenderedMinor: method === 'CASH' ? amount : null, changeMinor: method === 'CASH' ? 0 : null, cardLast4: method === 'CARD' ? '4242' : null,
          sessionId: f.sessionId, registerId: f.registerId, businessDate: today(), createdByUserId: o.userId,
        },
      });
    }
    const cached = await recomputeInvoiceBalance(tx, invoiceId);
    if (s.ticketId) await recomputeTicketPayment(tx, [s.ticketId]);
    return { invoiceId, lineId, number, cached };
  });
}

async function insertInvoice(
  tx: ScopedTx,
  o: OwnerWithShop,
  f: Fixture,
  s: SaleOpts & { invoiceId: string; lineId: string; number: number; numberDisplay: string },
) {
  await tx.invoice.create({
    data: {
      id: s.invoiceId, shopId: o.shopId, number: s.number, numberDisplay: s.numberDisplay, customerId: s.customerId ?? null,
      billToName: s.customerId ? 'Ana Lopez' : null, billToEmail: s.customerId ? 'ana@example.test' : null, billToAddress: s.customerId ? '1 Main St' : null,
      buyerTaxId: s.customerId ? 'TAX-1' : null, currency: 'USD', pricesIncludeTax: false, grossSubtotalMinor: s.totalMinor, lineDiscountMinor: 0,
      subtotalMinor: s.totalMinor, taxTotalMinor: 0, totalMinor: s.totalMinor, depositsAppliedMinor: s.depositsAppliedMinor ?? 0, sessionId: f.sessionId,
      registerId: f.registerId, businessDate: today(), createdByUserId: o.userId,
    },
  });
  await tx.invoiceLine.create({
    data: {
      id: s.lineId, shopId: o.shopId, invoiceId: s.invoiceId, position: 0, kind: s.productId ? 'PART' : 'CUSTOM', ticketId: s.ticketId ?? null, productId: s.productId ?? null,
      description: 'Screen', quantity: 1, unitPriceMinor: s.totalMinor, taxClass: 'EXEMPT', rateMilliPct: 0, grossMinor: s.totalMinor, netMinor: s.totalMinor, taxMinor: 0,
      totalMinor: s.totalMinor,
    },
  });
}

async function refund(o: OwnerWithShop, f: Fixture, invoiceId: string, lineId: string, amountMinor: number, restockProductId?: string) {
  return db(o).tx(async (tx) => {
    await lockRegisterSession(tx, f.sessionId, 'share');
    await lockInvoices(tx, [invoiceId]);
    const refundId = randomUUID();
    if (restockProductId) {
      await applyStockMovements(tx, { shopId: o.shopId, userId: o.userId }, [{ productId: restockProductId, kind: 'SALE_RETURN', quantity: 1, invoiceId, invoiceLineId: lineId, refundId }]);
    }
    const { number, prefix } = await nextCreditNoteNumber(tx, o.shopId);
    await tx.refund.create({
      data: {
        id: refundId, shopId: o.shopId, kind: 'INVOICE', number, numberDisplay: `${prefix}${String(number).padStart(5, '0')}`, invoiceId, reason: 'FAULTY',
        netMinor: amountMinor, taxMinor: 0, totalMinor: amountMinor, paidOutMinor: amountMinor, sessionId: f.sessionId, registerId: f.registerId, businessDate: today(),
        createdByUserId: o.userId, billToName: 'Ana Lopez',
      },
    });
    await tx.refundLine.create({
      data: { shopId: o.shopId, refundId, invoiceLineId: lineId, quantity: 1, netMinor: amountMinor, taxMinor: 0, totalMinor: amountMinor, rateMilliPct: 0, restockedQuantity: restockProductId ? 1 : 0 },
    });
    await tx.payment.create({
      data: {
        shopId: o.shopId, kind: 'REFUND', invoiceId, refundId, method: 'CASH', methodLabel: 'Cash', amountMinor: -amountMinor, sessionId: f.sessionId, registerId: f.registerId,
        businessDate: today(), createdByUserId: o.userId,
      },
    });
    const cached = await recomputeInvoiceBalance(tx, invoiceId);
    return { refundId, number, cached };
  });
}

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  a = await ownerWithShop(app, { country: 'US', shopName: 'S5 A' });
  b = await ownerWithShop(app, { country: 'PK', shopName: 'S5 B' });
  for (const [o, f] of [
    [a, fx.a],
    [b, fx.b],
  ] as const) {
    const t = await checkInNew(o.agent, { phone: o === a ? undefined : '+923001234568' });
    const register = await adminDb.register.findFirstOrThrow({ where: { shopId: o.shopId } });
    const product = await adminDb.product.create({
      data: { shopId: o.shopId, name: 'Screen', sku: `S5-${o.shopId.slice(-4)}`, priceMinor: 5000, createdByUserId: o.userId, searchText: 'screen', trackStock: true, warrantyDays: 180 },
    });
    await db(o).tx((tx) => applyStockMovements(tx, { shopId: o.shopId, userId: o.userId }, [{ productId: product.id, kind: 'MANUAL_RECEIVE', quantity: 5, unitCostMinor: 2000 }]));
    const session = await openSession(o, register.id);
    Object.assign(f, { registerId: register.id, sessionId: session.id, ticketId: t.id, customerId: t.customer.id, productId: product.id });
    const sale = await sell(o, f, { totalMinor: 5000, cashMinor: 5000, customerId: t.customer.id, ticketId: t.id, productId: product.id });
    const r = await refund(o, f, sale.invoiceId, sale.lineId, 1000);
    Object.assign(f, { invoiceId: sale.invoiceId, invoiceLineId: sale.lineId, refundId: r.refundId });
    await db(o).tx(async (tx) => {
      await tx.cashMovement.create({ data: { shopId: o.shopId, sessionId: session.id, kind: 'PAY_OUT', amountMinor: 500, reason: 'SHOP_EXPENSE', note: 'Milk', createdByUserId: o.userId, businessDate: today() } });
      await tx.registerSessionNote.create({ data: { shopId: o.shopId, sessionId: session.id, body: 'Checked by manager', createdByUserId: o.userId } });
      await claimSalesIdempotencyKey(tx, { shopId: o.shopId, userId: o.userId, scope: 'sales.checkout', key: `key-${o.shopId}`, requestHash: salesRequestHash({ a: 1 }) });
    });
  }
});
afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

const TABLES = [
  { model: 'shopSalesSettings', table: 'shop_sales_settings', update: '"refundPolicyText" = \'x\'' },
  { model: 'register', table: 'registers', update: '"name" = \'x\'' },
  { model: 'registerSession', table: 'register_sessions', update: '"version" = "version" + 1' },
  { model: 'registerSessionNote', table: 'register_session_notes', update: null },
  { model: 'cashMovement', table: 'cash_movements', update: null },
  { model: 'invoice', table: 'invoices', update: '"status" = "status"' },
  { model: 'invoiceLine', table: 'invoice_lines', update: null },
  { model: 'payment', table: 'payments', update: null },
  { model: 'refund', table: 'refunds', update: null },
  { model: 'refundLine', table: 'refund_lines', update: null },
  { model: 'salesIdempotencyKey', table: 'sales_idempotency_keys', update: '"resultId" = \'x\'' },
] as const;

type Delegate = { findMany: (args?: unknown) => Promise<{ shopId: string }[]> };
const inShop = <T>(o: OwnerWithShop, fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
  appDb.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.shop_id', ${o.shopId}, true)`;
    return fn(tx);
  });

describe('Sprint 5 tenant isolation', () => {
  it('covers all 11 new tables', () => expect(TABLES).toHaveLength(11));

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

  for (const { table, update } of TABLES) {
    it(`${table}: RLS hides everything without a context and shop B's rows from shop A`, async () => {
      expect(await appDb.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}"`)).toEqual([]);
      expect(await inShop(a, (tx) => tx.$queryRawUnsafe<unknown[]>(`SELECT 1 FROM "${table}" WHERE "shopId" = $1`, b.shopId))).toEqual([]);
      if (update) expect(await inShop(a, (tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${update} WHERE "shopId" = $1`, b.shopId))).toBe(0);
    });
  }

  it('composite FKs refuse references to another shop', async () => {
    await expect(
      db(a).tx((tx) => tx.registerSession.create({ data: { shopId: a.shopId, registerId: fx.b.registerId, number: 9, openedByUserId: a.userId, openingFloatMinor: 0, businessDateOpened: today() } })),
    ).rejects.toThrow();
    await expect(
      db(a).tx((tx) =>
        tx.payment.create({
          data: { shopId: a.shopId, kind: 'SALE', invoiceId: fx.b.invoiceId, method: 'CARD', methodLabel: 'Card', amountMinor: 1, sessionId: fx.a.sessionId, registerId: fx.a.registerId, businessDate: today(), createdByUserId: a.userId },
        }),
      ),
    ).rejects.toThrow();
    // a money row's register must be its session's register
    await expect(
      db(a).tx((tx) =>
        tx.payment.create({
          data: { shopId: a.shopId, kind: 'DEPOSIT', ticketId: fx.a.ticketId, method: 'CARD', methodLabel: 'Card', amountMinor: 1, sessionId: fx.a.sessionId, registerId: fx.b.registerId, businessDate: today(), createdByUserId: a.userId },
        }),
      ),
    ).rejects.toThrow();
    await expect(db(a).tx((tx) => tx.refundLine.create({ data: { shopId: a.shopId, refundId: fx.a.refundId, invoiceLineId: fx.b.invoiceLineId, quantity: 1, netMinor: 1, taxMinor: 0, totalMinor: 1, rateMilliPct: 0 } }))).rejects.toThrow();
  });
});

describe('Sprint 5 immutable money records', () => {
  it('the app role cannot UPDATE or DELETE append-only rows, and the owner is refused by the trigger', async () => {
    for (const [table, set] of [
      ['payments', '"methodLabel" = \'x\''],
      ['refunds', '"note" = \'x\''],
      ['invoice_lines', '"description" = \'x\''],
      ['refund_lines', '"quantity" = 0'],
      ['cash_movements', '"note" = \'xxx\''],
      ['register_session_notes', '"body" = \'xxx\''],
    ] as const) {
      await expect(inShop(a, (tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${set} WHERE "shopId" = $1`, a.shopId)), table).rejects.toThrow(/permission denied/);
      await expect(adminDb.$executeRawUnsafe(`UPDATE "${table}" SET ${set} WHERE "shopId" = $1`, a.shopId), table).rejects.toThrow(/append-only|immutable/);
    }
    for (const table of ['invoices', 'invoice_lines', 'payments', 'refunds', 'refund_lines', 'cash_movements', 'register_session_notes', 'register_sessions', 'registers', 'shop_sales_settings', 'sales_idempotency_keys']) {
      await expect(inShop(a, (tx) => tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "shopId" = $1`, a.shopId)), table).rejects.toThrow(/permission denied/);
    }
  });

  it('invoices: only the void columns (once) and the recomputed cached columns can change', async () => {
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE invoices SET "totalMinor" = 1 WHERE "id" = ${fx.a.invoiceId}`)).rejects.toThrow(/permission denied/);
    await expect(adminDb.$executeRaw`UPDATE invoices SET "totalMinor" = 1 WHERE "id" = ${fx.a.invoiceId}`).rejects.toThrow(/immutable/);
    // writing a wrong cached value is silently corrected by the trigger
    await inShop(a, (tx) => tx.$executeRaw`UPDATE invoices SET "balanceDueMinor" = 999999, "status" = 'UNPAID' WHERE "id" = ${fx.a.invoiceId}`);
    const inv = await adminDb.invoice.findUniqueOrThrow({ where: { id: fx.a.invoiceId } });
    expect(inv).toMatchObject({ paidMinor: 5000, creditedMinor: 1000, refundedMinor: 1000, balanceDueMinor: 0, status: 'PARTIALLY_REFUNDED' });
    // customerId can only be unlinked by erase
    await expect(adminDb.$executeRaw`UPDATE invoices SET "customerId" = NULL WHERE "id" = ${fx.a.invoiceId}`).rejects.toThrow(/immutable/);
    await expect(adminDb.$executeRaw`UPDATE payments SET "customerId" = NULL WHERE "invoiceId" = ${fx.a.invoiceId}`).rejects.toThrow(/immutable/);
  });

  it('a void is set once and turns the invoice VOID with no balance', async () => {
    const s = await sell(a, fx.a, { totalMinor: 2000, cardMinor: 500 });
    expect(s.cached).toMatchObject({ balanceDueMinor: 1500, status: 'PARTIALLY_PAID' });
    await inShop(a, (tx) => tx.$executeRaw`UPDATE invoices SET "voidedAt" = now(), "voidedByUserId" = ${a.userId}, "voidReason" = 'WRONG_ITEMS' WHERE "id" = ${s.invoiceId}`);
    expect(await adminDb.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } })).toMatchObject({ status: 'VOID', balanceDueMinor: 0 });
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE invoices SET "voidReason" = 'OTHER' WHERE "id" = ${s.invoiceId}`)).rejects.toThrow(/set once/);
    // a void needs a reason and a user (CHECK)
    const t = await sell(a, fx.a, { totalMinor: 100 });
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE invoices SET "voidedAt" = now() WHERE "id" = ${t.invoiceId}`)).rejects.toThrow(/invoices_void_check/);
  });

  it('payments CHECKs: signs, references, cash-only change and no card numbers', async () => {
    const base = { shopId: a.shopId, sessionId: fx.a.sessionId, registerId: fx.a.registerId, businessDate: today(), createdByUserId: a.userId, methodLabel: 'Card' };
    const bad = [
      { ...base, kind: 'SALE', invoiceId: fx.a.invoiceId, method: 'CARD', amountMinor: -1 },
      { ...base, kind: 'REFUND', invoiceId: fx.a.invoiceId, method: 'CARD', amountMinor: -1 },
      { ...base, kind: 'DEPOSIT', method: 'CARD', amountMinor: 100 },
      { ...base, kind: 'DEPOSIT', ticketId: fx.a.ticketId, method: 'CARD', amountMinor: 100, tenderedMinor: 100, changeMinor: 0 },
      { ...base, kind: 'DEPOSIT', ticketId: fx.a.ticketId, method: 'CARD', amountMinor: 100, cardLast4: '12345' },
      { ...base, kind: 'DEPOSIT', ticketId: fx.a.ticketId, method: 'OTHER', amountMinor: 100, otherMethodId: 'm1', reference: '4242 4242 4242 4242' },
      { ...base, kind: 'DEPOSIT', ticketId: fx.a.ticketId, method: 'CASH', amountMinor: 100, tenderedMinor: 100, changeMinor: 10 },
    ];
    for (const data of bad) await expect(db(a).tx((tx) => tx.payment.create({ data })), JSON.stringify(data)).rejects.toThrow();
  });

  it('register sessions: opening details immutable, count attempts append-only, a closed session never changes', async () => {
    const loc = await adminDb.location.findFirstOrThrow({ where: { shopId: a.shopId } });
    const register = await db(a).tx((tx) => tx.register.create({ data: { shopId: a.shopId, locationId: loc.id, name: 'Back' } }));
    const s = await openSession(a, register.id, 2000);
    expect(s.number).toBe(1);
    await expect(openSession(a, register.id)).rejects.toMatchObject({ code: 'P2002' }); // one OPEN per register
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE register_sessions SET "openingFloatMinor" = 1 WHERE "id" = ${s.id}`)).rejects.toThrow(/permission denied/);
    await expect(adminDb.$executeRaw`UPDATE register_sessions SET "openingFloatMinor" = 1 WHERE "id" = ${s.id}`).rejects.toThrow(/immutable/);
    const attempt = JSON.stringify([{ countedMinor: 1900, at: new Date().toISOString(), userId: a.userId }]);
    await inShop(a, (tx) => tx.$executeRaw`UPDATE register_sessions SET "countAttempts" = ${attempt}::jsonb WHERE "id" = ${s.id}`);
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE register_sessions SET "countAttempts" = '[]'::jsonb WHERE "id" = ${s.id}`)).rejects.toThrow(/append-only/);
    // closing needs every close column (CHECK)
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE register_sessions SET "status" = 'CLOSED' WHERE "id" = ${s.id}`)).rejects.toThrow(/register_sessions_closed_check/);
    const expected = await db(a).tx((tx) => sessionExpectedCash(tx, s.id));
    expect(expected).toBe(2000);
    await db(a).tx(async (tx) => {
      expect(await lockRegisterSession(tx, s.id, 'update')).toMatchObject({ status: 'OPEN' });
      await tx.registerSession.update({
        where: { id: s.id },
        data: { status: 'CLOSED', closedAt: new Date(), closedByUserId: a.userId, expectedCashMinor: expected, countedCashMinor: 1900, overShortMinor: -100, leftInDrawerMinor: 1000, closeNote: 'Short', zReport: {} },
      });
    });
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE register_sessions SET "closeNote" = 'Other' WHERE "id" = ${s.id}`)).rejects.toThrow(/closed register session/);
    expect(await openSession(a, register.id)).toMatchObject({ number: 2 });
  });

  it('sales settings counters can only be raised', async () => {
    await expect(inShop(a, (tx) => tx.$executeRaw`UPDATE shop_sales_settings SET "nextInvoiceNumber" = 1 WHERE "shopId" = ${a.shopId}`)).rejects.toThrow(/INVOICE_NUMBER_TOO_LOW/);
  });
});

describe('Sprint 5 helpers', () => {
  it('shop creation made Settings → Sales and Main register with market defaults', async () => {
    const [sa, sb] = await Promise.all([a, b].map((o) => adminDb.shopSalesSettings.findUniqueOrThrow({ where: { shopId: o.shopId } })));
    expect(sa).toMatchObject({ invoicePrefix: 'INV-', creditNotePrefix: 'CN-', cashVarianceNoteThresholdMinor: 500, defaultProductWarrantyDays: 90 });
    expect((sa!.otherPaymentMethods as { label: string }[]).map((m) => m.label)).toEqual(['Zelle', 'Venmo', 'Check']);
    expect(sb).toMatchObject({ cashVarianceNoteThresholdMinor: 50_000 });
    expect((sb!.otherPaymentMethods as { label: string }[]).map((m) => m.label)).toEqual(['JazzCash', 'Easypaisa', 'Bank transfer']);
    expect(await adminDb.register.findFirst({ where: { shopId: a.shopId, name: 'Main register' } })).toBeTruthy();
    // idempotent
    await db(a).tx((tx) => tx.$executeRaw`SELECT app_ensure_sales_defaults(${a.shopId})`);
    expect(await adminDb.register.count({ where: { shopId: a.shopId, name: 'Main register' } })).toBe(1);
  });

  it('invoice and credit-note numbers are gapless under concurrency and roll back with the transaction', async () => {
    const start = (await adminDb.shopSalesSettings.findUniqueOrThrow({ where: { shopId: b.shopId } })).nextInvoiceNumber;
    const got = await Promise.all(Array.from({ length: 12 }, () => db(b).tx(async (tx) => (await nextInvoiceNumber(tx, b.shopId)).number)));
    expect([...got].sort((x, y) => x - y)).toEqual(Array.from({ length: 12 }, (_, i) => start + i));
    await expect(db(b).tx(async (tx) => { await nextInvoiceNumber(tx, b.shopId); throw new Error('rollback'); })).rejects.toThrow('rollback');
    expect((await db(b).tx((tx) => nextInvoiceNumber(tx, b.shopId))).number).toBe(start + 12);
    const cn = (await adminDb.shopSalesSettings.findUniqueOrThrow({ where: { shopId: b.shopId } })).nextCreditNoteNumber;
    expect(await db(b).tx((tx) => nextCreditNoteNumber(tx, b.shopId))).toEqual({ number: cn, prefix: 'CN-' });
  });

  it('cached balances equal contracts invoiceBalance for every invoice', async () => {
    await sell(a, fx.a, { totalMinor: 3000, cashMinor: 1000, cardMinor: 500 });
    const d = await sell(a, fx.a, { totalMinor: 4000, depositsAppliedMinor: 4000 });
    expect(d.cached.status).toBe('PAID');
    const full = await sell(a, fx.a, { totalMinor: 800, cardMinor: 800 });
    expect((await refund(a, fx.a, full.invoiceId, full.lineId, 800)).cached).toMatchObject({ status: 'REFUNDED', balanceDueMinor: 0 });
    const invoices = await adminDb.invoice.findMany({ where: { shopId: a.shopId } });
    expect(invoices.length).toBeGreaterThan(4);
    for (const inv of invoices) {
      const payments = await adminDb.payment.findMany({ where: { invoiceId: inv.id } });
      const credited = (await adminDb.refund.findMany({ where: { invoiceId: inv.id, kind: 'INVOICE' } })).reduce((s, r) => s + r.totalMinor, 0);
      const expected = invoiceBalance({
        totalMinor: inv.totalMinor,
        depositsAppliedMinor: inv.depositsAppliedMinor,
        creditedMinor: credited,
        voided: inv.voidedAt !== null,
        payments: payments.map((p) => ({ kind: p.kind as 'SALE', amountMinor: p.amountMinor })),
      });
      expect({ paidMinor: inv.paidMinor, creditedMinor: inv.creditedMinor, refundedMinor: inv.refundedMinor, balanceDueMinor: inv.balanceDueMinor, status: inv.status }, inv.numberDisplay).toEqual(expected);
    }
  });

  it('ticket payment state follows deposits and the active invoice (= contracts ticketPaymentState)', async () => {
    const t = await checkInNew(a.agent);
    const state = async () => adminDb.ticket.findUniqueOrThrow({ where: { id: t.id }, select: { paymentState: true, depositMinor: true, balanceDueMinor: true, invoiceId: true, version: true } });
    const v0 = (await state()).version;
    await db(a).tx(async (tx) => {
      await tx.payment.create({
        data: { shopId: a.shopId, kind: 'DEPOSIT', ticketId: t.id, customerId: t.customer.id, method: 'CARD', methodLabel: 'Card', amountMinor: 2000, sessionId: fx.a.sessionId, registerId: fx.a.registerId, businessDate: today(), createdByUserId: a.userId },
      });
      await recomputeTicketPayment(tx, [t.id]);
    });
    expect(await state()).toMatchObject({ paymentState: 'DEPOSIT', depositMinor: 2000, balanceDueMinor: null, invoiceId: null, version: v0 });
    expect(ticketPaymentState({ invoice: null, netDepositMinor: 2000 })).toBe('DEPOSIT');
    const s = await sell(a, fx.a, { totalMinor: 5000, depositsAppliedMinor: 2000, cardMinor: 1000, ticketId: t.id, customerId: t.customer.id });
    expect(await state()).toMatchObject({ paymentState: 'BALANCE_DUE', balanceDueMinor: 2000, invoiceId: s.invoiceId });
    expect(ticketPaymentState({ invoice: { status: s.cached.status as InvoiceStatus, balanceDueMinor: s.cached.balanceDueMinor }, netDepositMinor: 2000 })).toBe('BALANCE_DUE');
    await db(a).tx(async (tx) => {
      await tx.payment.create({
        data: { shopId: a.shopId, kind: 'SALE', invoiceId: s.invoiceId, method: 'CARD', methodLabel: 'Card', amountMinor: 2000, sessionId: fx.a.sessionId, registerId: fx.a.registerId, businessDate: today(), createdByUserId: a.userId },
      });
      await recomputeInvoiceBalance(tx, s.invoiceId);
      await recomputeTicketPayment(tx, [t.id]);
    });
    expect(await state()).toMatchObject({ paymentState: 'PAID', balanceDueMinor: 0 });
    // void: the ticket goes back to its deposit
    await db(a).tx(async (tx) => {
      await tx.$executeRaw`UPDATE invoices SET "voidedAt" = now(), "voidedByUserId" = ${a.userId}, "voidReason" = 'WRONG_PRICE' WHERE "id" = ${s.invoiceId}`;
      await recomputeTicketPayment(tx, [t.id]);
    });
    expect(await state()).toMatchObject({ paymentState: 'DEPOSIT', depositMinor: 2000, invoiceId: null, balanceDueMinor: null });
  });

  it('idempotency: claim, replay, mismatch; scopes match contracts', async () => {
    expect([...SALES_IDEMPOTENCY_SCOPES_DB]).toEqual([...SALES_IDEMPOTENCY_SCOPES]);
    const key = randomUUID();
    const hash = salesRequestHash({ b: 2, a: [1, { y: 1, x: undefined }] });
    expect(hash).toBe(salesRequestHash({ a: [1, { y: 1 }], b: 2 }));
    const input = { shopId: a.shopId, userId: a.userId, scope: 'sales.payment' as const, key, requestHash: hash };
    const first = await db(a).tx(async (tx) => {
      const c = await claimSalesIdempotencyKey(tx, input);
      if (c.kind === 'claimed') await completeSalesIdempotencyKey(tx, c.id, { status: 201, body: { ok: true } }, 'pay_1');
      return c;
    });
    expect(first.kind).toBe('claimed');
    expect(await db(a).tx((tx) => claimSalesIdempotencyKey(tx, input))).toEqual({ kind: 'replay', response: { status: 201, body: { ok: true } }, resultId: 'pay_1' });
    expect(await db(a).tx((tx) => claimSalesIdempotencyKey(tx, { ...input, requestHash: salesRequestHash({ other: 1 }) }))).toEqual({ kind: 'mismatch' });
    // the same key in another scope or shop is independent
    expect((await db(a).tx((tx) => claimSalesIdempotencyKey(tx, { ...input, scope: 'sales.deposit' }))).kind).toBe('claimed');
    expect((await db(b).tx((tx) => claimSalesIdempotencyKey(tx, { ...input, shopId: b.shopId, userId: b.userId }))).kind).toBe('claimed');
    // a rolled-back claim leaves nothing behind
    const k2 = randomUUID();
    await expect(db(a).tx(async (tx) => { await claimSalesIdempotencyKey(tx, { ...input, key: k2 }); throw new Error('boom'); })).rejects.toThrow('boom');
    expect((await db(a).tx((tx) => claimSalesIdempotencyKey(tx, { ...input, key: k2 }))).kind).toBe('claimed');
  });

  it('SALE / SALE_RETURN go through the ledger with their references; integrity holds', async () => {
    const before = (await adminDb.stockLevel.findFirstOrThrow({ where: { shopId: a.shopId, productId: fx.a.productId } })).onHand;
    const s = await sell(a, fx.a, { totalMinor: 5000, cardMinor: 5000, productId: fx.a.productId });
    const r = await refund(a, fx.a, s.invoiceId, s.lineId, 5000, fx.a.productId);
    const moves = await adminDb.stockMovement.findMany({ where: { invoiceId: s.invoiceId }, orderBy: { seq: 'asc' } });
    expect(moves.map((m) => [m.kind, m.quantity, m.invoiceLineId, m.refundId])).toEqual([
      ['SALE', -1, s.lineId, null],
      ['SALE_RETURN', 1, s.lineId, r.refundId],
    ]);
    expect((await adminDb.stockLevel.findFirstOrThrow({ where: { shopId: a.shopId, productId: fx.a.productId } })).onHand).toBe(before);
    expect(await db(a).tx((tx) => stockIntegrityCheck(tx, a.shopId))).toEqual([]);
    // SALE needs its invoice refs; the deferred FK refuses an invoice that never appears
    await expect(db(a).tx((tx) => applyStockMovements(tx, { shopId: a.shopId, userId: a.userId }, [{ productId: fx.a.productId, kind: 'SALE', quantity: -1 }]))).rejects.toThrow(/invoiceId/);
    await expect(
      db(a).tx((tx) => applyStockMovements(tx, { shopId: a.shopId, userId: a.userId }, [{ productId: fx.a.productId, kind: 'SALE', quantity: -1, invoiceId: randomUUID(), invoiceLineId: randomUUID() }])),
    ).rejects.toThrow();
  });

  it('expected cash = float + cash payments + rounding − refunds − pay-outs (voided sales excluded)', async () => {
    const register = await adminDb.register.findFirstOrThrow({ where: { shopId: b.shopId } });
    expect(register.id).toBe(fx.b.registerId);
    // shop B: float 10000 + 5000 cash sale − 1000 cash refund − 500 pay-out
    expect(await db(b).tx((tx) => sessionExpectedCash(tx, fx.b.sessionId))).toBe(13_500);
  });

  it('erase unlinks invoices, payments and credit notes but keeps the bill-to snapshot (R4)', async () => {
    const t = await checkInNew(a.agent);
    const s = await sell(a, fx.a, { totalMinor: 1200, cashMinor: 1200, customerId: t.customer.id, ticketId: t.id });
    const st = await adminDb.ticketStatus.findFirstOrThrow({ where: { shopId: a.shopId, category: 'CLOSED' } });
    await adminDb.ticket.update({ where: { id: t.id }, data: { statusId: st.id, statusCategory: 'CLOSED', closedAt: new Date() } });
    const counts = await db(a).tx(async (tx) => eraseCustomer(tx, t.customer.id));
    expect(counts.sales).toEqual({ invoices: 1, payments: 1, creditNotes: 0 });
    const inv = await adminDb.invoice.findUniqueOrThrow({ where: { id: s.invoiceId } });
    expect(inv).toMatchObject({ customerId: null, billToName: 'Ana Lopez', billToEmail: 'ana@example.test', billToAddress: '1 Main St', buyerTaxId: 'TAX-1' });
    expect(await adminDb.payment.count({ where: { customerId: t.customer.id } })).toBe(0);
    // the GUC does not leak: a later direct unlink is refused again
    await expect(adminDb.$executeRaw`UPDATE invoices SET "customerId" = NULL WHERE "id" = ${fx.a.invoiceId}`).rejects.toThrow(/immutable/);
  });
});
