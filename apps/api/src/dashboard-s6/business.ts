/**
 * Sprint 6 dashboard `business` block (story §P1.1, screen spec §13.1, contract ask 12).
 *
 * Every tile is computed by the report function its link opens (apps/api/src/reports/index.ts), so a tile and its
 * report can never disagree (story §2 counting rules):
 * - Sales today / This week vs the same days of last week: `salesSummary` by day over last week's first day → today
 *   ("Net after refunds", excl. tax, the report's card of that name: invoices on their business date, voids left out,
 *   credit notes on THEIR date subtracted; BUG-S6-01). `refundsMinor` is the report's Refunds card (credit note totals).
 * - Completed this week / Median turnaround (30 days): `turnaroundFigures` (first ready in the range; the median
 *   leaves cancelled tickets out).
 * - Money owed: `moneyOwed` totals (non-void invoices with a balance due; the Sprint 5 Balance due rule).
 * - Low stock: `lowStock` totals (the Low stock report: tracked, active, at or under the reorder point, primary
 *   location).
 * - Cash variance, last 7 days: `registerVarianceTotals` (sessions closed in the range, beyond = |over/short| > the
 *   shop's note threshold).
 * Cost: loadReportShop 1 + sales 2 + turnaround 2 + owed 2 + low stock 1 + cash 1 = 9 statements, run in one
 * read-only `reportTx` snapshot by DashboardS6Service (statement timeout as for reports).
 */
import { addCalendarDays, type DashboardBusiness, reportToday, resolveReportRange, startOfWeek, weekOverWeek, weekStartsOn } from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { loadReportShop, lowStock, moneyOwed, type ReportDb, registerVarianceTotals, salesSummary, turnaroundFigures } from '../reports';

/**
 * A UTC instant as a `timestamp` (without time zone) parameter. The columns are `timestamp(3)` holding UTC; a JS Date
 * binds as `timestamptz`, which makes Postgres convert the column instead and skip its index (measured: a sequential
 * scan of every ticket of the shop, packages/db/PERF-S6.md). Same rule as `utc()` in reports/report-db.ts.
 */
export const utcTs = (d: Date) => Prisma.sql`${d.toISOString()}::timestamp`;

/** The local-date periods the tiles use (exported for the tests). */
export function businessPeriods(shop: { country: 'US' | 'GB' | 'PK'; timezone: string }, now: Date) {
  const ws = weekStartsOn(shop.country);
  const today = reportToday(now, shop.timezone);
  const weekFrom = startOfWeek(today, ws);
  const daysCompared = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${weekFrom}T00:00:00Z`)) / 86_400_000) + 1;
  const lastWeekFrom = addCalendarDays(weekFrom, -7);
  const lastWeekTo = addCalendarDays(lastWeekFrom, daysCompared - 1);
  return {
    today,
    weekFrom,
    daysCompared,
    lastWeekFrom,
    lastWeekTo,
    week: { from: weekFrom, to: today },
    last30: resolveReportRange('last_30_days', today, ws),
    last7: resolveReportRange('last_7_days', today, ws),
  };
}

/** `db` is `reportDb(tx)` of a `reportTx` (or any scoped transaction) of the shop. */
export async function dashboardBusiness(db: ReportDb, shopId: string, now: Date): Promise<DashboardBusiness> {
  const shop = await loadReportShop(db, shopId);
  const p = businessPeriods(shop, now);
  const sales = await salesSummary(db, shop, { from: p.lastWeekFrom, to: p.today }, 'day');
  const sum = (from: string, to: string) =>
    sales.rows.filter((r) => r.bucket >= from && r.bucket <= to).reduce((acc, r) => acc + r.netAfterRefundsMinor, 0);
  const todayRow = sales.rows.find((r) => r.bucket === p.today);
  const week = sum(p.weekFrom, p.today);
  const lastWeek = sum(p.lastWeekFrom, p.lastWeekTo);
  const wow = weekOverWeek(week, lastWeek);
  const completed = await turnaroundFigures(db, shop, p.week);
  const turnaround = await turnaroundFigures(db, shop, p.last30);
  const owed = await moneyOwed(db, shop, p.today, {}, { limit: 0 });
  const low = await lowStock(db, shop, { viewCost: false });
  const cash = await registerVarianceTotals(db, shop, p.last7);
  return {
    salesToday: { netMinor: todayRow?.netAfterRefundsMinor ?? 0, count: todayRow?.invoices ?? 0, refundsMinor: todayRow?.refundTotalMinor ?? 0 },
    thisWeek: { netMinor: week, lastWeekNetMinor: lastWeek, changePct: wow.changeBp === null ? null : Math.round(wow.changeBp / 100), daysCompared: p.daysCompared },
    completedThisWeek: completed.completed,
    medianTurnaround30d: turnaround.medianHours === null ? null : Math.round(turnaround.medianHours * 10) / 10,
    moneyOwed: { count: owed.totals.count, totalMinor: owed.totals.balanceDueMinor },
    lowStock: low.totals.products,
    cashVariance7d: { netMinor: cash.netMinor, sessions: cash.sessions, beyondThreshold: cash.beyondThreshold, thresholdMinor: cash.thresholdMinor },
  };
}
