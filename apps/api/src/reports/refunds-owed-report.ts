/**
 * §2.6 Refunds and voids (SR6) and §2.7 Money owed (SR7).
 *
 * Refunds and voids: one row per credit note (kind INVOICE) and deposit refund (kind DEPOSIT) by its own
 * `businessDate`, and per voided invoice by the voided invoice's `businessDate`. Amount is negative (money given back:
 * the credit note's total, the deposit refund's paid-out amount, the voided invoice's total). Money out = the REFUND /
 * DEPOSIT_RETURN payments of the refund, or the SALE payments the void reversed. Keyset-paged (date desc, id desc).
 *
 * Money owed: a snapshot of every non-void invoice with a balance due; days outstanding from the issue date to the
 * shop-local today. `q` matches the bill-to name or the invoice number (G22), server side so the CSV matches.
 */
import {
  type LocalRange,
  type OwedAgeBucket,
  type OwedReportRow,
  type PaymentMethod,
  REFUND_REASON_LABELS,
  type RefundsReportRow,
  type RefundsReportType,
  UNPAID_REASON_LABELS,
  VOID_REASON_LABELS,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { between, dateText, num, type ReportDb, type ReportShop } from './report-db';

export interface RefundsFilters {
  type?: RefundsReportType;
  staffUserId?: string;
  reason?: string;
}

interface RefundRowSql {
  type: RefundsReportType;
  id: string;
  businessDate: string;
  documentLabel: string;
  invoiceId: string | null;
  invoiceNumberDisplay: string | null;
  ticketId: string | null;
  customerName: string | null;
  reason: string;
  note: string | null;
  amount: bigint;
  moneyOut: { method: PaymentMethod; methodLabel: string; amountMinor: number }[] | null;
  restocked: bigint | null;
  userId: string | null;
  userName: string | null;
  userStatus: string | null;
}

/** The union of the three kinds with the filters applied (shared by the page, the totals and the CSV). */
function refundsUnionSql(shop: ReportShop, range: LocalRange, f: RefundsFilters): Prisma.Sql {
  const refundTypes = f.type === 'void' ? [] : f.type ? [f.type === 'refund' ? 'INVOICE' : 'DEPOSIT'] : ['INVOICE', 'DEPOSIT'];
  const parts: Prisma.Sql[] = [];
  if (refundTypes.length) {
    parts.push(Prisma.sql`
      SELECT CASE WHEN r."kind" = 'INVOICE' THEN 'refund' ELSE 'deposit_refund' END AS type, r."id", r."businessDate" AS d,
             coalesce(r."numberDisplay", 'Deposit refund') AS doc, r."invoiceId", oi."numberDisplay" AS inv_no, r."ticketId",
             coalesce(r."billToName", CASE WHEN c."erasedAt" IS NULL THEN c."displayName" END) AS customer,
             r."reason", r."note", -(CASE WHEN r."kind" = 'INVOICE' THEN r."totalMinor" ELSE r."paidOutMinor" END)::bigint AS amount,
             r."createdByUserId" AS uid
        FROM "refunds" r
        LEFT JOIN "invoices" oi ON oi."shopId" = r."shopId" AND oi."id" = r."invoiceId"
        LEFT JOIN "customers" c ON c."shopId" = r."shopId" AND c."id" = r."customerId"
       WHERE r."shopId" = ${shop.id} AND ${between(Prisma.sql`r."businessDate"`, range)} AND r."kind" = ANY(${refundTypes}::text[])
         ${f.staffUserId ? Prisma.sql`AND r."createdByUserId" = ${f.staffUserId}` : Prisma.empty}
         ${f.reason ? Prisma.sql`AND r."reason" = ${f.reason}` : Prisma.empty}`);
  }
  if (!f.type || f.type === 'void') {
    parts.push(Prisma.sql`
      SELECT 'void', i."id", i."businessDate", i."numberDisplay" || ' VOID', i."id", NULL::text, NULL::text, i."billToName",
             i."voidReason", i."voidNote", -i."totalMinor"::bigint, i."voidedByUserId"
        FROM "invoices" i
       WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NOT NULL
         ${f.staffUserId ? Prisma.sql`AND i."voidedByUserId" = ${f.staffUserId}` : Prisma.empty}
         ${f.reason ? Prisma.sql`AND i."voidReason" = ${f.reason}` : Prisma.empty}`);
  }
  return parts.length === 2 ? Prisma.sql`${parts[0]!} UNION ALL ${parts[1]!}` : parts[0]!;
}

/** Money out of one row grouped by method; `where` keeps it on the (shopId, invoiceId) / (shopId, ticketId) index. */
const moneyOutSql = (shop: ReportShop, where: Prisma.Sql) => Prisma.sql`
  (SELECT json_agg(json_build_object('method', g.method, 'methodLabel', g.label, 'amountMinor', g.amount) ORDER BY g.method, g.label)
     FROM (SELECT p."method" AS method, p."methodLabel" AS label, abs(sum(p."amountMinor"))::bigint AS amount
             FROM "payments" p WHERE p."shopId" = ${shop.id} AND ${where}
            GROUP BY p."method", p."methodLabel") g)`;

export function encodeRefundsCursor(date: string, id: string): string {
  return Buffer.from(`${date}|${id}`, 'utf8').toString('base64url');
}
function decodeRefundsCursor(c: string | undefined): { date: string; id: string } | null {
  if (!c) return null;
  const s = Buffer.from(c, 'base64url').toString('utf8');
  const m = /^(\d{4}-\d{2}-\d{2})\|(.{1,64})$/.exec(s);
  return m ? { date: m[1]!, id: m[2]! } : null;
}

/** A page of rows (date desc, id desc); `limit` null = every row from the cursor on (CSV pages pass a size). */
export async function refundsPage(
  db: ReportDb,
  shop: ReportShop,
  range: LocalRange,
  f: RefundsFilters,
  page: { cursor?: string; limit: number },
): Promise<{ rows: RefundsReportRow[]; nextCursor: string | null }> {
  const after = decodeRefundsCursor(page.cursor);
  // The page first (keys and cheap columns, ORDER BY + LIMIT), then money out and restocked units for those rows only.
  const rows = await db.rows<RefundRowSql>(Prisma.sql`
    SELECT u.type AS "type", u."id", ${dateText(Prisma.sql`u.d`)} AS "businessDate", u.doc AS "documentLabel", u."invoiceId", u.inv_no AS "invoiceNumberDisplay",
           u."ticketId", u.customer AS "customerName", u."reason", u."note", u.amount,
           (CASE WHEN u.type = 'void' THEN
              (SELECT coalesce(sum(m."quantity"), 0) FROM "stock_movements" m
                WHERE m."shopId" = ${shop.id} AND m."invoiceId" = u."id" AND m."kind" = 'SALE_RETURN' AND m."refundId" IS NULL)
            ELSE (SELECT coalesce(sum(rl."restockedQuantity"), 0) FROM "refund_lines" rl WHERE rl."shopId" = ${shop.id} AND rl."refundId" = u."id") END)::bigint AS restocked,
           CASE u.type
             WHEN 'void' THEN ${moneyOutSql(shop, Prisma.sql`p."invoiceId" = u."id" AND p."kind" = 'SALE'`)}
             WHEN 'refund' THEN ${moneyOutSql(shop, Prisma.sql`p."invoiceId" = u."invoiceId" AND p."refundId" = u."id"`)}
             ELSE ${moneyOutSql(shop, Prisma.sql`p."ticketId" = u."ticketId" AND p."refundId" = u."id"`)} END AS "moneyOut",
           u.uid AS "userId",
           (SELECT us."name" FROM "users" us WHERE us."id" = u.uid) AS "userName",
           (SELECT m."status"::text FROM "memberships" m WHERE m."shopId" = ${shop.id} AND m."userId" = u.uid) AS "userStatus"
      FROM (SELECT * FROM (${refundsUnionSql(shop, range, f)}) AS x(type, "id", d, doc, "invoiceId", inv_no, "ticketId", customer, "reason", "note", amount, uid)
             ${after ? Prisma.sql`WHERE (x.d, x."id") < (${after.date}::date, ${after.id})` : Prisma.empty}
             ORDER BY x.d DESC, x."id" DESC
             LIMIT ${page.limit + 1}) u
     ORDER BY u.d DESC, u."id" DESC`);
  const more = rows.length > page.limit;
  const list = rows.slice(0, page.limit).map(
    (r): RefundsReportRow => ({
      type: r.type,
      id: r.id,
      businessDate: r.businessDate,
      documentLabel: r.documentLabel,
      invoiceId: r.invoiceId,
      invoiceNumberDisplay: r.invoiceNumberDisplay,
      ticketId: r.ticketId,
      customerName: r.customerName ?? 'Walk-in',
      reason: r.reason,
      note: r.note ? r.note.slice(0, 80) : null,
      amountMinor: num(r.amount),
      moneyOut: (r.moneyOut ?? []).map((m) => ({ method: m.method, methodLabel: m.methodLabel, amountMinor: num(m.amountMinor) })),
      restockedUnits: num(r.restocked),
      user: r.userId ? { userId: r.userId, name: r.userName ?? 'Former member', active: r.userStatus === 'ACTIVE' } : null,
    }),
  );
  const last = list[list.length - 1];
  return { rows: list, nextCursor: more && last ? encodeRefundsCursor(last.businessDate, last.id) : null };
}

export async function refundsTotals(db: ReportDb, shop: ReportShop, range: LocalRange, f: RefundsFilters) {
  const rows = await db.rows<{ isType: number; isReason: number; type: RefundsReportType | null; reason: string | null; count: bigint; amount: bigint | null }>(Prisma.sql`
    SELECT GROUPING(u.type)::int AS "isType", GROUPING(u."reason")::int AS "isReason", u.type AS "type", u."reason" AS "reason",
           count(*)::bigint AS "count", sum(u.amount)::bigint AS "amount"
      FROM (${refundsUnionSql(shop, range, f)}) AS u(type, "id", d, doc, "invoiceId", inv_no, "ticketId", customer, "reason", "note", amount, uid)
     GROUP BY GROUPING SETS ((u.type), (u."reason"), ())`);
  const total = rows.find((r) => r.isType && r.isReason);
  const order: RefundsReportType[] = ['refund', 'deposit_refund', 'void'];
  return {
    count: num(total?.count),
    amountMinor: num(total?.amount),
    byType: order.map((type) => {
      const r = rows.find((x) => !x.isType && x.type === type);
      return { type, count: num(r?.count), amountMinor: num(r?.amount) };
    }),
    byReason: rows
      .filter((r) => !r.isReason && r.isType)
      .map((r) => ({ reason: r.reason ?? 'OTHER', count: num(r.count), amountMinor: num(r.amount) }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
  };
}

export const REFUNDS_TYPE_LABELS: Record<RefundsReportType, string> = { refund: 'Refund', deposit_refund: 'Deposit refund', void: 'Void' };

export function refundReasonLabel(type: RefundsReportType, reason: string): string {
  const labels = (type === 'void' ? VOID_REASON_LABELS : REFUND_REASON_LABELS) as Record<string, string>;
  return labels[reason] ?? reason;
}

// ---------- Money owed ----------

interface OwedSql {
  invoiceId: string;
  numberDisplay: string;
  issueDate: string;
  customerId: string | null;
  customerName: string | null;
  total: number;
  paid: number;
  balance: number;
  days: number;
  bucket: OwedAgeBucket;
  unpaidReason: string | null;
}

/** Age bucket in SQL, the same bands as contracts `owedAgeBucket`. */
const bucketSql = (days: Prisma.Sql) =>
  Prisma.sql`CASE WHEN ${days} <= 30 THEN '0_30' WHEN ${days} <= 60 THEN '31_60' WHEN ${days} <= 90 THEN '61_90' ELSE 'over_90' END`;

function owedBaseSql(shop: ReportShop, today: string, q: string | undefined): Prisma.Sql {
  const query = q?.trim().toLowerCase();
  return Prisma.sql`
    SELECT i."id", i."numberDisplay", i."businessDate", i."customerId", i."billToName", i."totalMinor", (i."paidMinor" - i."refundedMinor") AS paid,
           i."balanceDueMinor", GREATEST(0, ${today}::date - i."businessDate") AS days, i."unpaidReason"
      FROM "invoices" i
     WHERE i."shopId" = ${shop.id} AND i."voidedAt" IS NULL AND i."balanceDueMinor" > 0
       ${query ? Prisma.sql`AND (strpos(lower(coalesce(i."billToName", '')), ${query}) > 0 OR strpos(lower(i."numberDisplay"), ${query}) > 0)` : Prisma.empty}`;
}

export async function moneyOwed(
  db: ReportDb,
  shop: ReportShop,
  today: string,
  f: { q?: string; age?: OwedAgeBucket },
  page: { limit: number | null; offset?: number } = { limit: null },
): Promise<{
  totals: { count: number; balanceDueMinor: number; totalMinor: number; paidMinor: number };
  buckets: { bucket: OwedAgeBucket; count: number; balanceDueMinor: number }[];
  rows: OwedReportRow[];
}> {
  const base = owedBaseSql(shop, today, f.q);
  const ageWhere = f.age ? Prisma.sql`WHERE ${bucketSql(Prisma.sql`o.days`)} = ${f.age}` : Prisma.empty;
  const rows = await db.rows<OwedSql>(Prisma.sql`
    SELECT o."id" AS "invoiceId", o."numberDisplay", ${dateText(Prisma.sql`o."businessDate"`)} AS "issueDate", o."customerId", o."billToName" AS "customerName",
           o."totalMinor" AS "total", o.paid::int AS "paid", o."balanceDueMinor" AS "balance", o.days::int AS "days", ${bucketSql(Prisma.sql`o.days`)} AS "bucket", o."unpaidReason"
      FROM (${base}) o ${ageWhere}
     ORDER BY o.days DESC, o."numberDisplay", o."id"
     ${page.limit === null ? Prisma.empty : Prisma.sql`LIMIT ${page.limit} OFFSET ${page.offset ?? 0}`}`);
  // Totals follow the age filter; the bucket cards always show all four bands (they ARE the filter, D9).
  const agg = await db.rows<{ isTotal: number; bucket: OwedAgeBucket | null; count: bigint; balance: bigint | null; total: bigint | null; paid: bigint | null }>(Prisma.sql`
    SELECT GROUPING(b.bucket)::int AS "isTotal", b.bucket AS "bucket", count(*)::bigint AS "count", sum(b."balanceDueMinor")::bigint AS "balance",
           sum(b."totalMinor")::bigint AS "total", sum(b.paid)::bigint AS "paid"
      FROM (SELECT o.*, ${bucketSql(Prisma.sql`o.days`)} AS bucket FROM (${base}) o) b
     GROUP BY GROUPING SETS ((b.bucket), ())`);
  const buckets = (['0_30', '31_60', '61_90', 'over_90'] as const).map((bucket) => {
    const r = agg.find((x) => !x.isTotal && x.bucket === bucket);
    return { bucket, count: num(r?.count), balanceDueMinor: num(r?.balance) };
  });
  const t = f.age ? agg.find((x) => !x.isTotal && x.bucket === f.age) : agg.find((x) => x.isTotal);
  return {
    totals: { count: num(t?.count), balanceDueMinor: num(t?.balance), totalMinor: num(t?.total), paidMinor: num(t?.paid) },
    buckets,
    rows: rows.map((r) => ({
      invoiceId: r.invoiceId,
      numberDisplay: r.numberDisplay,
      issueDate: r.issueDate,
      customerId: r.customerId,
      customerName: r.customerName ?? 'Walk-in',
      totalMinor: num(r.total),
      paidMinor: num(r.paid),
      balanceDueMinor: num(r.balance),
      daysOutstanding: num(r.days),
      ageBucket: r.bucket,
      unpaidReason: r.unpaidReason,
    })),
  };
}

export function unpaidReasonLabel(reason: string | null): string | null {
  if (!reason) return null;
  return (UNPAID_REASON_LABELS as Record<string, string>)[reason] ?? reason;
}
