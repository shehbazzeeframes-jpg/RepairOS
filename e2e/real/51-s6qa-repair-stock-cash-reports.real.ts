import { expect, test } from '@playwright/test';
import { sql } from './support/stack';
import { call, checkIn, ok, setStatus, type Json } from './support/sprint2';
import { addPart, createPo, getProduct, money, orderPo, product, supplier, uniq } from './support/sprint4';
import { k, sellOk, shop5, type Shop5 } from './support/sprint5qa';
import { localDate, reportOk, shopTz } from './support/sprint6qa';

/**
 * Sprint 6 QA: repair, stock and cash reports on the real stack (TR1, TR2, IR1, IR2, CR1, F13, F15). Turnaround uses
 * a hand-computed fixture: ticket check-in and first-ready times are set in SQL to known gaps (2 h, 10 h, 30 h, 50 h)
 * → median 20 h, p90 (percentile_cont) 44 h.
 */

test.describe.configure({ mode: 'serial' });

let s: Shop5;
let tz: string;
let today: string;

test.beforeAll(async () => {
  test.setTimeout(120_000);
  s = await shop5('GB', 'Rep', 10000);
  tz = shopTz(s.shop.id);
  today = localDate(tz);
});

test('TKT-01 tickets and turnaround: counts, median / p90 from a hand fixture, collected, cancelled by reason, warranty, open now', async () => {
  test.setTimeout(120_000);
  const o = s.owner.ctx;
  const gaps = [2, 10, 30, 50];
  const done: Json[] = [];
  for (const h of gaps) {
    const t = await checkIn(o);
    await ok(o, 'POST', `/api/tickets/${t.id}/assign`, { userId: s.tech.userId });
    const r = await setStatus(o, t.id, s.statuses['Ready for pickup'].id);
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    // Check-in h hours before first ready (both today, shop-local: first ready = now).
    sql(`update tickets set "createdAt" = "firstReadyAt" - interval '${h} hours' where id='${t.id}'`);
    done.push(t);
  }
  // Check-ins moved to yesterday or earlier don't count as checked in today; first-ready all today.
  const stored = sql(`select "firstReadyAssigneeUserId" from tickets where id='${done[0]!.id}'`);
  expect(stored, 'who finished it = assignee at first ready').toBe(s.tech.userId);
  // Collect one (no charge, no items) and cancel another open ticket with a reason.
  const col = await setStatus(o, done[0]!.id, s.statuses.Collected.id);
  expect(col.status, JSON.stringify(col.body)).toBeLessThan(300);
  const toCancel = await checkIn(o);
  const c = await call(o, 'POST', `/api/tickets/${toCancel.id}/cancel`, { reason: 'DUPLICATE' }, k());
  expect(c.status, JSON.stringify(c.body)).toBe(200);
  // Warranty return on the collected ticket's device (created today; its original was finished by the tech).
  const orig = await ok(o, 'GET', `/api/tickets/${done[0]!.id}`);
  const w = await checkIn(o, { customerId: orig.customer.id, deviceId: orig.device.id, warrantyOfTicketId: orig.id });
  expect(w.id).toBeTruthy();
  // A reopen and a second READY move must not move firstReadyAt (set once).
  const firstBefore = sql(`select "firstReadyAt" from tickets where id='${done[1]!.id}'`);
  await setStatus(o, done[1]!.id, s.statuses['In repair'].id);
  await setStatus(o, done[1]!.id, s.statuses['Ready for pickup'].id);
  expect(sql(`select "firstReadyAt" from tickets where id='${done[1]!.id}'`)).toBe(firstBefore);

  const r = await reportOk(o, 'tickets', { from: localDate(tz, -3), to: today });
  const createdToday = Number(sql(`select count(*) from tickets where "shopId"='${s.shop.id}' and ("createdAt" at time zone '${tz}')::date between '${localDate(tz, -3)}' and '${today}'`));
  expect(r.totals).toMatchObject({ checkedIn: createdToday, completed: 4, collected: 1, cancelled: 1, warranty: 1 });
  expect(r.cancelledByReason).toEqual([{ reason: 'DUPLICATE', count: 1 }]);
  expect(r.turnaround.count).toBe(4);
  expect(r.turnaround.medianHours).toBeCloseTo(20, 1);
  expect(r.turnaround.p90Hours).toBeCloseTo(44, 1);
  expect(r.waitingForPickup.count).toBe(1);
  expect(r.byDeviceType).toEqual([expect.objectContaining({ deviceType: 'PHONE', completed: 4 })]);
  expect(r.byBrand[0]).toMatchObject({ brand: 'Apple', completed: 4 });
  const ready = (r.openNow as Json[]).find((x) => x.name === 'Ready for pickup');
  expect(ready!.count).toBe(3);
  expect(ready!.oldest.numberLabel).toMatch(/^T-\d+/);
  // Technician filter: completed by the tech; another member → nothing completed.
  expect((await reportOk(o, 'tickets', { from: localDate(tz, -3), to: today, technicianUserId: s.tech.userId })).totals.completed).toBe(4);
  expect((await reportOk(o, 'tickets', { from: localDate(tz, -3), to: today, technicianUserId: s.fd.userId })).totals.completed).toBe(0);
});

test('TKT-02 technician performance: completed, median, revenue from the line technician, warranty returns and rate, open and Unassigned', async () => {
  const o = s.owner.ctx;
  // Sell one of the tech's ready tickets with a repair line (revenue goes to the line technician = assignee at checkout).
  const t = await checkIn(o);
  await ok(o, 'POST', `/api/tickets/${t.id}/assign`, { userId: s.tech.userId });
  const items = await ok(o, 'GET', `/api/tickets/${t.id}/items`);
  await ok(o, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: items.itemsVersion, item: { kind: 'CUSTOM', description: 'Battery swap', unitPrice: { amountMinor: 6000, currency: 'GBP' }, taxClass: 'SERVICES' }, quantity: 1 });
  await setStatus(o, t.id, s.statuses['Ready for pickup'].id);
  const sale = await sellOk(o, s.sessionId, { ticketIds: [t.id] });
  // An unassigned ticket finished → the Unassigned row.
  const un = await checkIn(o);
  await setStatus(o, un.id, s.statuses['Ready for pickup'].id);

  const r = await reportOk(o, 'technicians', { from: localDate(tz, -3), to: today });
  const tech = (r.rows as Json[]).find((x) => x.person?.userId === s.tech.userId)!;
  const net = Number(sql(`select sum("netMinor") from invoice_lines where "invoiceId"='${sale.invoice.id}' and "technicianUserId"='${s.tech.userId}'`));
  expect(net).toBe(5000);
  expect(tech).toMatchObject({ completed: 5, repairRevenueMinor: net, warrantyReturns: 1, warrantyRateBp: 2000 });
  expect(tech.openNow).toBe(Number(sql(`select count(*) from tickets where "shopId"='${s.shop.id}' and "assigneeUserId"='${s.tech.userId}' and "closedAt" is null`)));
  const unRow = (r.rows as Json[]).find((x) => x.unassigned);
  expect(unRow).toMatchObject({ person: null, completed: 1 });
  expect(r.totals.completed).toBe((r.rows as Json[]).reduce((a, x) => a + x.completed, 0));
  expect(r.totals.repairRevenueMinor).toBe((r.rows as Json[]).reduce((a, x) => a + x.repairRevenueMinor, 0));
});

test('INV-01 inventory value: value at cost and price, unknown cost counted, negative on-hand block adds 0, archived included and marked, as-of date from the ledger, slow movers', async () => {
  test.setTimeout(90_000);
  const o = s.owner.ctx;
  const a = await product(o, 'GBP', { name: uniq('Val A'), kind: 'ACCESSORY', price: money(2000, 'GBP'), cost: money(800, 'GBP'), openingStock: 5 });
  const b = await product(o, 'GBP', { name: uniq('Val B'), kind: 'PART', price: money(3000, 'GBP'), openingStock: 4 }); // cost unknown
  const neg = await product(o, 'GBP', { name: uniq('Val Neg'), kind: 'PART', price: money(1000, 'GBP'), cost: money(300, 'GBP'), openingStock: 0 });
  const arch = await product(o, 'GBP', { name: uniq('Val Arch'), kind: 'ACCESSORY', price: money(500, 'GBP'), cost: money(100, 'GBP'), openingStock: 2 });
  await ok(o, 'POST', `/api/products/${arch.id}/archive`, { version: (await getProduct(o, arch.id)).version });
  // A part used on a ticket with no stock → on hand −1 ("owed to tickets").
  const t = await checkIn(o);
  const ap = await addPart(o, t.id, neg.id);
  expect(ap.status, JSON.stringify(ap.body)).toBeLessThan(300);
  expect((await getProduct(o, neg.id)).stock.onHand).toBe(-1);

  const r = await reportOk(o, 'inventory-value');
  const row = (id: string) => (r.rows as Json[]).find((x) => x.productId === id);
  expect(row(a.id)).toMatchObject({ onHand: 5, avgCostMinor: 800, valueAtCostMinor: 4000, valueAtPriceMinor: 10000 });
  expect(row(b.id)).toMatchObject({ onHand: 4, avgCostMinor: null, valueAtPriceMinor: 12000 });
  expect(row(arch.id)).toMatchObject({ archived: true, onHand: 2 });
  expect(row(neg.id), 'negative on-hand is not in the value rows').toBeUndefined();
  expect((r.negative as Json[]).map((x) => x.productId)).toContain(neg.id);
  expect(r.costUnknown.products).toBeGreaterThanOrEqual(1);
  const sumCost = (r.rows as Json[]).reduce((x, y) => x + (y.valueAtCostMinor ?? 0), 0);
  const sumPrice = (r.rows as Json[]).reduce((x, y) => x + y.valueAtPriceMinor, 0);
  expect(r.totals).toMatchObject({ valueAtCostMinor: sumCost, valueAtPriceMinor: sumPrice });
  expect(r.byCategory.reduce((x: number, y: Json) => x + y.valueAtPriceMinor, 0)).toBe(sumPrice);
  // Exclude archived.
  const noArch = await reportOk(o, 'inventory-value', { includeArchived: 'false' });
  expect((noArch.rows as Json[]).find((x) => x.productId === arch.id)).toBeUndefined();
  // As of yesterday: the products created today have no movement by then → left out; price is "today's".
  const asOf = await reportOk(o, 'inventory-value', { asOf: localDate(tz, -1) });
  expect((asOf.rows as Json[]).find((x) => x.productId === a.id)).toBeUndefined();
  expect(asOf.priceIsToday).toBe(true);
  expect(asOf.meta.asOf).toBe(localDate(tz, -1));
  // As of today = the ledger's last onHandAfter / avg cost.
  const asToday = await reportOk(o, 'inventory-value', { asOf: today });
  expect((asToday.rows as Json[]).find((x) => x.productId === a.id)).toMatchObject({ onHand: 5, valueAtCostMinor: 4000 });
  // Slow movers: never sold → included in "not sold in 90 days".
  const slow = await reportOk(o, 'inventory-value', { notSoldDays: 90 });
  expect((slow.rows as Json[]).map((x) => x.productId)).toContain(a.id);
});

test('LOW-01 low stock: at or below reorder point, on order from open POs, suggested order, grouped by supplier (no supplier last)', async () => {
  const o = s.owner.ctx;
  const acme = await supplier(o, uniq('Acme'));
  const x = await product(o, 'GBP', { name: uniq('Low X'), price: money(1000, 'GBP'), cost: money(400, 'GBP'), openingStock: 1, reorderPoint: 5, reorderQty: 6, preferredSupplierId: acme.id });
  const y = await product(o, 'GBP', { name: uniq('Low Y'), price: money(1000, 'GBP'), cost: money(400, 'GBP'), openingStock: 2, reorderPoint: 4, preferredSupplierId: acme.id });
  const z = await product(o, 'GBP', { name: uniq('Low Z'), price: money(1000, 'GBP'), openingStock: 0, reorderPoint: 1 });
  const fine = await product(o, 'GBP', { name: uniq('Low fine'), price: money(1000, 'GBP'), openingStock: 9, reorderPoint: 2, preferredSupplierId: acme.id });
  // 1 Y on order.
  const po = await createPo(o, acme.id, [{ productId: y.id, qtyOrdered: 1, unitCost: money(400, 'GBP') }]);
  await orderPo(o, po.id);
  const r = await reportOk(o, 'low-stock');
  const groups = r.groups as Json[];
  expect(groups[groups.length - 1]!.supplierId, 'no supplier last').toBeNull();
  const acmeG = groups.find((g) => g.supplierId === acme.id)!;
  const rx = (acmeG.rows as Json[]).find((q) => q.productId === x.id);
  const ry = (acmeG.rows as Json[]).find((q) => q.productId === y.id);
  expect(rx).toMatchObject({ onHand: 1, reorderPoint: 5, onOrder: 0, suggestedOrder: 6, lastCostMinor: 400, orderValueMinor: 2400 });
  // No reorderQty: the Sprint 4 rule (`suggestReorderQty`, BF4) restocks to above the reorder point:
  // reorder point − (on hand + on order) + 1 = 4 − 3 + 1 = 2.
  expect(ry).toMatchObject({ onHand: 2, onOrder: 1, suggestedOrder: 2 });
  expect((acmeG.rows as Json[]).find((q) => q.productId === fine.id)).toBeUndefined();
  expect((groups[groups.length - 1]!.rows as Json[]).map((q) => q.productId)).toContain(z.id);
  // Dashboard Low stock tile = report count.
  const dash = await ok(o, 'GET', '/api/dashboard');
  expect(dash.business.lowStock).toBe(r.totals.products);
  // Supplier filter.
  const only = await reportOk(o, 'low-stock', { supplierId: acme.id });
  expect((only.groups as Json[]).map((g) => g.supplierId)).toEqual([acme.id]);
});

test('REG-01 register sessions: stored over/short, threshold flag, by closer, open sessions listed and not in totals; dashboard cash variance agrees', async () => {
  const o = s.owner.ctx;
  // Close the current session £12.00 short (threshold £5.00 → beyond, note required) as front desk.
  const exp = await ok(s.manager.ctx, 'POST', `/api/register-sessions/${s.sessionId}/drawer-check`, { amountMinor: 1 });
  const expected = exp.expectedCashMinor as number;
  await ok(s.fd.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: expected - 1200 });
  const closed = await call(s.fd.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: expected - 1200, leftInDrawerMinor: 0, note: 'Twelve short' }, k());
  expect(closed.status, JSON.stringify(closed.body)).toBe(200);
  // Open a new session (listed above the table, not in totals).
  const reg = (await ok(o, 'GET', '/api/registers')).items[0];
  await ok(o, 'POST', `/api/registers/${reg.id}/sessions`, { openingFloatMinor: 0 }, k());

  const r = await reportOk(o, 'registers', { from: today, to: today });
  expect(r.thresholdMinor).toBe(500);
  expect(r.rows).toHaveLength(1);
  expect((r.rows as Json[])[0]).toMatchObject({ sessionId: s.sessionId, overShortMinor: -1200, beyondThreshold: true, closeNote: 'Twelve short', closedDate: today });
  expect(r.totals).toMatchObject({ sessions: 1, shortMinor: -1200, overMinor: 0, netMinor: -1200, beyondThreshold: 1 });
  expect(r.byCloser).toEqual([expect.objectContaining({ person: expect.objectContaining({ userId: s.fd.userId }), sessions: 1, netMinor: -1200, beyondThreshold: 1 })]);
  expect(r.openSessions).toHaveLength(1);
  expect((await reportOk(o, 'registers', { from: today, to: today, closerUserId: s.manager.userId })).rows).toHaveLength(0);
  const dash = await ok(o, 'GET', '/api/dashboard');
  expect(dash.business.cashVariance7d).toMatchObject({ netMinor: -1200, sessions: 1, beyondThreshold: 1, thresholdMinor: 500 });
});
