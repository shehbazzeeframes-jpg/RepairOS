import { expect, test } from '@playwright/test';
import { sql } from './support/stack';
import { ok, type Json } from './support/sprint2';
import { localDate, reportOk, salesFixture, shopTz, sqlMoney, sqlPayments, type SalesFixture } from './support/sprint6qa';

/**
 * Sprint 6 QA: money reports reconcile to the stored rows (story §2 counting rules, SR1–SR7, DoD "Report correctness")
 * in all three markets, on fresh shops with a known mix (cash/card, three salespeople, a line discount, a zero-total
 * sale, a void, a refund with and one without restock, a deposit applied at checkout, a pay-later balance) and on the
 * seeded demo shops. Every total is compared with plain SQL over the invoices / refunds / payments tables.
 */

test.describe.configure({ mode: 'serial' });

const MARKETS = ['US', 'GB', 'PK'] as const;
const fx: Partial<Record<(typeof MARKETS)[number], SalesFixture>> = {};

function sum<T>(rows: T[], f: (r: T) => number): number {
  return rows.reduce((a, r) => a + (f(r) ?? 0), 0);
}

function checkSales(shopId: string, from: string, to: string, body: Json) {
  const s = sqlMoney(shopId, from, to);
  expect(body.totals).toMatchObject({
    invoices: s.invoices,
    grossSalesMinor: s.gross,
    discountsMinor: s.discounts,
    netSalesMinor: s.net,
    taxMinor: s.tax,
    totalMinor: s.total,
    refundCount: s.refundCount,
    refundNetMinor: s.refundNet,
    refundTaxMinor: s.refundTax,
    refundTotalMinor: s.refundTotal,
    netAfterRefundsMinor: s.net - s.refundNet,
    totalAfterRefundsMinor: s.total - s.refundTotal,
  });
  const rows = body.rows as Json[];
  for (const k of ['invoices', 'grossSalesMinor', 'discountsMinor', 'netSalesMinor', 'taxMinor', 'totalMinor', 'refundTotalMinor', 'netAfterRefundsMinor'])
    expect(sum(rows, (r) => r[k]), `Σ rows ${k} = total`).toBe(body.totals[k]);
  if (s.invoices > 0) expect(body.totals.averageSaleMinor).toBe(Math.round(s.total / s.invoices));
}

function checkTax(shopId: string, from: string, to: string, body: Json) {
  const s = sqlMoney(shopId, from, to);
  const rows = body.rows as Json[];
  expect(sum(rows, (r) => r.taxMinor), 'Σ tax rows = invoice tax − credit-note tax').toBe(s.tax - s.refundTax);
  expect(sum(rows, (r) => r.taxableNetMinor), 'Σ net rows (incl. 0 % / exempt) = invoice net − credit-note net').toBe(s.net - s.refundNet);
  expect(body.totals).toMatchObject({ netMinor: s.net - s.refundNet, taxMinor: s.tax - s.refundTax, invoiceCount: s.invoices, creditNoteCount: s.refundCount });
  for (const g of body.groups as Json[]) {
    const gr = rows.filter((r) => r.group === g.group);
    expect(sum(gr, (r) => r.taxMinor), `group ${g.group} subtotal`).toBe(g.taxMinor);
    expect(sum(gr, (r) => r.taxableNetMinor)).toBe(g.netMinor);
  }
}

function checkPayments(shopId: string, from: string, to: string, body: Json) {
  const p = sqlPayments(shopId, from, to);
  const rows = body.rows as Json[];
  const byMethod = (m: string, kind: string) => p[`${kind}:${m}`]?.amount ?? 0;
  for (const r of rows) {
    if (r.method === 'OTHER') continue;
    expect(r.salesMinor, `${r.method} sales`).toBe(byMethod(r.method, 'SALE'));
    expect(r.depositsMinor, `${r.method} deposits`).toBe(byMethod(r.method, 'DEPOSIT'));
    expect(r.refundedMinor, `${r.method} refunds`).toBe(byMethod(r.method, 'REFUND'));
    expect(r.depositsReturnedMinor, `${r.method} deposit returns`).toBe(byMethod(r.method, 'DEPOSIT_RETURN'));
    expect(r.netMinor).toBe(r.salesMinor + r.depositsMinor + r.refundedMinor + r.depositsReturnedMinor);
  }
  const allSql = Object.values(p).reduce((a, x) => a + x.amount, 0);
  expect(body.totals.netMinor, 'Σ every non-void payment = net').toBe(allSql);
  for (const k of ['salesMinor', 'depositsMinor', 'refundedMinor', 'depositsReturnedMinor', 'netMinor', 'count'])
    expect(sum(rows, (r) => r[k]), `Σ rows ${k}`).toBe(body.totals[k]);
  const applied = Number(sql(`select coalesce(sum("depositsAppliedMinor"),0) from invoices where "shopId"='${shopId}' and status <> 'VOID' and "businessDate" between '${from}' and '${to}'`));
  expect(body.memo.depositsAppliedMinor, 'memo: deposits applied').toBe(applied);
}

for (const country of MARKETS) {
  test(`REC-${country} fresh ${country} shop: sales, tax, payments, items, staff, refunds, owed reconcile to SQL`, async () => {
    test.setTimeout(240_000);
    const f = await salesFixture(country, `Rec${country}`);
    fx[country] = f;
    const o = f.s.owner.ctx;
    const id = f.s.shop.id;
    const q = { from: f.today, to: f.today };

    // The business date is the shop-local day (PK is UTC+5: after 19:00 UTC it is already tomorrow there).
    expect(sql(`select distinct "businessDate"::text from invoices where "shopId"='${id}'`)).toBe(f.today);

    const sales = await reportOk(o, 'sales', q);
    checkSales(id, f.today, f.today, sales);
    expect(sales.meta).toMatchObject({ key: 'sales', from: f.today, to: f.today, timezone: f.tz, currency: f.cur, includesCost: true });
    // F7: the void is out of every sales total; the zero-total invoice is counted with amount 0.
    expect(sales.totals.invoices).toBe(f.invoices.length);
    // F10: COGS = 700 × (2 + 1 + 1 + 3) sold − 700 × 1 restocked (the unrestocked refund stays a cost).
    expect(sales.totals.cogsMinor, 'COGS restocked vs not').toBe(700 * f.unit * 6);
    // Cost unknown: the uncosted product (pay later) and the three custom lines (Diagnostics, Free check, Screen repair).
    expect(sales.costUnknown).toMatchObject({ lines: 4 });

    const tax = await reportOk(o, 'tax', q);
    checkTax(id, f.today, f.today, tax);
    if (country === 'US') {
      // By rate name; labour (services) untaxed shows as its own 0 % row.
      expect(tax.rows as Json[]).toEqual(expect.arrayContaining([
        expect.objectContaining({ rateName: 'NY combined', rateMilliPct: 8875, taxClass: 'GOODS' }),
        expect.objectContaining({ rateMilliPct: 0, taxClass: 'SERVICES', taxMinor: 0 }),
      ]));
      expect(tax.note).toBeNull();
    }
    if (country === 'GB') {
      expect(tax.note).toMatch(/^This is not a VAT return/);
      expect((tax.groups as Json[]).map((g) => g.label)).toEqual(['VAT on sales']);
    }
    if (country === 'PK') {
      // Two filing groups with subtotals: goods (GST 18 %) and services (provincial 16 %).
      expect((tax.groups as Json[]).map((g) => g.group).sort()).toEqual(['GOODS', 'SERVICES']);
      expect(new Set((tax.rows as Json[]).filter((r) => r.group === 'GOODS').map((r) => r.rateMilliPct))).toEqual(new Set([18000]));
      expect(new Set((tax.rows as Json[]).filter((r) => r.group === 'SERVICES').map((r) => r.rateMilliPct))).toEqual(new Set([16000]));
      // PKR: whole rupees everywhere.
      for (const r of tax.rows as Json[]) expect(r.taxMinor % 100, `PKR whole rupees in ${r.rateName}`).toBe(0);
    }

    const pay = await reportOk(o, 'payments', q);
    checkPayments(id, f.today, f.today, pay);
    expect(pay.memo.depositsAppliedMinor).toBe(2000 * f.unit);
    // The voided sale's cash is nowhere in Payments.
    const voidCash = Number(sql(`select coalesce(sum("amountMinor"),0) from payments where "invoiceId"='${f.voided.id}'`));
    expect(voidCash).toBeGreaterThan(0);

    const items = await reportOk(o, 'items', q);
    const glass = (items.rows as Json[]).find((r) => r.productId === f.costed.id)!;
    expect(glass).toMatchObject({ quantitySold: 7, quantityRefunded: 2, cogsMinor: 700 * f.unit * 6 });
    expect(glass.grossProfitMinor).toBe(glass.netSalesMinor - glass.cogsMinor);
    const s0 = sqlMoney(id, f.today, f.today);
    expect(items.totals.netSalesMinor, 'items net = invoice net − refund net').toBe(s0.net - s0.refundNet);
    expect(sum(items.rows as Json[], (r) => r.netSalesMinor)).toBe(items.totals.netSalesMinor);
    // Voided item is not "sold".
    expect((items.rows as Json[]).find((r) => r.productId === f.uncosted.id)!.quantitySold).toBe(2);
    // Category grouping gives the same totals.
    const byCat = await reportOk(o, 'items', { ...q, by: 'category' });
    expect(byCat.totals).toEqual(items.totals);
    expect((byCat.rows as Json[]).map((r) => r.name)).toContain('No category');

    const staff = await reportOk(o, 'staff', q);
    const per = (userId: string) => (staff.rows as Json[]).find((r) => r.person.userId === userId);
    const me = await ok(o, 'GET', '/api/me');
    const sqlCount = (uid: string) => Number(sql(`select count(*) from invoices where "shopId"='${id}' and status<>'VOID' and "createdByUserId"='${uid}'`));
    for (const uid of [me.user.id, f.s.fd.userId, f.s.manager.userId]) expect(per(uid)?.invoices ?? 0, `invoices of ${uid}`).toBe(sqlCount(uid));
    expect(per(f.s.manager.userId)!.discountsMinor, 'line discount attributed to the checkout user (F11)').toBeGreaterThan(0);
    expect(per(me.user.id)!).toMatchObject({ voidsCount: 1, refundsCount: 2 });
    expect(staff.totals.invoices).toBe(s0.invoices);
    expect(staff.totals.netSalesMinor).toBe(s0.net);

    const refunds = await reportOk(o, 'refunds', q);
    expect(refunds.totals.byType).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'refund', count: 2 }), expect.objectContaining({ type: 'void', count: 1 })]));
    expect((refunds.rows as Json[]).find((r) => r.type === 'void')!.documentLabel).toMatch(/^INV-\d{5} VOID$/);
    expect(sum(refunds.rows as Json[], (r) => r.amountMinor)).toBe(refunds.totals.amountMinor);

    const owed = await reportOk(o, 'owed');
    const owedSql = Number(sql(`select coalesce(sum("balanceDueMinor"),0) from invoices where "shopId"='${id}' and status<>'VOID' and "balanceDueMinor" > 0`));
    expect(owed.totals.balanceDueMinor).toBe(owedSql);
    expect(owed.rows).toHaveLength(1);
    expect((owed.rows as Json[])[0]).toMatchObject({ invoiceId: f.owedInvoice.id, unpaidReason: 'BUSINESS_ACCOUNT', daysOutstanding: 0, ageBucket: '0_30' });
    expect(sum(owed.buckets as Json[], (b) => b.balanceDueMinor)).toBe(owedSql);

    // Dashboard business tiles use the report helpers (DB1.5: "a tile and its report always agree").
    const dash = await ok(o, 'GET', '/api/dashboard');
    expect(dash.business.salesToday).toMatchObject({ netMinor: sales.totals.netAfterRefundsMinor, count: sales.totals.invoices, refundsMinor: sales.totals.refundTotalMinor });
    expect(dash.business.moneyOwed).toEqual({ count: owed.totals.count, totalMinor: owed.totals.balanceDueMinor });
  });
}

test('REC-04 refunds and voids on a later business day: credit note subtracted on its own date, void out of the original day', async () => {
  test.setTimeout(120_000);
  const f = fx.GB!;
  const id = f.s.shop.id;
  // Move the shop's sales to "three days ago" (test setup as the table owner; immutability triggers off for this statement).
  const d3 = localDate(f.tz, -3);
  const before = sqlMoney(id, f.today, f.today);
  sql(`set session_replication_role = replica; update invoices set "businessDate"='${d3}' where "shopId"='${id}'; update payments set "businessDate"='${d3}' where "shopId"='${id}' and kind <> 'REFUND';`);
  const old = await reportOk(f.s.owner.ctx, 'sales', { from: d3, to: d3 });
  const now = await reportOk(f.s.owner.ctx, 'sales', { from: f.today, to: f.today });
  // The invoices are now on d3; the credit notes stay on today (F8).
  expect(old.totals).toMatchObject({ invoices: before.invoices, netSalesMinor: before.net, refundCount: 0 });
  expect(now.totals).toMatchObject({ invoices: 0, netSalesMinor: 0, refundCount: 2, refundNetMinor: before.refundNet, netAfterRefundsMinor: -before.refundNet });
  // F7: the voided invoice (voided "later" relative to its d3 business date) is still out of d3's sales.
  expect(old.totals.invoices).toBe(f.invoices.length);
  // A range covering both days nets out exactly.
  const both = await reportOk(f.s.owner.ctx, 'sales', { from: d3, to: f.today, groupBy: 'day' });
  checkSales(id, d3, f.today, both);
  expect((both.rows as Json[]).map((r) => r.bucket)).toEqual(expect.arrayContaining([d3, f.today]));
  checkTax(id, d3, f.today, await reportOk(f.s.owner.ctx, 'tax', { from: d3, to: f.today }));
  // Refunds and voids: the void sits on the voided invoice's business date (d3), credit notes on today.
  const rv = await reportOk(f.s.owner.ctx, 'refunds', { from: d3, to: d3 });
  expect((rv.rows as Json[]).map((r) => r.type)).toEqual(['void']);
});

test('REC-05 seeded demo shops (US, UK, PK, last 30 days): sales, tax and payments reconcile; dashboard Money owed = report', async () => {
  test.setTimeout(120_000);
  const { apiAs } = await import('./support/stack');
  for (const [email, shopId] of [['owner@demo.test', 'seed_shop_us_demo'], ['owner.uk@demo.test', 'seed_shop_gb_demo'], ['owner.pk@demo.test', 'seed_shop_pk_demo']] as const) {
    const ctx = await apiAs(email);
    const tz = shopTz(shopId);
    const to = localDate(tz);
    const from = localDate(tz, -29);
    const q = { from, to };
    const sales = await reportOk(ctx, 'sales', q);
    expect(sales.totals.invoices, `${shopId} has seeded invoices`).toBeGreaterThan(0);
    checkSales(shopId, from, to, sales);
    checkTax(shopId, from, to, await reportOk(ctx, 'tax', q));
    checkPayments(shopId, from, to, await reportOk(ctx, 'payments', q));
    const owed = await reportOk(ctx, 'owed');
    const dash = await ok(ctx, 'GET', '/api/dashboard');
    expect(dash.business.moneyOwed).toEqual({ count: owed.totals.count, totalMinor: owed.totals.balanceDueMinor });
    const reg = await reportOk(ctx, 'registers', q);
    expect(reg.rows.length, `${shopId} closed session #1`).toBeGreaterThan(0);
    const net = Number(sql(`select coalesce(sum("overShortMinor"),0) from register_sessions where "shopId"='${shopId}' and status='CLOSED'`));
    expect(reg.totals.netMinor, 'register variance = stored over/short').toBe(net);
    expect(reg.openSessions.length).toBeGreaterThan(0);
    await ctx.dispose();
  }
});
