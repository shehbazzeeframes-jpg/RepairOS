/**
 * Sprint 6 dashboard (story §P1, F36, screen spec §13): the `business` block (tiles agree with plain SQL over the
 * stored invoice / refund / ticket / session columns), "Waiting for pickup over 3 days", the Owner's Getting started
 * checklist and its dismiss/undo, who gets which block, statement budgets and tenant isolation.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DashboardSummary, GETTING_STARTED_ITEMS } from '@repairos/contracts';
import { PrismaClient, type ScopedTx } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { businessPeriods, dashboardBusiness } from '../src/dashboard-s6/business';
import { reportDb } from '../src/reports';
import { waitingForPickup } from '../src/dashboard-s6/waiting-for-pickup';
import { PrismaService } from '../src/prisma/prisma.service';
import { loadShopInfo } from '../src/repair/read';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { createPart, createService, type ShopTeam, shopTeam } from './s3a';
import { key, openSession, sell, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let prisma: PrismaService;
let A: ShopTeam;
let B: ShopTeam;
let sessionA: string;
const DAY = 86_400_000;
/** Measured statements of GET /api/dashboard for an Owner with every block (see the budget test). */
/** Sprint 7 (BF3): 32 → 29 (registers + balance due + ready badges in one statement; the checklist reads its flag itself). */
/** PERF-01: 29 → 20 (session + user in one statement, queue rows in one statement, sales today in the sales statement). */
const BUDGET = 20;

const dashboard = async (agent: ShopTeam['owner']['agent']) => DashboardSummary.parse((await agent.get('/api/dashboard').expect(200)).body);

/** Runs `fn` in a scoped transaction of `shopId` through the app's own client (so its statements are counted). */
function inShop<T>(shopId: string, userId: string, fn: (tx: ScopedTx) => Promise<T>): Promise<T> {
  return prisma.forShop({ shopId, userId }).tx(fn);
}

beforeAll(async () => {
  app = await createTestApp();
  prisma = app.get(PrismaService);
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  A = await shopTeam(app, adminDb, 'US', 'S6 Dash A');
  B = await shopTeam(app, adminDb, 'GB', 'S6 Dash B');
  const o = A.owner.agent;
  sessionA = await openSession(adminDb, o, A.owner.shopId);
  // Three paid sales, one voided, one with a balance due, one partly refunded (credit note today).
  const t1 = await ticketWithLine(o, 10_000);
  const s1 = (await sell(o, sessionA, { ticketIds: [t1.id] }, { expect: 201 })).body.invoice;
  const t2 = await ticketWithLine(o, 4_000);
  await sell(o, sessionA, { ticketIds: [t2.id] }, { expect: 201 });
  const t3 = await ticketWithLine(o, 2_500);
  const s3 = (await sell(o, sessionA, { ticketIds: [t3.id] }, { expect: 201 })).body.invoice;
  await o.post(`/api/invoices/${s3.id}/void`).set('Idempotency-Key', key()).send({ reason: 'WRONG_ITEMS' }).expect(200);
  const t4 = await ticketWithLine(o, 8_000);
  await sell(A.manager.agent, sessionA, { ticketIds: [t4.id] }, {
    pay: () => [{ method: 'CASH', amountMinor: 3_000, tenderedMinor: 3_000 }],
    extra: { leaveBalance: { reason: 'PAY_NEXT_VISIT' } },
    expect: 201,
  });
  const refundable = (await o.get(`/api/invoices/${s1.id}/refundable`).expect(200)).body;
  await o
    .post(`/api/invoices/${s1.id}/refunds`)
    .set('Idempotency-Key', key())
    .send({ sessionId: sessionA, version: refundable.version, lines: [{ invoiceLineId: refundable.lines[0].invoiceLineId, amountMinor: 1_500, restock: false }], reason: 'PRICE_ADJUSTMENT', tenders: [{ method: 'CASH', amountMinor: 1_500 }] })
    .expect(201);
  // Two READY tickets not collected (waiting for pickup), one ticket still open, one cancelled after being ready.
  await ticketWithLine(o, 1_000);
  await ticketWithLine(o, 1_200);
  await checkInNew(o);
  const c = await ticketWithLine(o, 900);
  await o.post(`/api/tickets/${c.id}/cancel`).set('Idempotency-Key', key()).send({ reason: 'CUSTOMER_DECLINED', returnedConfirmed: true }).expect(200);
  // A low-stock part (tracked, reorder point 2, none on hand) and a closed register session $10+ short.
  await createPart(o, { name: 'Dash screen', sku: 'DASH-1', price: { amountMinor: 5000, currency: 'USD' }, openingStock: 0, reorderPoint: 2 });
  await o.post(`/api/register-sessions/${sessionA}/close`).set('Idempotency-Key', key()).send({ countedCashMinor: 100, leftInDrawerMinor: 0, note: 'Short' }).expect(200);

  // Shop B: a sale and a READY ticket, so isolation checks have something to leak.
  const sessionB = await openSession(adminDb, B.owner.agent, B.owner.shopId);
  const tb = await ticketWithLine(B.owner.agent, 77_700, { currency: 'GBP' });
  await sell(B.owner.agent, sessionB, { ticketIds: [tb.id] }, { expect: 201 });
  await ticketWithLine(B.owner.agent, 3_300, { currency: 'GBP' });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

/** Plain SQL over shop `shopId` (table owner, no RLS): the stored columns the tiles must equal. */
async function plain(shopId: string, today: string, weekFrom: string) {
  const n = (v: unknown) => Number(v ?? 0);
  const [inv] = await adminDb.$queryRaw<{ c: number; t: bigint; w: bigint }[]>`
    SELECT count(*) FILTER (WHERE "businessDate" = ${today}::date)::int AS c,
           coalesce(sum("totalMinor") FILTER (WHERE "businessDate" = ${today}::date), 0)::bigint AS t,
           coalesce(sum("totalMinor") FILTER (WHERE "businessDate" >= ${weekFrom}::date AND "businessDate" <= ${today}::date), 0)::bigint AS w
      FROM invoices WHERE "shopId" = ${shopId} AND "voidedAt" IS NULL`;
  const [ref] = await adminDb.$queryRaw<{ t: bigint; w: bigint }[]>`
    SELECT coalesce(sum("totalMinor") FILTER (WHERE "businessDate" = ${today}::date), 0)::bigint AS t,
           coalesce(sum("totalMinor") FILTER (WHERE "businessDate" >= ${weekFrom}::date AND "businessDate" <= ${today}::date), 0)::bigint AS w
      FROM refunds WHERE "shopId" = ${shopId} AND kind = 'INVOICE'`;
  const [owed] = await adminDb.$queryRaw<{ c: number; t: bigint }[]>`
    SELECT count(*)::int AS c, coalesce(sum("balanceDueMinor"), 0)::bigint AS t FROM invoices WHERE "shopId" = ${shopId} AND "voidedAt" IS NULL AND "balanceDueMinor" > 0`;
  const [cash] = await adminDb.$queryRaw<{ net: bigint; n: number }[]>`
    SELECT coalesce(sum("overShortMinor"), 0)::bigint AS net, count(*)::int AS n FROM register_sessions WHERE "shopId" = ${shopId} AND status = 'CLOSED'`;
  return {
    todayCount: n(inv?.c),
    todayNet: n(inv?.t) - n(ref?.t),
    todayRefunds: n(ref?.t),
    weekNet: n(inv?.w) - n(ref?.w),
    owedCount: n(owed?.c),
    owedTotal: n(owed?.t),
    cashNet: n(cash?.net),
    cashSessions: n(cash?.n),
  };
}

describe('business block (reports.view)', () => {
  it('tiles equal plain SQL sums of the stored columns; voids excluded, credit notes subtracted', async () => {
    const d = await dashboard(A.owner.agent);
    const shop = await inShop(A.owner.shopId, A.owner.userId, (tx) => loadShopInfo(tx));
    const p = businessPeriods(shop, new Date());
    const want = await plain(A.owner.shopId, p.today, p.weekFrom);
    const b = d.business!;
    expect(b.salesToday).toEqual({ netMinor: want.todayNet, count: want.todayCount, refundsMinor: want.todayRefunds });
    // 3 non-void invoices (one voided is left out), one credit note of $15.00.
    expect(b.salesToday.count).toBe(3);
    expect(b.salesToday.refundsMinor).toBe(1_500);
    expect(b.thisWeek.netMinor).toBe(want.weekNet);
    expect(b.thisWeek).toMatchObject({ lastWeekNetMinor: 0, changePct: null, daysCompared: p.daysCompared });
    expect(b.moneyOwed).toEqual({ count: want.owedCount, totalMinor: want.owedTotal });
    expect(b.moneyOwed.count).toBe(1);
    // The Sprint 5 Balance due tile stays until the web switches (G6) and shows the same number.
    expect(d.sales?.balanceDue).toEqual(b.moneyOwed);
    // Sprint 5 salesToday and the business tile agree.
    expect(d.sales?.salesToday).toEqual(b.salesToday);
    expect(b.lowStock).toBe(1);
    const summary = (await A.owner.agent.get('/api/inventory/summary').expect(200)).body;
    expect(b.lowStock).toBe(summary.byStatus.low); // G7: one number for both tiles
    expect(b.cashVariance7d).toMatchObject({ netMinor: want.cashNet, sessions: want.cashSessions, beyondThreshold: 1, thresholdMinor: 500 });
    expect(b.cashVariance7d.netMinor).toBeLessThan(-500);
    // Tickets first ready this week: the sold ones, the two waiting, the cancelled one (all became READY today).
    expect(b.completedThisWeek).toBe(7);
    expect(b.medianTurnaround30d).not.toBeNull();
  });

  it('this week vs the same days of last week: a week later today’s sales are "last week"', async () => {
    const now = new Date(Date.now() + 7 * DAY);
    const b = await inShop(A.owner.shopId, A.owner.userId, (tx) => dashboardBusiness(reportDb(tx), A.owner.shopId, now));
    const today = await dashboard(A.owner.agent);
    expect(b.thisWeek).toMatchObject({ netMinor: 0, lastWeekNetMinor: today.business!.thisWeek.netMinor, changePct: -100 });
    expect(b.salesToday).toEqual({ netMinor: 0, count: 0, refundsMinor: 0 });
    expect(b.completedThisWeek).toBe(0);
    // Still inside the 30 days: the median stays; cash variance (7 days) is gone.
    expect(b.medianTurnaround30d).toBe(today.business!.medianTurnaround30d);
    expect(b.cashVariance7d.sessions).toBe(0);
  });

  it('median turnaround: check-in → first ready in hours, cancelled tickets left out (SQL percentile matches)', async () => {
    // Backdate check-in of every ticket of A by a different number of hours (createdAt is not part of firstReadyAt).
    const tickets = await adminDb.ticket.findMany({ where: { shopId: A.owner.shopId, firstReadyAt: { not: null } }, orderBy: { number: 'asc' } });
    for (const [i, t] of tickets.entries()) {
      await adminDb.ticket.update({ where: { id: t.id }, data: { createdAt: new Date(t.firstReadyAt!.getTime() - (i + 1) * 10 * 3_600_000) } });
    }
    const cancelled = await adminDb.ticket.findMany({ where: { shopId: A.owner.shopId, status: { systemRole: 'CANCELLED' } }, select: { id: true } });
    expect(cancelled).toHaveLength(1);
    const hours = (await adminDb.ticket.findMany({ where: { shopId: A.owner.shopId, firstReadyAt: { not: null }, id: { notIn: cancelled.map((c) => c.id) } } }))
      .map((t) => (t.firstReadyAt!.getTime() - t.createdAt.getTime()) / 3_600_000)
      .sort((x, y) => x - y);
    const mid = hours.length / 2;
    const median = hours.length % 2 ? hours[Math.floor(mid)]! : (hours[mid - 1]! + hours[mid]!) / 2;
    expect((await dashboard(A.owner.agent)).business!.medianTurnaround30d).toBe(Math.round(median * 10) / 10);
  });

  it('every tile equals the report it links to (same functions, G6)', async () => {
    const d = (await dashboard(A.owner.agent)).business!;
    const shop = await inShop(A.owner.shopId, A.owner.userId, (tx) => loadShopInfo(tx));
    const p = businessPeriods(shop, new Date());
    const get = async (path: string) => (await A.owner.agent.get(path).expect(200)).body;
    const today = await get(`/api/reports/sales?from=${p.today}&to=${p.today}&preset=today`);
    expect(d.salesToday).toEqual({ netMinor: today.totals.netAfterRefundsMinor, count: today.totals.invoices, refundsMinor: today.totals.refundTotalMinor });
    const week = await get(`/api/reports/sales?from=${p.weekFrom}&to=${p.today}&preset=custom`);
    expect(d.thisWeek.netMinor).toBe(week.totals.netAfterRefundsMinor);
    const owed = await get('/api/reports/owed');
    expect(d.moneyOwed).toEqual({ count: owed.totals.count, totalMinor: owed.totals.balanceDueMinor });
    const low = await get('/api/reports/low-stock');
    expect(d.lowStock).toBe(low.totals.products);
    const regs = await get(`/api/reports/registers?from=${p.last7.from}&to=${p.last7.to}&preset=last_7_days`);
    expect(d.cashVariance7d.sessions).toBe(regs.rows.length);
  });

  it('only for reports.view: Front desk and technicians get no business block; managers do', async () => {
    expect((await dashboard(A.frontDesk.agent)).business).toBeUndefined();
    expect((await dashboard(A.tech.agent)).business).toBeUndefined();
    expect((await dashboard(A.manager.agent)).business).toBeDefined();
  });

  it('tenant isolation: shop B sees only its own sale; A’s amounts never appear', async () => {
    const b = (await dashboard(B.owner.agent)).business!;
    expect(b.salesToday.count).toBe(1);
    const [own] = await adminDb.$queryRaw<{ t: bigint }[]>`SELECT sum("subtotalMinor")::bigint AS t FROM invoices WHERE "shopId" = ${B.owner.shopId}`;
    expect(b.salesToday.netMinor).toBe(Number(own!.t));
    expect(b.moneyOwed.count).toBe(0);
    expect(b.lowStock).toBe(0);
    expect(b.cashVariance7d.sessions).toBe(0);
    expect(b.completedThisWeek).toBe(2);
  });
});

describe('waiting for pickup over 3 days (tickets.view)', () => {
  it('READY tickets first ready more than 3 days ago, oldest first, top 5, with the total', async () => {
    const now = new Date();
    expect((await dashboard(A.tech.agent)).waitingForPickup).toEqual({ items: [], total: 0 });
    const later = new Date(now.getTime() + 3 * DAY + 3_600_000);
    const w = await inShop(A.owner.shopId, A.owner.userId, async (tx) => waitingForPickup(tx, await loadShopInfo(tx), later));
    const ready = await adminDb.ticket.findMany({ where: { shopId: A.owner.shopId, statusCategory: 'READY' }, orderBy: [{ firstReadyAt: 'asc' }, { id: 'asc' }] });
    // Sold tickets stay READY until collected: 4 sold + 2 unpaid.
    expect(ready).toHaveLength(6);
    expect(w.total).toBe(6);
    expect(w.items.map((i) => i.ticketId)).toEqual(ready.slice(0, 5).map((t) => t.id));
    expect(w.items[0]).toMatchObject({ customerName: 'Ana Lopez', deviceLabel: 'Apple iPhone 13', daysReady: 3, paymentState: 'PAID', numberLabel: expect.stringMatching(/^T-\d+$/) });
    // Isolation: B's READY ticket never shows in A's list.
    const bReady = await adminDb.ticket.findMany({ where: { shopId: B.owner.shopId, statusCategory: 'READY' }, select: { id: true } });
    expect(bReady.length).toBeGreaterThan(0);
    expect(w.items.some((i) => bReady.some((x) => x.id === i.ticketId))).toBe(false);
    // The ticket list "View all" target sorts the same way (ready_asc).
    const list = (await A.frontDesk.agent.get('/api/tickets?view=ready&sort=ready_asc').expect(200)).body;
    expect(list.items.map((i: { id: string }) => i.id)).toEqual(ready.map((t) => t.id));
  });

  it('caps at 5 items while the total counts all; tickets ready for 3 days or less are left out', async () => {
    const shopId = A.owner.shopId;
    for (let i = 0; i < 2; i += 1) await ticketWithLine(A.owner.agent, 500);
    const later = new Date(Date.now() + 4 * DAY);
    const w = await inShop(shopId, A.owner.userId, async (tx) => waitingForPickup(tx, await loadShopInfo(tx), later));
    expect(w.total).toBe(8);
    expect(w.items).toHaveLength(5);
    const at = w.items.map((i) => i.firstReadyAt);
    expect([...at].sort()).toEqual(at);
    const soon = await inShop(shopId, A.owner.userId, async (tx) => waitingForPickup(tx, await loadShopInfo(tx), new Date(Date.now() + 2 * DAY)));
    expect(soon).toEqual({ items: [], total: 0 });
  });
});

describe('getting started (Owner, F36)', () => {
  it('Owner only; every item derived from data; price list progress', async () => {
    expect((await dashboard(A.manager.agent)).gettingStarted).toBeUndefined();
    expect((await dashboard(A.frontDesk.agent)).gettingStarted).toBeUndefined();
    const g = (await dashboard(A.owner.agent)).gettingStarted!;
    expect(g.dismissed).toBe(false);
    // Sprint 7: import_tickets is listed only with the `import.openTickets` pilot flag.
    expect(g.items.map((i) => i.key)).toEqual(GETTING_STARTED_ITEMS.filter((k) => k !== 'import_tickets'));
    const done = Object.fromEntries(g.items.map((i) => [i.key, i.done]));
    expect(done).toEqual({
      watch_tour: false,
      import_customers: false,
      print_test: false,
      two_factor: false,
      shop_details: false,
      tax_rates: false,
      price_list: false,
      invite_team: true, // shopTeam added three members
      products: true,
      open_register: true,
      first_ticket: true,
      subscribe: false, // a trial is not a subscription
    });
    expect(g.items.find((i) => i.key === 'price_list')!.progress).toEqual({ value: 0, max: 5 });
  });

  it('tax rates checked (G16): a save, a rate change or "These are right"; price list at 5 services', async () => {
    const o = B.owner.agent;
    const before = (await dashboard(o)).gettingStarted!;
    expect(before.items.find((i) => i.key === 'tax_rates')!.done).toBe(false);
    // Front desk can't confirm the tax setup.
    await B.frontDesk.agent.post('/api/shop/tax-settings/reviewed').expect(403);
    const r = (await o.post('/api/shop/tax-settings/reviewed').expect(200)).body;
    expect(r).toMatchObject({ pricesIncludeTax: true, taxReviewedAt: expect.any(String) });
    expect((await auditOf(adminDb, B.owner.shopId, 'shop.tax_reviewed')).length).toBe(1);
    expect((await o.get('/api/shop').expect(200)).body.shop.taxReviewedAt).toBe(r.taxReviewedAt);
    for (let i = 0; i < 5; i += 1) await createService(o, { name: `Svc ${i}`, price: { amountMinor: 1000 + i, currency: 'GBP' } });
    const after = (await dashboard(o)).gettingStarted!;
    expect(after.items.find((i) => i.key === 'tax_rates')!.done).toBe(true);
    expect(after.items.find((i) => i.key === 'price_list')).toEqual({ key: 'price_list', done: true, progress: { value: 5, max: 5 } });
    // A tax rate change counts as checking too (shop A).
    await adminDb.shop.update({ where: { id: A.owner.shopId }, data: { taxReviewedAt: null } });
    await A.owner.agent.post('/api/shop/tax-rates').send({ name: 'Dash rate', rateMilliPct: 5000, appliesTo: 'all' }).expect(201);
    expect((await adminDb.shop.findUniqueOrThrow({ where: { id: A.owner.shopId } })).taxReviewedAt).not.toBeNull();
  });

  it('subscribe is done for a complimentary (or paid) shop; all done → no block', async () => {
    const shopId = B.owner.shopId;
    await adminDb.$executeRaw`UPDATE shop_billing SET status = 'COMPLIMENTARY', "complimentaryUntil" = NULL WHERE "shopId" = ${shopId}`;
    expect((await dashboard(B.owner.agent)).gettingStarted!.items.find((i) => i.key === 'subscribe')!.done).toBe(true);
    // Fill the rest from data: shop details + logo, a product (B has a ticket, members and a session).
    const logo = await adminDb.attachment.create({
      data: { shopId, kind: 'LOGO', storageKey: `logo-${shopId}`, contentType: 'image/png', byteSize: 10, sha256: 'x'.repeat(64), width: 1, height: 1, uploadedByUserId: B.owner.userId },
    });
    await adminDb.shopPrintSettings.upsert({ where: { shopId }, create: { shopId, logoAttachmentId: logo.id, paperSize: 'A4' }, update: { logoAttachmentId: logo.id } });
    await adminDb.shop.update({ where: { id: shopId }, data: { addressLine1: '1 High St', phone: '+442071234567' } });
    await createPart(B.owner.agent, { name: 'B part', sku: 'B-1', price: { amountMinor: 100, currency: 'GBP' } });
    // Sprint 7 items: the tour opened, the rest skipped (a skip counts as done).
    expect((await dashboard(B.owner.agent)).gettingStarted).toBeDefined();
    await B.owner.agent.post('/api/onboarding/tour-opened').expect(204);
    for (const itemKey of ['import_customers', 'print_test', 'two_factor']) await B.owner.agent.post('/api/onboarding/skips').send({ itemKey }).expect(204);
    expect((await dashboard(B.owner.agent)).gettingStarted).toBeUndefined();
  });

  it('dismiss and undo: Owner only, audited once per change, block hidden while dismissed', async () => {
    const o = A.owner.agent;
    await A.manager.agent.post('/api/dashboard/getting-started/dismiss').expect(403);
    await o.post('/api/dashboard/getting-started/dismiss').expect(204);
    await o.post('/api/dashboard/getting-started/dismiss').expect(204); // idempotent, no second audit
    expect((await dashboard(o)).gettingStarted).toBeUndefined();
    expect((await auditOf(adminDb, A.owner.shopId, 'shop.getting_started_dismissed')).length).toBe(1);
    // Shop B is untouched by A's dismissal (isolation).
    expect((await adminDb.shop.findUniqueOrThrow({ where: { id: B.owner.shopId } })).gettingStartedDismissedAt).toBeNull();
    await o.delete('/api/dashboard/getting-started/dismiss').expect(204);
    expect((await dashboard(o)).gettingStarted).toBeDefined();
    expect((await auditOf(adminDb, A.owner.shopId, 'shop.getting_started_restored')).length).toBe(1);
  });
});

describe('statement budget (§P1.5, P4.6)', () => {
  it('waiting for pickup is one statement; business is the report functions (9 statements)', async () => {
    const shop = await inShop(A.owner.shopId, A.owner.userId, (tx) => loadShopInfo(tx));
    const now = new Date();
    const blocks: [string, number, (tx: ScopedTx) => Promise<unknown>][] = [
      ['business', 9, (tx) => dashboardBusiness(reportDb(tx), A.owner.shopId, now)],
      ['waitingForPickup', 1, (tx) => waitingForPickup(tx, shop, now)],
    ];
    for (const [name, n, fn] of blocks) {
      const before = prisma.statementCount;
      await inShop(A.owner.shopId, A.owner.userId, fn);
      expect(prisma.statementCount - before, name).toBe(n);
    }
  });

  it('GET /api/dashboard stays within its measured budget (Owner, every block)', async () => {
    const before = prisma.statementCount;
    prisma.statementLog = [];
    await A.owner.agent.get('/api/dashboard').expect(200);
    const used = prisma.statementCount - before;
    if (process.env.DEBUG_STATEMENTS) console.log(`${used} statements\n${prisma.statementLog.join('\n')}`);
    prisma.statementLog = null;
    // Measured 20 (PERF-01): auth 2 (session + user, memberships); shop 1, counts 1, queue 1-2 + its rows 1, sales 1;
    // Sprint 6 business = the report functions 9, waiting for pickup 1, billing snapshot 1, getting started 1. The
    // story's 8 is not met (the report functions are shared with the reports); this guards against regressions.
    // Round trips and transactions: apps/api/test/perf-round-trips.test.ts.
    expect(used).toBeLessThanOrEqual(BUDGET);
  });
});
