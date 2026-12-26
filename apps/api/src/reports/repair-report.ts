/**
 * §3.1 Tickets and turnaround (TR1) and §3.2 Technician performance (TR2). Timestamps converted with the shop's
 * CURRENT timezone (F6); the period is `[local midnight of from, local midnight after to)`.
 *
 * Tickets: checked in = created; completed = `firstReadyAt` in the period (F13, set once); collected / cancelled =
 * closed in the period with the Collected / Cancelled system status; warranty = warranty tickets checked in.
 * Turnaround = check-in → first ready (calendar hours), completed in the period, cancelled tickets left out; medians
 * and the 90th percentile by `percentile_cont` in SQL. Technician filter: who was assigned at first ready for
 * completed and turnaround; the current assignee for check-ins, closes and open tickets.
 *
 * Technicians (F13): completed / turnaround by `firstReadyAssigneeUserId`; repair revenue = net of ticket invoice
 * lines (non-void invoices in the period) by `technicianUserId` minus credit-note lines on those lines in the period;
 * parts cost by F10 (non-service lines with a known cost, restocked units leave it); warranty returns = warranty
 * tickets created in the period whose original was first ready under them; warranty cost = cost of the warranty
 * claim lines (non-void invoices) of those tickets; open now / overdue by the current assignee. Lines and tickets
 * with nobody form the Unassigned row.
 */
import {
  CANCEL_REASON_LABELS,
  type CancelReason,
  type DeviceType,
  type LocalRange,
  listBuckets,
  localRangeToUtc,
  ratioBp,
  type ReportGroupBy,
  REPORT_TOP_BRANDS,
  type TechnicianReportRow,
  type TicketsReportResponse,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { andEq, bucketOf, dateText, hoursSql, localDateOf, num, numOrNull, type ReportDb, type ReportShop, utc } from './report-db';

export { CANCEL_REASON_LABELS };

export interface TicketsFilters {
  technicianUserId?: string;
  deviceType?: DeviceType;
}

type TicketsData = Omit<TicketsReportResponse, 'meta'>;

interface CountAgg {
  isTotal: number;
  bucket: string | null;
  checkedIn: bigint;
  completed: bigint;
  collected: bigint;
  cancelled: bigint;
  warranty: bigint;
}

export async function ticketsReport(
  db: ReportDb,
  shop: ReportShop,
  range: LocalRange,
  groupBy: ReportGroupBy,
  f: TicketsFilters = {},
): Promise<TicketsData> {
  const { start, endExclusive: end } = localRangeToUtc(range, shop.timezone);
  const tz = shop.timezone;
  const dev = f.deviceType
    ? Prisma.sql` AND EXISTS (SELECT 1 FROM "devices" d WHERE d."shopId" = t."shopId" AND d."id" = t."deviceId" AND d."type"::text = ${f.deviceType})`
    : Prisma.empty;
  const cur = andEq(Prisma.sql`t."assigneeUserId"`, f.technicianUserId);
  const fin = andEq(Prisma.sql`t."firstReadyAssigneeUserId"`, f.technicianUserId);
  const b = (ts: Prisma.Sql) => bucketOf(localDateOf(ts, tz), groupBy, shop.weekStartsOn);

  // 1. Counts by bucket (+ totals): three index range scans (created, first ready, closed).
  const counts = await db.rows<CountAgg>(Prisma.sql`
    WITH ev AS (
      SELECT ${b(Prisma.sql`t."createdAt"`)} AS b, 'in' AS k, t."warrantyOfTicketId" IS NOT NULL AS w FROM "tickets" t
       WHERE t."shopId" = ${shop.id} AND t."createdAt" >= ${utc(start)} AND t."createdAt" < ${utc(end)} AND t."importBatchId" IS NULL${cur}${dev}
      UNION ALL
      SELECT ${b(Prisma.sql`t."firstReadyAt"`)}, 'done', false FROM "tickets" t
       WHERE t."shopId" = ${shop.id} AND t."firstReadyAt" >= ${utc(start)} AND t."firstReadyAt" < ${utc(end)}${fin}${dev}
      UNION ALL
      SELECT ${b(Prisma.sql`t."closedAt"`)}, CASE WHEN s."systemRole"::text = 'CANCELLED' THEN 'cancel' ELSE 'collect' END, false
        FROM "tickets" t JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
       WHERE t."shopId" = ${shop.id} AND t."statusCategory" = 'CLOSED' AND t."closedAt" >= ${utc(start)} AND t."closedAt" < ${utc(end)}${cur}${dev}
    )
    SELECT GROUPING(ev.b)::int AS "isTotal", ${dateText(Prisma.sql`ev.b`)} AS "bucket",
           count(*) FILTER (WHERE ev.k = 'in')::bigint AS "checkedIn", count(*) FILTER (WHERE ev.k = 'done')::bigint AS "completed",
           count(*) FILTER (WHERE ev.k = 'collect')::bigint AS "collected", count(*) FILTER (WHERE ev.k = 'cancel')::bigint AS "cancelled",
           count(*) FILTER (WHERE ev.k = 'in' AND ev.w)::bigint AS "warranty"
      FROM ev GROUP BY GROUPING SETS ((ev.b), ())`);

  // 2. Durations: turnaround (+ by device type and brand), waiting for pickup, time to pay, cancel reasons.
  const durations = await db.rows<{
    part: string;
    label: string | null;
    count: bigint;
    median: number | null;
    p90: number | null;
  }>(Prisma.sql`
    WITH done AS (
      SELECT ${hoursSql(Prisma.sql`t."createdAt"`, Prisma.sql`t."firstReadyAt"`)} AS h, d."type"::text AS dtype, coalesce(nullif(trim(d."brand"), ''), 'Other') AS brand
        FROM "tickets" t
        JOIN "devices" d ON d."shopId" = t."shopId" AND d."id" = t."deviceId"
        LEFT JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
       WHERE t."shopId" = ${shop.id} AND t."firstReadyAt" >= ${utc(start)} AND t."firstReadyAt" < ${utc(end)}${fin}${dev}
         AND s."systemRole" IS DISTINCT FROM 'CANCELLED' AND t."importBatchId" IS NULL
    ), ranked AS (
      SELECT brand, rank() OVER (ORDER BY count(*) DESC, brand) AS rk FROM done GROUP BY brand
    )
    SELECT 'all' AS part, NULL::text AS label, count(*)::bigint AS count,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY h) AS median, percentile_cont(0.9) WITHIN GROUP (ORDER BY h) AS p90 FROM done
    UNION ALL
    SELECT 'type', dtype, count(*), percentile_cont(0.5) WITHIN GROUP (ORDER BY h), NULL FROM done GROUP BY dtype
    UNION ALL
    SELECT 'brand', CASE WHEN r.rk <= ${REPORT_TOP_BRANDS} THEN done.brand ELSE 'Other' END, count(*), percentile_cont(0.5) WITHIN GROUP (ORDER BY h), NULL
      FROM done JOIN ranked r ON r.brand = done.brand GROUP BY 2
    UNION ALL
    SELECT 'pickup', NULL, count(*), percentile_cont(0.5) WITHIN GROUP (ORDER BY ${hoursSql(Prisma.sql`t."firstReadyAt"`, Prisma.sql`t."closedAt"`)}), NULL
      FROM "tickets" t JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
     WHERE t."shopId" = ${shop.id} AND t."statusCategory" = 'CLOSED' AND t."closedAt" >= ${utc(start)} AND t."closedAt" < ${utc(end)}
       AND s."systemRole"::text = 'COLLECTED' AND t."firstReadyAt" IS NOT NULL${cur}${dev}
    UNION ALL
    SELECT 'pay', NULL, count(*), percentile_cont(0.5) WITHIN GROUP (ORDER BY GREATEST(0, ${hoursSql(Prisma.sql`t."firstReadyAt"`, Prisma.sql`i."issuedAt"`)})), NULL
      FROM "invoices" i JOIN "tickets" t ON t."shopId" = i."shopId" AND t."invoiceId" = i."id"
     WHERE i."shopId" = ${shop.id} AND i."issuedAt" >= ${utc(start)} AND i."issuedAt" < ${utc(end)} AND i."voidedAt" IS NULL
       AND t."firstReadyAt" IS NOT NULL${cur}${dev}
    UNION ALL
    SELECT 'cancel', t."cancelReason"::text, count(*), NULL, NULL
      FROM "tickets" t JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
     WHERE t."shopId" = ${shop.id} AND t."statusCategory" = 'CLOSED' AND t."closedAt" >= ${utc(start)} AND t."closedAt" < ${utc(end)}
       AND s."systemRole"::text = 'CANCELLED'${cur}${dev}
     GROUP BY t."cancelReason"`);

  // 3. Open now (snapshot): count per status and the ticket longest in it.
  const open = await db.rows<{ statusId: string; name: string; category: string; position: number; count: bigint; oldestId: string | null; oldestNumber: number | null; since: Date | null }>(
    Prisma.sql`
    SELECT s."id" AS "statusId", s."name", s."category", s."position", count(*)::bigint AS "count",
           (array_agg(t."id" ORDER BY t."statusChangedAt", t."id"))[1] AS "oldestId",
           (array_agg(t."number" ORDER BY t."statusChangedAt", t."id"))[1] AS "oldestNumber",
           min(t."statusChangedAt") AS "since"
      FROM "tickets" t JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
     WHERE t."shopId" = ${shop.id} AND t."statusCategory" IN ('OPEN', 'WAITING', 'READY')${cur}${dev}
     GROUP BY s."id", s."name", s."category", s."position"
     ORDER BY s."position", s."id"`,
  );

  // 4. Time in status (cut item 3): status changes in the period, time since the ticket entered the status it left
  //    (its previous status change, else check-in).
  const tis = await db.rows<{ statusId: string; name: string | null; transitions: bigint; median: number | null }>(Prisma.sql`
    SELECT x.sid AS "statusId", (SELECT s."name" FROM "ticket_statuses" s WHERE s."shopId" = ${shop.id} AND s."id" = x.sid) AS "name",
           count(*)::bigint AS "transitions", percentile_cont(0.5) WITHIN GROUP (ORDER BY x.h) AS "median"
      FROM (
        SELECT e."data"->>'fromStatusId' AS sid, ${hoursSql(Prisma.sql`coalesce(prev.at, t."createdAt")`, Prisma.sql`e."createdAt"`)} AS h
          FROM "ticket_events" e
          JOIN "tickets" t ON t."shopId" = e."shopId" AND t."id" = e."ticketId"
          LEFT JOIN LATERAL (
            SELECT max(p."createdAt") AS at FROM "ticket_events" p
             WHERE p."shopId" = e."shopId" AND p."ticketId" = e."ticketId" AND p."type" = 'status_changed' AND p."createdAt" < e."createdAt") prev ON true
         WHERE e."shopId" = ${shop.id} AND e."createdAt" >= ${utc(start)} AND e."createdAt" < ${utc(end)} AND e."type" = 'status_changed'
           AND e."data"->>'fromStatusId' IS NOT NULL${cur}${dev}
      ) x
     GROUP BY x.sid
     ORDER BY 4 DESC NULLS LAST, 1`);

  const fig = (r?: CountAgg) => ({
    checkedIn: num(r?.checkedIn),
    completed: num(r?.completed),
    collected: num(r?.collected),
    cancelled: num(r?.cancelled),
    warranty: num(r?.warranty),
  });
  const byBucket = new Map(counts.filter((r) => !r.isTotal).map((r) => [r.bucket, r]));
  const all = durations.find((d) => d.part === 'all');
  const pickup = durations.find((d) => d.part === 'pickup');
  const pay = durations.find((d) => d.part === 'pay');
  const brands = durations
    .filter((d) => d.part === 'brand')
    .map((d) => ({ brand: d.label ?? 'Other', completed: num(d.count), medianHours: numOrNull(d.median) }))
    .sort((a, b) => Number(a.brand === 'Other') - Number(b.brand === 'Other') || b.completed - a.completed || a.brand.localeCompare(b.brand));
  return {
    totals: fig(counts.find((r) => r.isTotal)),
    rows: listBuckets(range, groupBy, shop.weekStartsOn).map((bk) => ({ bucket: bk.key, bucketFrom: bk.from, bucketTo: bk.to, ...fig(byBucket.get(bk.key)) })),
    cancelledByReason: durations
      .filter((d) => d.part === 'cancel')
      .map((d) => ({ reason: (d.label as CancelReason | null) ?? null, count: num(d.count) }))
      .sort((a, b) => b.count - a.count),
    turnaround: { count: num(all?.count), medianHours: numOrNull(all?.median), p90Hours: numOrNull(all?.p90) },
    waitingForPickup: { count: num(pickup?.count), medianHours: numOrNull(pickup?.median) },
    timeToPay: { count: num(pay?.count), medianHours: numOrNull(pay?.median) },
    byDeviceType: durations
      .filter((d) => d.part === 'type')
      .map((d) => ({ deviceType: d.label as DeviceType, completed: num(d.count), medianHours: numOrNull(d.median) }))
      .sort((a, b) => b.completed - a.completed || a.deviceType.localeCompare(b.deviceType)),
    byBrand: brands,
    openNow: open.map((o) => ({
      statusId: o.statusId,
      name: o.name,
      category: o.category,
      count: num(o.count),
      oldest: o.oldestId && o.since ? { ticketId: o.oldestId, numberLabel: `${shop.ticketPrefix}${o.oldestNumber}`, since: o.since.toISOString() } : null,
    })),
    timeInStatus: tis.map((r) => ({ statusId: r.statusId, name: r.name ?? 'Removed status', transitions: num(r.transitions), medianHours: numOrNull(r.median) })),
  };
}

/**
 * Completed tickets and median turnaround over instants (dashboard "Completed this week", "Median turnaround 30 d").
 * One statement.
 */
export async function turnaroundFigures(db: ReportDb, shop: ReportShop, range: LocalRange): Promise<{ completed: number; medianHours: number | null; p90Hours: number | null }> {
  const { start, endExclusive: end } = localRangeToUtc(range, shop.timezone);
  const [r] = await db.rows<{ completed: bigint; median: number | null; p90: number | null }>(Prisma.sql`
    SELECT count(*)::bigint AS "completed",
           percentile_cont(0.5) WITHIN GROUP (ORDER BY ${hoursSql(Prisma.sql`t."createdAt"`, Prisma.sql`t."firstReadyAt"`)}) FILTER (WHERE s."systemRole" IS DISTINCT FROM 'CANCELLED' AND t."importBatchId" IS NULL) AS "median",
           percentile_cont(0.9) WITHIN GROUP (ORDER BY ${hoursSql(Prisma.sql`t."createdAt"`, Prisma.sql`t."firstReadyAt"`)}) FILTER (WHERE s."systemRole" IS DISTINCT FROM 'CANCELLED' AND t."importBatchId" IS NULL) AS "p90"
      FROM "tickets" t LEFT JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
     WHERE t."shopId" = ${shop.id} AND t."firstReadyAt" >= ${utc(start)} AND t."firstReadyAt" < ${utc(end)}`);
  return { completed: num(r?.completed), medianHours: numOrNull(r?.median), p90Hours: numOrNull(r?.p90) };
}

// ---------- Technicians ----------

interface TechAgg {
  isTotal: number;
  uid: string | null;
  name: string | null;
  status: string | null;
  completed: bigint | null;
  median: number | null;
  revenue: bigint | null;
  cost: bigint | null;
  returns: bigint | null;
  wcost: bigint | null;
  open: bigint | null;
  overdue: bigint | null;
}

type TechFigures = Omit<TechnicianReportRow, 'person' | 'unassigned'>;

export async function techniciansReport(
  db: ReportDb,
  shop: ReportShop,
  range: LocalRange,
  opts: { viewCost: boolean; technicianUserId?: string },
  now = new Date(),
): Promise<{ totals: TechFigures; rows: TechnicianReportRow[] }> {
  const { start, endExclusive: end } = localRangeToUtc(range, shop.timezone);
  const u = (col: Prisma.Sql) => andEq(col, opts.technicianUserId);
  const rows = await db.rows<TechAgg>(Prisma.sql`
    WITH x AS (
      SELECT t."firstReadyAssigneeUserId" AS uid, 1 AS done,
             CASE WHEN s."systemRole" IS DISTINCT FROM 'CANCELLED' AND t."importBatchId" IS NULL THEN ${hoursSql(Prisma.sql`t."createdAt"`, Prisma.sql`t."firstReadyAt"`)} END AS h,
             0::bigint AS rev, 0::bigint AS cost, 0 AS ret, 0::bigint AS wcost, 0 AS open, 0 AS overdue
        FROM "tickets" t LEFT JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
       WHERE t."shopId" = ${shop.id} AND t."firstReadyAt" >= ${utc(start)} AND t."firstReadyAt" < ${utc(end)}${u(Prisma.sql`t."firstReadyAssigneeUserId"`)}
      UNION ALL
      SELECT l."technicianUserId", 0, NULL, l."netMinor"::bigint,
             CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NULL THEN 0 ELSE l."unitCostMinor"::bigint * l."quantity" END, 0, 0, 0, 0
        FROM "invoices" i JOIN "invoice_lines" l ON l."shopId" = i."shopId" AND l."invoiceId" = i."id"
       WHERE i."shopId" = ${shop.id} AND i."businessDate" BETWEEN ${range.from}::date AND ${range.to}::date AND i."voidedAt" IS NULL
         AND l."ticketId" IS NOT NULL${u(Prisma.sql`l."technicianUserId"`)}
      UNION ALL
      SELECT l."technicianUserId", 0, NULL, -rl."netMinor"::bigint,
             CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NULL THEN 0 ELSE -(l."unitCostMinor"::bigint * rl."restockedQuantity") END, 0, 0, 0, 0
        FROM "refunds" r
        JOIN "refund_lines" rl ON rl."shopId" = r."shopId" AND rl."refundId" = r."id"
        JOIN "invoice_lines" l ON l."shopId" = rl."shopId" AND l."id" = rl."invoiceLineId"
       WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND r."businessDate" BETWEEN ${range.from}::date AND ${range.to}::date
         AND l."ticketId" IS NOT NULL${u(Prisma.sql`l."technicianUserId"`)}
      UNION ALL
      SELECT o."firstReadyAssigneeUserId", 0, NULL, 0, 0, 1,
             (SELECT coalesce(sum(CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NOT NULL THEN l."unitCostMinor"::bigint * l."quantity" ELSE 0 END), 0)
                FROM "invoice_lines" l JOIN "invoices" i ON i."shopId" = l."shopId" AND i."id" = l."invoiceId"
               WHERE l."shopId" = w."shopId" AND l."ticketId" = w."id" AND l."warrantyClaim" AND i."voidedAt" IS NULL)::bigint, 0, 0
        FROM "tickets" w JOIN "tickets" o ON o."shopId" = w."shopId" AND o."id" = w."warrantyOfTicketId"
       WHERE w."shopId" = ${shop.id} AND w."createdAt" >= ${utc(start)} AND w."createdAt" < ${utc(end)} AND w."warrantyOfTicketId" IS NOT NULL
         AND o."firstReadyAt" IS NOT NULL${u(Prisma.sql`o."firstReadyAssigneeUserId"`)}
      UNION ALL
      SELECT t."assigneeUserId", 0, NULL, 0, 0, 0, 0, 1, CASE WHEN t."statusCategory" IN ('OPEN', 'WAITING') AND t."dueAt" < ${utc(now)} THEN 1 ELSE 0 END
        FROM "tickets" t
       WHERE t."shopId" = ${shop.id} AND t."statusCategory" IN ('OPEN', 'WAITING', 'READY')${u(Prisma.sql`t."assigneeUserId"`)}
    )
    SELECT GROUPING(x.uid)::int AS "isTotal", x.uid AS "uid",
           (SELECT us."name" FROM "users" us WHERE us."id" = x.uid) AS "name",
           (SELECT m."status"::text FROM "memberships" m WHERE m."shopId" = ${shop.id} AND m."userId" = x.uid) AS "status",
           sum(x.done)::bigint AS "completed", percentile_cont(0.5) WITHIN GROUP (ORDER BY x.h) AS "median",
           sum(x.rev)::bigint AS "revenue", sum(x.cost)::bigint AS "cost", sum(x.ret)::bigint AS "returns", sum(x.wcost)::bigint AS "wcost",
           sum(x.open)::bigint AS "open", sum(x.overdue)::bigint AS "overdue"
      FROM x
     GROUP BY GROUPING SETS ((x.uid), ())`);
  const fig = (r?: TechAgg): TechFigures => {
    const completed = num(r?.completed);
    const revenue = num(r?.revenue);
    const cost = num(r?.cost);
    return {
      completed,
      medianTurnaroundHours: numOrNull(r?.median),
      repairRevenueMinor: revenue,
      ...(opts.viewCost ? { partsCostMinor: cost, grossProfitMinor: revenue - cost } : {}),
      warrantyReturns: num(r?.returns),
      warrantyRateBp: ratioBp(num(r?.returns), completed),
      ...(opts.viewCost ? { warrantyCostMinor: num(r?.wcost) } : {}),
      openNow: num(r?.open),
      overdue: num(r?.overdue),
    };
  };
  const list: TechnicianReportRow[] = rows
    .filter((r) => !r.isTotal)
    .map((r) => ({
      ...fig(r),
      person: r.uid ? { userId: r.uid, name: r.name ?? 'Former member', active: r.status === 'ACTIVE' } : null,
      unassigned: r.uid === null,
    }));
  // Completed descending, Unassigned last (§4.9).
  list.sort((a, b) => Number(a.unassigned) - Number(b.unassigned) || b.completed - a.completed || (a.person?.name ?? '').localeCompare(b.person?.name ?? ''));
  return { totals: fig(rows.find((r) => r.isTotal)), rows: list };
}
