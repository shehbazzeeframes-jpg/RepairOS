/**
 * Sprint 6 dashboard `business` block (story §P1.1, screen spec §13.1, contract ask 12): one SQL statement.
 *
 * Each tile follows the same definition as the report it links to (story §2 counting rules):
 * - Sales today / This week: invoices on their `businessDate`, voided invoices left out whenever they were voided (F7),
 *   minus invoice refunds (credit notes) on THEIR `businessDate` (F8); deposits are not sales. Amounts are totals incl.
 *   tax, i.e. the Sales summary's "Total after refunds" column (the Sprint 5 tile's figure, kept so the number does
 *   not change when the tile moves rows).
 * - Completed this week: tickets whose `firstReadyAt` falls in this week (TR1.1 "Completed").
 * - Median turnaround: check-in → first ready, cancelled tickets left out, first ready in the last 30 days (TR1.2).
 * - Money owed: non-void invoices with a balance due (SR7, snapshot) — the same rule as the Sprint 5 Balance due tile.
 * - Low stock: the Sprint 4 low rule (tracked, active, negative or at/below the reorder point) on the primary location,
 *   so this tile and the existing Low stock tile never disagree (G7).
 * - Cash variance: sessions CLOSED with a shop-local `closedAt` date in the last 7 days (CR1.1, preset `last_7_days`),
 *   over/short from the stored column (E13), "beyond" = |over/short| > the shop's note threshold.
 *
 * Consolidation note (for the reports module, apps/api/src/reports): these are deliberately small queries written here
 * so the dashboard does not depend on the report services while both are built in parallel. Once the reports land,
 * the tile ↔ report agreement test in test/dashboard-s6.test.ts should call the report endpoints too, and the shared
 * SQL fragments can move to one helper.
 */
import {
  addCalendarDays,
  type DashboardBusiness,
  localRangeToUtc,
  reportToday,
  resolveReportRange,
  startOfWeek,
  weekOverWeek,
  weekStartsOn,
} from '@repairos/contracts';
import { Prisma, type ScopedTx } from '@repairos/db';
import type { ShopInfo } from '../repair/read';

interface BusinessRow {
  todayCount: number;
  todayInvoicesMinor: bigint | number;
  todayRefundsMinor: bigint | number;
  weekInvoicesMinor: bigint | number;
  weekRefundsMinor: bigint | number;
  lastWeekInvoicesMinor: bigint | number;
  lastWeekRefundsMinor: bigint | number;
  completedThisWeek: number;
  medianHours: number | null;
  owedCount: number;
  owedMinor: bigint | number;
  lowStock: number;
  cashNetMinor: bigint | number;
  cashSessions: number;
  cashBeyond: number;
  thresholdMinor: number | null;
}

/**
 * A UTC instant as a `timestamp` (without time zone) parameter. The columns are `timestamp(3)` holding UTC; a JS Date
 * binds as `timestamptz`, which makes Postgres convert the column instead and skip its index (measured: a sequential
 * scan of every ticket of the shop for the turnaround tile, packages/db/PERF-S6.md).
 */
export const utcTs = (d: Date) => Prisma.sql`${d.toISOString()}::timestamp`;

/** The periods the tiles use (exported for the tests). */
export function businessPeriods(shop: Pick<ShopInfo, 'country' | 'timezone'>, now: Date) {
  const ws = weekStartsOn(shop.country);
  const today = reportToday(now, shop.timezone);
  const weekFrom = startOfWeek(today, ws);
  const daysCompared = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${weekFrom}T00:00:00Z`)) / 86_400_000) + 1;
  const lastWeekFrom = addCalendarDays(weekFrom, -7);
  const lastWeekTo = addCalendarDays(lastWeekFrom, daysCompared - 1);
  const week = localRangeToUtc({ from: weekFrom, to: today }, shop.timezone);
  const last30 = localRangeToUtc(resolveReportRange('last_30_days', today, ws), shop.timezone);
  const last7 = localRangeToUtc(resolveReportRange('last_7_days', today, ws), shop.timezone);
  return { today, weekFrom, daysCompared, lastWeekFrom, lastWeekTo, week, last30, last7 };
}

export async function dashboardBusiness(tx: ScopedTx, shop: ShopInfo, now: Date): Promise<DashboardBusiness> {
  const p = businessPeriods(shop, now);
  const shopId = shop.id;
  const ticketsFrom = p.week.start < p.last30.start ? p.week.start : p.last30.start;
  const [r] = await tx.$queryRaw<BusinessRow[]>`
    WITH inv AS (
      SELECT count(*) FILTER (WHERE i."businessDate" = ${p.today}::date)::int AS "todayCount",
             coalesce(sum(i."totalMinor") FILTER (WHERE i."businessDate" = ${p.today}::date), 0)::bigint AS "today",
             coalesce(sum(i."totalMinor") FILTER (WHERE i."businessDate" >= ${p.weekFrom}::date), 0)::bigint AS "week",
             coalesce(sum(i."totalMinor") FILTER (WHERE i."businessDate" <= ${p.lastWeekTo}::date), 0)::bigint AS "lastWeek"
        FROM "invoices" i
       WHERE i."shopId" = ${shopId} AND i."status" <> 'VOID'
         AND i."businessDate" >= ${p.lastWeekFrom}::date AND i."businessDate" <= ${p.today}::date
         AND (i."businessDate" >= ${p.weekFrom}::date OR i."businessDate" <= ${p.lastWeekTo}::date)),
    ref AS (
      SELECT coalesce(sum(f."totalMinor") FILTER (WHERE f."businessDate" = ${p.today}::date), 0)::bigint AS "today",
             coalesce(sum(f."totalMinor") FILTER (WHERE f."businessDate" >= ${p.weekFrom}::date), 0)::bigint AS "week",
             coalesce(sum(f."totalMinor") FILTER (WHERE f."businessDate" <= ${p.lastWeekTo}::date), 0)::bigint AS "lastWeek"
        FROM "refunds" f
       WHERE f."shopId" = ${shopId} AND f."kind" = 'INVOICE'
         AND f."businessDate" >= ${p.lastWeekFrom}::date AND f."businessDate" <= ${p.today}::date
         AND (f."businessDate" >= ${p.weekFrom}::date OR f."businessDate" <= ${p.lastWeekTo}::date)),
    tk AS (
      SELECT count(*) FILTER (WHERE t."firstReadyAt" >= ${utcTs(p.week.start)} AND t."firstReadyAt" < ${utcTs(p.week.endExclusive)})::int AS "completed",
             percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (t."firstReadyAt" - t."createdAt")) / 3600.0)
               FILTER (WHERE t."firstReadyAt" >= ${utcTs(p.last30.start)} AND t."firstReadyAt" < ${utcTs(p.last30.endExclusive)}
                         AND s."systemRole" IS DISTINCT FROM 'CANCELLED') AS "median"
        FROM "tickets" t
        JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
       WHERE t."shopId" = ${shopId} AND t."firstReadyAt" >= ${utcTs(ticketsFrom)} AND t."firstReadyAt" < ${utcTs(p.last30.endExclusive)}),
    owed AS (
      SELECT count(*)::int AS "count", coalesce(sum(i."balanceDueMinor"), 0)::bigint AS "total"
        FROM "invoices" i WHERE i."shopId" = ${shopId} AND i."voidedAt" IS NULL AND i."balanceDueMinor" > 0),
    low AS (
      SELECT count(*)::int AS "n"
        FROM "products" pr
        LEFT JOIN "locations" loc ON loc."shopId" = pr."shopId" AND loc."isPrimary"
        LEFT JOIN "stock_levels" l ON l."shopId" = pr."shopId" AND l."productId" = pr."id" AND l."locationId" = loc."id"
       WHERE pr."shopId" = ${shopId} AND pr."archivedAt" IS NULL AND pr."trackStock"
         AND (coalesce(l."onHand", 0) < 0 OR (pr."reorderPoint" IS NOT NULL AND coalesce(l."onHand", 0) <= pr."reorderPoint"))),
    thr AS (SELECT (SELECT ss."cashVarianceNoteThresholdMinor" FROM "shop_sales_settings" ss WHERE ss."shopId" = ${shopId}) AS "threshold"),
    cash AS (
      SELECT coalesce(sum(rs."overShortMinor"), 0)::bigint AS "net", count(*)::int AS "sessions",
             count(*) FILTER (WHERE abs(coalesce(rs."overShortMinor", 0)) > coalesce(thr."threshold", 500))::int AS "beyond"
        FROM "register_sessions" rs CROSS JOIN thr
       WHERE rs."shopId" = ${shopId} AND rs."status" = 'CLOSED'
         AND rs."closedAt" >= ${utcTs(p.last7.start)} AND rs."closedAt" < ${utcTs(p.last7.endExclusive)})
    SELECT inv."todayCount", inv."today" AS "todayInvoicesMinor", ref."today" AS "todayRefundsMinor",
           inv."week" AS "weekInvoicesMinor", ref."week" AS "weekRefundsMinor",
           inv."lastWeek" AS "lastWeekInvoicesMinor", ref."lastWeek" AS "lastWeekRefundsMinor",
           tk."completed" AS "completedThisWeek", tk."median" AS "medianHours",
           owed."count" AS "owedCount", owed."total" AS "owedMinor", low."n" AS "lowStock",
           cash."net" AS "cashNetMinor", cash."sessions" AS "cashSessions", cash."beyond" AS "cashBeyond", thr."threshold" AS "thresholdMinor"
      FROM inv, ref, tk, owed, low, thr, cash`;
  const n = (v: bigint | number | null | undefined) => Number(v ?? 0);
  const refundsToday = n(r?.todayRefundsMinor);
  const week = n(r?.weekInvoicesMinor) - n(r?.weekRefundsMinor);
  const lastWeek = n(r?.lastWeekInvoicesMinor) - n(r?.lastWeekRefundsMinor);
  const wow = weekOverWeek(week, lastWeek);
  const median = r?.medianHours === null || r?.medianHours === undefined ? null : Math.round(Number(r.medianHours) * 10) / 10;
  return {
    salesToday: { netMinor: n(r?.todayInvoicesMinor) - refundsToday, count: n(r?.todayCount), refundsMinor: refundsToday },
    thisWeek: {
      netMinor: week,
      lastWeekNetMinor: lastWeek,
      changePct: wow.changeBp === null ? null : Math.round(wow.changeBp / 100),
      daysCompared: p.daysCompared,
    },
    completedThisWeek: n(r?.completedThisWeek),
    medianTurnaround30d: median,
    moneyOwed: { count: n(r?.owedCount), totalMinor: n(r?.owedMinor) },
    lowStock: n(r?.lowStock),
    cashVariance7d: {
      netMinor: n(r?.cashNetMinor),
      sessions: n(r?.cashSessions),
      beyondThreshold: n(r?.cashBeyond),
      thresholdMinor: r?.thresholdMinor ?? 500,
    },
  };
}
