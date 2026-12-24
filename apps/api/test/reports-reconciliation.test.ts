/**
 * Sprint 6 reports reconciliation (story §2, F7–F10, F12; R6): one known dataset per market (US, GB, PK) with
 * discounts, split tenders, a void on a later day, a partial credit note on a later date (restocked), deposits and a
 * deposit refund, a warranty line and a line without cost. Every figure is asserted against hand-computed values and
 * against plain SQL sums of the invoices / credit notes (tax reconciliation F9). Each JSON report must use at most
 * REPORT_MAX_STATEMENTS statements.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type CountryCode, marginBp, REPORT_MAX_STATEMENTS, reportToday } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/auth-context';
import { ReportsService } from '../src/reports/reports.service';
import { addMember, type Member, ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { type Books, closedSession, creditNote, deposit, depositRefund, invoice, type InvoiceOut, openBooks, voidInvoice } from './s6';

let app: NestExpressApplication;
let adminDb: PrismaClient;

const D1 = '2026-11-02';
const D2 = '2026-11-03';
const D3 = '2026-11-10';
const RANGE = `from=${D1}&to=${D3}&preset=custom`;

interface Market {
  country: CountryCode;
  timezone: string;
  owner: OwnerWithShop;
  desk: Member;
  books: Books;
  a: InvoiceOut;
  b: InvoiceOut;
  c: InvoiceOut;
  e: InvoiceOut;
  actor: Actor;
}

const MARKETS: { country: CountryCode; timezone: string }[] = [
  { country: 'US', timezone: 'America/New_York' },
  { country: 'GB', timezone: 'Europe/London' },
  { country: 'PK', timezone: 'Asia/Karachi' },
];
const markets: Market[] = [];

async function dataset(country: CountryCode, timezone: string): Promise<Market> {
  const owner = await ownerWithShop(app, { country, timezone, shopName: `Recon ${country}` });
  const desk = await addMember(app, adminDb, owner.shopId, 'FRONT_DESK', `Desk ${country}`);
  const books = await openBooks(adminDb, owner.shopId, owner.userId);
  const t1 = await checkInNew(owner.agent);
  const t2 = await checkInNew(owner.agent);

  // A (D1): part ×2 with a 10.00 discount + service; split card / cash.
  const a = await invoice(adminDb, books, {
    date: D1,
    by: owner.userId,
    billToName: 'Jane Smith',
    lines: [
      { kind: 'PART', quantity: 2, net: 10_000, tax: 800, discount: 1_000, cost: 4_000 },
      { kind: 'SERVICE', net: 5_000, tax: 0, taxClass: 'SERVICES', cost: null },
    ],
    pay: [
      { method: 'CARD', amount: 10_000 },
      { method: 'CASH', amount: 5_800 },
    ],
  });
  // B (D1): paid cash, voided on D2 → out of every sales figure, listed as a void on D1.
  const b = await invoice(adminDb, books, { date: D1, by: owner.userId, lines: [{ net: 3_000, tax: 240 }], pay: [{ method: 'CASH', amount: 3_240 }] });
  await voidInvoice(adminDb, b.id, { by: desk.userId, at: new Date(`${D2}T15:00:00Z`), reason: 'WRONG_ITEMS' });
  // Deposits: T1 on D1 (applied to C), T2 on D2 (returned on D3).
  await deposit(adminDb, books, { date: D1, by: desk.userId, ticketId: t1.id, amount: 1_000 });
  await deposit(adminDb, books, { date: D2, by: desk.userId, ticketId: t2.id, amount: 2_000 });
  // C (D2, front desk): accessory + a warranty part at 0; deposit applied + cash.
  const c = await invoice(adminDb, books, {
    date: D2,
    by: desk.userId,
    depositsApplied: 1_000,
    lines: [
      { kind: 'ACCESSORY', net: 2_000, tax: 160, cost: 800, ticketId: t1.id },
      { kind: 'PART', net: 0, tax: 0, cost: 1_500, warrantyClaim: true, ticketId: t1.id, rateName: 'Sales tax', rateMilliPct: 8000, taxClass: 'GOODS' },
    ],
    pay: [{ method: 'CASH', amount: 1_160 }],
  });
  // E (D2): unpaid, one line without a cost.
  const e = await invoice(adminDb, books, {
    date: D2,
    by: owner.userId,
    billToName: 'Acme Ltd',
    unpaidReason: 'PAY_NEXT_VISIT',
    lines: [
      { net: 7_000, tax: 560, cost: 3_000 },
      { net: 1_000, tax: 80, cost: null },
    ],
  });
  // D3: credit note on A, one part back (restocked), cash out; deposit refund of T2.
  await creditNote(adminDb, books, {
    date: D3,
    by: owner.userId,
    invoiceId: a.id,
    billToName: 'Jane Smith',
    lines: [{ invoiceLineId: a.lineIds[0]!, quantity: 1, net: 5_000, tax: 400, restocked: 1 }],
    paidOut: [{ method: 'CASH', amount: 5_400 }],
  });
  await depositRefund(adminDb, books, { date: D3, by: desk.userId, ticketId: t2.id, amount: 2_000 });
  // A register session closed at 03:30 UTC on D2: D1 evening in New York, D2 in London and Karachi (F6).
  await closedSession(adminDb, books, { by: owner.userId, openedAt: new Date(`${D1}T13:00:00Z`), closedAt: new Date(`${D2}T03:30:00Z`), expected: 200_000, counted: 100_000, note: 'Short' });

  const actor: Actor = { userId: owner.userId, name: owner.name, email: owner.email, shopId: owner.shopId, role: 'OWNER' } as Actor;
  return { country, timezone, owner, desk, books, a, b, c, e, actor };
}

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  for (const m of MARKETS) markets.push(await dataset(m.country, m.timezone));
}, 120_000);
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const get = async (m: Market, path: string) => {
  const res = await m.owner.agent.get(path);
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};

describe.each(MARKETS.map((m) => m.country))('reconciliation (%s)', (country) => {
  const m = () => markets.find((x) => x.country === country)!;

  it('sales summary: hand-computed totals, buckets, COGS and margin on known-cost lines', async () => {
    const body = await get(m(), `/api/reports/sales?${RANGE}&groupBy=day`);
    expect(body.meta).toMatchObject({ key: 'sales', from: D1, to: D3, timezone: m().timezone, country, includesCost: true, definitionVersion: 1 });
    expect(body.meta.definition).toEqual(expect.any(String));
    expect(body.totals).toMatchObject({
      invoices: 3,
      grossSalesMinor: 26_000,
      discountsMinor: 1_000,
      netSalesMinor: 25_000,
      taxMinor: 1_600,
      totalMinor: 26_600,
      refundCount: 1,
      refundNetMinor: 5_000,
      refundTaxMinor: 400,
      refundTotalMinor: 5_400,
      netAfterRefundsMinor: 20_000,
      totalAfterRefundsMinor: 21_200,
      cogsMinor: 8_000 + 800 + 1_500 + 3_000 - 4_000,
      grossProfitMinor: 19_000 - 9_300,
      marginBp: marginBp(19_000, 9_300),
    });
    expect(body.costUnknown).toEqual({ lines: 1, netMinor: 1_000 });
    expect(body.rows).toHaveLength(9);
    const d1 = body.rows.find((r: { bucket: string }) => r.bucket === D1);
    const d3 = body.rows.find((r: { bucket: string }) => r.bucket === D3);
    expect(d1).toMatchObject({ invoices: 1, netSalesMinor: 15_000, taxMinor: 800, refundCount: 0 });
    expect(d3).toMatchObject({ invoices: 0, netSalesMinor: 0, refundCount: 1, refundNetMinor: 5_000, netAfterRefundsMinor: -5_000 });
    // Plain SQL: non-void invoices on their date minus credit notes on theirs.
    const [sql] = await adminDb.$queryRaw<{ net: bigint; tax: bigint; cn: bigint }[]>`
      SELECT (SELECT sum("subtotalMinor") FROM invoices WHERE "shopId" = ${m().owner.shopId} AND "voidedAt" IS NULL AND "businessDate" BETWEEN ${D1}::date AND ${D3}::date) AS net,
             (SELECT sum("taxTotalMinor") FROM invoices WHERE "shopId" = ${m().owner.shopId} AND "voidedAt" IS NULL AND "businessDate" BETWEEN ${D1}::date AND ${D3}::date) AS tax,
             (SELECT sum("netMinor") FROM refunds WHERE "shopId" = ${m().owner.shopId} AND kind = 'INVOICE' AND "businessDate" BETWEEN ${D1}::date AND ${D3}::date) AS cn`;
    expect(body.totals.netSalesMinor).toBe(Number(sql!.net));
    expect(body.totals.taxMinor).toBe(Number(sql!.tax));
    expect(body.totals.netAfterRefundsMinor).toBe(Number(sql!.net) - Number(sql!.cn));
    // The bucket rows add up to the totals.
    const sum = (k: string) => body.rows.reduce((s: number, r: Record<string, number>) => s + r[k]!, 0);
    for (const k of ['invoices', 'netSalesMinor', 'taxMinor', 'refundTotalMinor', 'netAfterRefundsMinor', 'cogsMinor']) expect(sum(k)).toBe(body.totals[k]);
  });

  it('a void on a later day leaves the original day; filters by salesperson and register', async () => {
    const d1 = await get(m(), `/api/reports/sales?from=${D1}&to=${D1}&preset=custom`);
    expect(d1.totals.invoices).toBe(1);
    const desk = await get(m(), `/api/reports/sales?${RANGE}&staffUserId=${m().desk.userId}`);
    expect(desk.totals).toMatchObject({ invoices: 1, netSalesMinor: 2_000, refundCount: 0 });
    const owner = await get(m(), `/api/reports/sales?${RANGE}&staffUserId=${m().owner.userId}`);
    expect(owner.totals).toMatchObject({ invoices: 2, netSalesMinor: 23_000, refundCount: 1, netAfterRefundsMinor: 18_000 });
    const reg = await get(m(), `/api/reports/sales?${RANGE}&registerId=${m().books.registerId}`);
    expect(reg.totals.netAfterRefundsMinor).toBe(20_000);
  });

  it('payments by method: voided sale payments out, deposits in, refunds negative', async () => {
    const body = await get(m(), `/api/reports/payments?${RANGE}`);
    const cash = body.rows.find((r: { method: string }) => r.method === 'CASH');
    const card = body.rows.find((r: { method: string }) => r.method === 'CARD');
    expect(cash).toMatchObject({ salesMinor: 6_960, depositsMinor: 3_000, refundedMinor: -5_400, depositsReturnedMinor: -2_000, netMinor: 2_560 });
    expect(card).toMatchObject({ salesMinor: 10_000, netMinor: 10_000 });
    expect(body.totals.netMinor).toBe(12_560);
    expect(body.memo.depositsAppliedMinor).toBe(1_000);
    const [sql] = await adminDb.$queryRaw<{ s: bigint }[]>`
      SELECT sum(p."amountMinor") AS s FROM payments p LEFT JOIN invoices i ON i.id = p."invoiceId"
       WHERE p."shopId" = ${m().owner.shopId} AND p."businessDate" BETWEEN ${D1}::date AND ${D3}::date AND NOT (p.kind = 'SALE' AND i."voidedAt" IS NOT NULL)`;
    expect(body.totals.netMinor).toBe(Number(sql!.s));
  });

  it('tax summary reconciles with invoice and credit-note tax (F9)', async () => {
    const body = await get(m(), `/api/reports/tax?${RANGE}`);
    expect(body.totals).toMatchObject({ netMinor: 20_000, taxMinor: 1_200, invoiceCount: 3, creditNoteCount: 1 });
    const [sql] = await adminDb.$queryRaw<{ inv: bigint; cn: bigint }[]>`
      SELECT (SELECT sum("taxTotalMinor") FROM invoices WHERE "shopId" = ${m().owner.shopId} AND "voidedAt" IS NULL AND "businessDate" BETWEEN ${D1}::date AND ${D3}::date) AS inv,
             (SELECT sum("taxMinor") FROM refunds WHERE "shopId" = ${m().owner.shopId} AND kind = 'INVOICE' AND "businessDate" BETWEEN ${D1}::date AND ${D3}::date) AS cn`;
    expect(body.totals.taxMinor).toBe(Number(sql!.inv) - Number(sql!.cn));
    const rowsTax = body.rows.reduce((s: number, r: { taxMinor: number }) => s + r.taxMinor, 0);
    const rowsNet = body.rows.reduce((s: number, r: { taxableNetMinor: number }) => s + r.taxableNetMinor, 0);
    expect(rowsTax).toBe(1_200);
    expect(rowsNet).toBe(20_000);
    const groupsTax = body.groups.reduce((s: number, g: { taxMinor: number }) => s + g.taxMinor, 0);
    expect(groupsTax).toBe(1_200);
    if (country === 'GB') expect(body.note).toEqual(expect.any(String));
  });

  it('sales by item and staff sales add up to the sales summary', async () => {
    const items = await get(m(), `/api/reports/items?${RANGE}`);
    expect(items.totals).toMatchObject({ netSalesMinor: 20_000, quantityRefunded: 1, cogsMinor: 9_300, grossProfitMinor: 9_700 });
    expect(items.rows.reduce((s: number, r: { netSalesMinor: number }) => s + r.netSalesMinor, 0)).toBe(20_000);
    expect(items.warrantyCostMinor).toBe(1_500);
    expect(items.costUnknown).toEqual({ lines: 1, netMinor: 1_000 });
    const staff = await get(m(), `/api/reports/staff?${RANGE}`);
    expect(staff.totals).toMatchObject({ invoices: 3, netSalesMinor: 25_000, discountsMinor: 1_000, refundsCount: 2, refundsMinor: 7_400, voidsCount: 1, voidsMinor: 3_240 });
    // Money in taken: sales 16,960 (not the voided 32.40) + deposits 3,000.
    expect(staff.totals.paymentsMinor).toBe(19_960);
    const desk = staff.rows.find((r: { person: { userId: string } }) => r.person.userId === m().desk.userId);
    expect(desk).toMatchObject({ invoices: 1, netSalesMinor: 2_000, voidsCount: 1, refundsCount: 1, refundsMinor: 2_000, paymentsMinor: 1_160 + 3_000 });
  });

  it('refunds and voids: each on its own date, signed negative, paged', async () => {
    const body = await get(m(), `/api/reports/refunds?${RANGE}`);
    expect(body.totals).toMatchObject({ count: 3, amountMinor: -10_640 });
    expect(body.totals.byType).toEqual([
      { type: 'refund', count: 1, amountMinor: -5_400 },
      { type: 'deposit_refund', count: 1, amountMinor: -2_000 },
      { type: 'void', count: 1, amountMinor: -3_240 },
    ]);
    const types = body.rows.map((r: { type: string; businessDate: string }) => `${r.businessDate}:${r.type}`);
    expect(types.sort()).toEqual([`${D1}:void`, `${D3}:deposit_refund`, `${D3}:refund`]);
    const refund = body.rows.find((r: { type: string }) => r.type === 'refund');
    expect(refund).toMatchObject({ invoiceNumberDisplay: m().a.numberDisplay, customerName: 'Jane Smith', restockedUnits: 1, moneyOut: [{ method: 'CASH', methodLabel: 'Cash', amountMinor: 5_400 }] });
    const v = body.rows.find((r: { type: string }) => r.type === 'void');
    expect(v).toMatchObject({ documentLabel: `${m().b.numberDisplay} VOID`, reason: 'WRONG_ITEMS', user: { userId: m().desk.userId } });
    expect(body.nextCursor).toBeNull();
    const voids = await get(m(), `/api/reports/refunds?${RANGE}&type=void`);
    expect(voids.totals.count).toBe(1);
  });

  it('money owed: open balances only, search and age buckets', async () => {
    const body = await get(m(), `/api/reports/owed`);
    expect(body.meta.asOf).toBe(reportToday(new Date(), m().timezone));
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]).toMatchObject({ invoiceId: m().e.id, customerName: 'Acme Ltd', totalMinor: 8_640, paidMinor: 0, balanceDueMinor: 8_640, unpaidReason: 'PAY_NEXT_VISIT' });
    expect(body.totals).toMatchObject({ count: 1, balanceDueMinor: 8_640 });
    expect(body.buckets.reduce((s: number, b: { count: number }) => s + b.count, 0)).toBe(1);
    expect((await get(m(), `/api/reports/owed?q=acme`)).rows).toHaveLength(1);
    expect((await get(m(), `/api/reports/owed?q=${encodeURIComponent(m().e.numberDisplay.toLowerCase())}`)).rows).toHaveLength(1);
    expect((await get(m(), `/api/reports/owed?q=nobody`)).rows).toHaveLength(0);
    const [sql] = await adminDb.$queryRaw<{ s: bigint }[]>`SELECT sum("balanceDueMinor") AS s FROM invoices WHERE "shopId" = ${m().owner.shopId} AND "voidedAt" IS NULL`;
    expect(body.totals.balanceDueMinor).toBe(Number(sql!.s));
  });

  it('register sessions by the shop-local close date (F6)', async () => {
    const d1 = await get(m(), `/api/reports/registers?from=${D1}&to=${D1}&preset=custom`);
    const d2 = await get(m(), `/api/reports/registers?from=${D2}&to=${D2}&preset=custom`);
    const onD1 = country === 'US' ? 1 : 0;
    expect(d1.totals.sessions).toBe(onD1);
    expect(d2.totals.sessions).toBe(1 - onD1);
    const row = (onD1 ? d1 : d2).rows[0];
    expect(row).toMatchObject({ overShortMinor: -100_000, beyondThreshold: true, closeNote: 'Short', closedDate: onD1 ? D1 : D2 });
    expect((onD1 ? d1 : d2).totals).toMatchObject({ shortMinor: -100_000, overMinor: 0, netMinor: -100_000, beyondThreshold: 1 });
    expect(d1.openSessions).toHaveLength(1);
  });

  it('every JSON report stays within the statement budget', async () => {
    const svc = app.get(ReportsService);
    const q: Record<string, Record<string, string>> = {
      owed: {},
      'inventory-value': {},
      'low-stock': {},
    };
    for (const key of ['sales', 'payments', 'tax', 'items', 'staff', 'refunds', 'owed', 'tickets', 'technicians', 'inventory-value', 'low-stock', 'registers']) {
      const { statements } = await svc.reportWithStats(m().actor, key, q[key] ?? { from: D1, to: D3, preset: 'custom' });
      expect(statements, key).toBeLessThanOrEqual(REPORT_MAX_STATEMENTS);
    }
  });
});
