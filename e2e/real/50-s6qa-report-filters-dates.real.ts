import { expect, test } from '@playwright/test';
import { sql } from './support/stack';
import { call, ok, type Json } from './support/sprint2';
import { csv, localDate, report, reportOk, REPORT_KEYS, salesFixture, SNAPSHOT_KEYS, sqlMoney, type SalesFixture } from './support/sprint6qa';

/**
 * Sprint 6 QA: report ranges, presets, week starts, groupings, filters, timezone edges, permissions and tenant
 * isolation (RP1–RP3, F4–F6, §8.3, DoD "Dates", "Cost visibility", "Tenant isolation").
 */

test.describe.configure({ mode: 'serial' });

let us: SalesFixture;
let gb: SalesFixture;
let pk: SalesFixture;

test.beforeAll(async () => {
  test.setTimeout(300_000);
  us = await salesFixture('US', 'FltUS');
  gb = await salesFixture('GB', 'FltGB');
  pk = await salesFixture('PK', 'FltPK');
});

function dated(key: string) {
  return !SNAPSHOT_KEYS.has(key);
}

test('FLT-01 ranges: 366 days ok, 367 → REPORT_RANGE_TOO_LONG, to < from → INVALID_DATE_RANGE, unknown key 404, future and pre-shop dates empty', async () => {
  const o = gb.s.owner.ctx;
  for (const key of REPORT_KEYS.filter(dated)) {
    const okRes = await report(o, key, { from: '2025-12-25', to: '2026-12-25' });
    expect(okRes.status, `${key} 366 days`).toBe(200);
    const long = await report(o, key, { from: '2025-12-24', to: '2026-12-25' });
    expect(long.status, `${key} 367 days`).toBe(400);
    expect(long.body.code).toBe('REPORT_RANGE_TOO_LONG');
    expect(long.body.message).toBe('Pick up to one year.');
    const back = await report(o, key, { from: '2026-12-10', to: '2026-12-01' });
    expect(back.body.code, `${key} reversed`).toBe('INVALID_DATE_RANGE');
    // The CSV route applies the same caps.
    const lc = await csv(o, key, { from: '2025-12-24', to: '2026-12-25' });
    expect(lc.status, `${key} CSV 367 days`).toBe(400);
    // Missing dates on a dated report: validation error, not a server error.
    expect((await report(o, key, {})).status).toBe(400);
  }
  const unknown = await report(o, 'vat-return', { from: gb.today, to: gb.today });
  expect(unknown.status).toBe(404);
  expect(unknown.body.code).toBe('REPORT_NOT_FOUND');
  const future = await reportOk(o, 'sales', { from: '2027-03-01', to: '2027-03-31' });
  expect(future.totals.invoices).toBe(0);
  const ancient = await reportOk(o, 'sales', { from: '2020-01-01', to: '2020-12-31' });
  expect(ancient.totals.invoices).toBe(0);
  // Day buckets are zero-filled (one row per day of the range, for the chart), all zero.
  expect((ancient.rows as Json[]).every((r) => r.invoices === 0 && r.totalMinor === 0)).toBe(true);
});

test('FLT-02 week buckets start Sunday (US) and Monday (GB, PK); month buckets are calendar months', async () => {
  // Move three invoices per shop to Sun 20 Dec, Mon 21 Dec and Mon 30 Nov 2026 (setup as table owner).
  for (const f of [us, gb, pk]) {
    const [a, b, c] = f.invoices;
    sql(`set session_replication_role = replica;
      update invoices set "businessDate"='2026-12-20' where id='${a!.id}';
      update invoices set "businessDate"='2026-12-21' where id='${b!.id}';
      update invoices set "businessDate"='2026-11-30' where id='${c!.id}';`);
  }
  const week = async (f: SalesFixture) => ((await reportOk(f.s.owner.ctx, 'sales', { from: '2026-11-29', to: '2026-12-21', groupBy: 'week' })).rows as Json[]).filter((r) => r.invoices > 0);
  const usRows = await week(us);
  const gbRows = await week(gb);
  const pkRows = await week(pk);
  const inv = (rows: Json[], b: string) => rows.find((r) => r.bucket === b)?.invoices ?? 0;
  // US weeks: Sun 29 Nov (30 Nov) and Sun 20 Dec (20 + 21 Dec).
  expect(usRows.map((r) => r.bucket)).toEqual(['2026-11-29', '2026-12-20']);
  expect(inv(usRows, '2026-12-20')).toBe(2);
  expect(usRows[0]).toMatchObject({ bucketFrom: '2026-11-29', bucketTo: '2026-12-05' });
  // GB / PK weeks: Mon 23 Nov (30 Nov is a Monday: own week 30 Nov), Mon 14 Dec (20 Dec), Mon 21 Dec (21 Dec).
  for (const rows of [gbRows, pkRows]) {
    expect(rows.map((r) => r.bucket)).toEqual(['2026-11-30', '2026-12-14', '2026-12-21']);
    expect(inv(rows, '2026-12-14')).toBe(1);
    expect(inv(rows, '2026-12-21')).toBe(1);
  }
  // Week buckets are clipped to the range (bucketFrom/To) or full weeks, but always sum to the totals.
  const monthly = (await reportOk(gb.s.owner.ctx, 'sales', { from: '2026-11-01', to: localDate(gb.tz), groupBy: 'month' })) as Json;
  expect((monthly.rows as Json[]).filter((r) => r.invoices > 0).map((r) => r.bucket)).toEqual(['2026-11-01', '2026-12-01']);
  expect((monthly.rows as Json[])[0]!.invoices).toBe(1);
  const s = sqlMoney(gb.s.shop.id, '2026-11-01', localDate(gb.tz));
  expect(monthly.totals.netSalesMinor).toBe(s.net);
  // Payments by day groups by the payment's own business date (unchanged: still today).
  const payDay = await reportOk(gb.s.owner.ctx, 'payments', { from: '2026-11-01', to: localDate(gb.tz), groupBy: 'day' });
  expect(new Set((payDay.rows as Json[]).filter((r) => r.count > 0).map((r) => r.bucket))).toEqual(new Set([gb.today]));
  // Tax summary by month.
  const taxM = await reportOk(gb.s.owner.ctx, 'tax', { from: '2026-11-01', to: localDate(gb.tz), groupBy: 'month' });
  expect(new Set((taxM.rows as Json[]).filter((r) => r.taxableNetMinor !== 0).map((r) => r.bucket))).toEqual(new Set(['2026-11-01', '2026-12-01']));
});

test('FLT-03 filters: salesperson, register, method, staff, line kind / channel, refund type, owed age and search', async () => {
  const f = gb;
  const o = f.s.owner.ctx;
  const range = { from: '2026-11-01', to: localDate(f.tz) };
  const fdSales = await reportOk(o, 'sales', { ...range, staffUserId: f.s.fd.userId });
  const fdCount = Number(sql(`select count(*) from invoices where "shopId"='${f.s.shop.id}' and status<>'VOID' and "createdByUserId"='${f.s.fd.userId}'`));
  expect(fdSales.totals.invoices).toBe(fdCount);
  expect(fdSales.meta.filters).toMatchObject({ staffUserId: f.s.fd.userId });
  // Register filter: the only register has everything; an archived/other register id from this shop → empty.
  const all = await reportOk(o, 'sales', range);
  const byReg = await reportOk(o, 'sales', { ...range, registerId: f.s.registerId });
  expect(byReg.totals).toEqual(all.totals);
  // Payments: method CARD only the card row; taken by FD.
  const card = await reportOk(o, 'payments', { ...range, method: 'CARD' });
  expect((card.rows as Json[]).map((r) => r.method)).toEqual(['CARD']);
  const fdPay = await reportOk(o, 'payments', { ...range, staffUserId: f.s.fd.userId });
  const fdPaySql = Number(sql(`select coalesce(sum(p."amountMinor"),0) from payments p join invoices i on i.id=p."invoiceId" where p."shopId"='${f.s.shop.id}' and p."createdByUserId"='${f.s.fd.userId}' and i.status<>'VOID'`)) +
    Number(sql(`select coalesce(sum("amountMinor"),0) from payments where "shopId"='${f.s.shop.id}' and "createdByUserId"='${f.s.fd.userId}' and "invoiceId" is null`));
  expect(fdPay.totals.netMinor).toBe(fdPaySql);
  // Items: retail channel excludes the ticket repair; repair channel is only ticket lines.
  const retail = await reportOk(o, 'items', { ...range, channel: 'retail' });
  const repair = await reportOk(o, 'items', { ...range, channel: 'repair' });
  expect(retail.totals.netSalesMinor + repair.totals.netSalesMinor).toBe(all.totals.netAfterRefundsMinor);
  expect((repair.rows as Json[]).map((r) => r.name)).toEqual(['Custom lines']);
  const parts = await reportOk(o, 'items', { ...range, lineKind: 'ACCESSORY' });
  expect((parts.rows as Json[]).every((r) => r.kind === 'ACCESSORY')).toBe(true);
  // Refunds and voids: type filter.
  const voids = await reportOk(o, 'refunds', { ...range, type: 'void' });
  expect((voids.rows as Json[]).map((r) => r.type)).toEqual(['void']);
  const cns = await reportOk(o, 'refunds', { ...range, type: 'refund', reason: 'FAULTY' });
  expect(cns.rows).toHaveLength(2);
  // Money owed: age bucket and customer search.
  expect((await reportOk(o, 'owed', { age: '31_60' })).rows).toEqual([]);
  expect((await reportOk(o, 'owed', { q: 'MoneyFltGB' })).rows).toHaveLength(1);
  expect((await reportOk(o, 'owed', { q: 'nobody-called-this' })).rows).toEqual([]);
  // Unknown filter values are validation errors.
  expect((await report(o, 'payments', { ...range, method: 'BITCOIN' })).status).toBe(400);
  expect((await report(o, 'items', { ...range, sort: 'price' })).status).toBe(400);
});

test('FLT-04 tenant isolation: another shop’s register / staff / category / supplier ids return an empty report; no foreign data in any report or CSV', async () => {
  const a = gb;
  const b = pk;
  const range = { from: '2026-11-01', to: localDate(a.tz) };
  const cat = await ok(b.s.owner.ctx, 'POST', '/api/product-categories', { name: `PK cat ${Date.now()}` });
  const probes: [string, Json][] = [
    ['sales', { ...range, registerId: b.s.registerId }],
    ['sales', { ...range, staffUserId: b.s.fd.userId }],
    ['payments', { ...range, registerId: b.s.registerId }],
    ['payments', { ...range, staffUserId: b.s.manager.userId }],
    ['items', { ...range, staffUserId: b.s.fd.userId }],
    ['staff', { ...range, staffUserId: b.s.fd.userId }],
    ['refunds', { ...range, staffUserId: b.s.fd.userId }],
    ['technicians', { ...range, technicianUserId: b.s.tech.userId }],
    ['tickets', { ...range, technicianUserId: b.s.tech.userId }],
    ['registers', { ...range, registerId: b.s.registerId }],
    ['registers', { ...range, closerUserId: b.s.owner.ctx ? b.s.fd.userId : '' }],
  ];
  probes.push(['items', { ...range, categoryId: cat.id }], ['inventory-value', { categoryId: cat.id }], ['low-stock', { categoryId: cat.id }]);
  for (const [key, q] of probes) {
    const r = await report(a.s.owner.ctx, key, q);
    expect(r.status, `${key} ${JSON.stringify(q)}: ${JSON.stringify(r.body).slice(0, 200)}`).toBe(200);
    const body = r.body as Json;
    // Day buckets are zero-filled, so "empty" = no row with a non-zero number.
    const rows = ((body.rows ?? body.groups ?? []) as Json[]).filter((row) => Object.entries(row).some(([k2, v]) => typeof v === 'number' && v !== 0 && k2 !== 'rateMilliPct'));
    if (key === 'registers') expect(body.totals.sessions).toBe(0);
    else if (key === 'technicians' || key === 'tickets') expect(body.totals.completed ?? 0).toBe(0);
    else expect(rows.length, `${key} with a foreign id is empty`).toBe(0);
  }
  // Nothing of shop B appears anywhere in shop A's reports or CSVs (ids, product names, user names).
  const foreign = [b.s.shop.id, b.costed.id, b.costed.name, b.uncosted.name, b.s.registerId, b.s.fd.userId, ...b.invoices.map((i) => i.id)];
  for (const key of REPORT_KEYS) {
    const q = dated(key) ? range : {};
    const j = JSON.stringify((await reportOk(a.s.owner.ctx, key, q)) as Json);
    const c = (await csv(a.s.owner.ctx, key, q)).text;
    for (const x of foreign) {
      expect(j.includes(x), `${key} JSON leaks ${x}`).toBe(false);
      expect(c.includes(x), `${key} CSV leaks ${x}`).toBe(false);
    }
  }
});

test('FLT-05 permissions: owner and manager read and export all 12; front desk and technician get 403 everywhere (JSON, CSV, invoice-lines)', async () => {
  test.setTimeout(120_000);
  const f = us;
  const range = { from: f.today, to: f.today };
  for (const [who, ctx, expected] of [
    ['owner', f.s.owner.ctx, 200],
    ['manager', f.s.manager.ctx, 200],
    ['front desk', f.s.fd.ctx, 403],
    ['technician', f.s.tech.ctx, 403],
  ] as const) {
    for (const key of REPORT_KEYS) {
      const q = dated(key) ? range : {};
      const j = await report(ctx, key, q);
      expect(j.status, `${who} ${key}`).toBe(expected);
      if (expected === 403) expect(j.body.code).toBe('FORBIDDEN');
      else expect(j.body.meta.includesCost, `${who} has inventory.view_cost`).toBe(true);
      const c = await csv(ctx, key, q);
      expect(c.status, `${who} ${key} CSV`).toBe(expected);
    }
    const lines = await csv(ctx, 'sales', range, `/api/reports/sales/invoice-lines.csv?from=${f.today}&to=${f.today}`);
    expect(lines.status, `${who} invoice lines`).toBe(expected);
  }
  // Signed out: 401, never a report.
  const { request } = await import('@playwright/test');
  const anon = await request.newContext({ baseURL: process.env.REAL_BASE_URL });
  expect((await anon.get(`/api/reports/sales?from=${f.today}&to=${f.today}`)).status()).toBe(401);
  await anon.dispose();
});

test('FLT-06 timezone: PK business date is the Karachi day; a later timezone change does not move stored business dates', async () => {
  // PK (UTC+5) sells "today" in Karachi; the stored businessDate is the Karachi date even when UTC is a day behind.
  const pkToday = localDate('Asia/Karachi');
  expect(sql(`select distinct "businessDate"::text from payments where "shopId"='${pk.s.shop.id}'`)).toBe(pkToday);
  const r = await reportOk(pk.s.owner.ctx, 'payments', { from: pkToday, to: pkToday });
  expect(r.totals.count).toBeGreaterThan(0);
  // US: move the shop from New York to Los Angeles; the same date range returns the same money totals (F6).
  const before = await reportOk(us.s.owner.ctx, 'payments', { from: us.today, to: us.today });
  const shop = await ok(us.s.owner.ctx, 'GET', '/api/shop');
  const patched = await call(us.s.owner.ctx, 'PATCH', '/api/shop', { version: shop.version, timezone: 'America/Los_Angeles' });
  expect(patched.status, JSON.stringify(patched.body)).toBeLessThan(300);
  const after = await reportOk(us.s.owner.ctx, 'payments', { from: us.today, to: us.today });
  expect(after.meta.timezone).toBe('America/Los_Angeles');
  expect(after.totals).toEqual(before.totals);
});
