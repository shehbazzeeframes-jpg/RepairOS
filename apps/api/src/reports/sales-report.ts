/**
 * §2.1 Sales summary (SR1) and the figures the dashboard tiles reuse (F36: tile and report never disagree).
 * Counting rules (§2 table): non-void invoices on their own `businessDate` (a void is out even if voided later, F7);
 * credit notes (refunds kind INVOICE) subtracted on THEIR `businessDate` (F8); deposits and deposit refunds are not
 * sales. COGS (F10): Σ unitCost × qty of invoice lines − Σ unitCost × restocked qty of credit-note lines; services
 * cost 0; lines without a cost are left out and counted (`costUnknown`). Gross profit = net of lines with a known cost
 * − COGS ("margin on lines with a known cost"). Totals come from the same statement (GROUPING SETS), not from Node.
 *
 * Filters: register (the invoice's / the credit note's own register) and salesperson (`invoices.createdByUserId`;
 * a credit note follows its original invoice's salesperson, so "net after refunds" stays that person's sales).
 */
import {
  averageSaleMinor,
  type LocalRange,
  listBuckets,
  marginBp,
  type ReportGroupBy,
  type SalesFigures,
  type SalesReportRow,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { andEq, between, bucketOf, dateText, num, type ReportDb, type ReportShop } from './report-db';

export interface SalesFilters {
  registerId?: string;
  staffUserId?: string;
}

interface InvoiceAgg {
  isTotal: number;
  bucket: string | null;
  invoices: bigint;
  gross: bigint | null;
  discounts: bigint | null;
  net: bigint | null;
  tax: bigint | null;
  total: bigint | null;
}
interface RefundAgg {
  isTotal: number;
  bucket: string | null;
  count: bigint;
  net: bigint | null;
  tax: bigint | null;
  total: bigint | null;
}
interface CostAgg {
  isTotal: number;
  bucket: string | null;
  cogs: bigint | null;
  knownNet: bigint | null;
  unknownLines: bigint | null;
  unknownNet: bigint | null;
}

const EMPTY: SalesFigures = {
  invoices: 0,
  grossSalesMinor: 0,
  discountsMinor: 0,
  netSalesMinor: 0,
  taxMinor: 0,
  totalMinor: 0,
  refundCount: 0,
  refundNetMinor: 0,
  refundTaxMinor: 0,
  refundTotalMinor: 0,
  netAfterRefundsMinor: 0,
  totalAfterRefundsMinor: 0,
};

export interface SalesData {
  totals: SalesFigures & { averageSaleMinor: number | null };
  rows: SalesReportRow[];
  costUnknown?: { lines: number; netMinor: number };
}

/**
 * Sales summary figures by bucket (`groupBy` null = totals only). 2 statements, 3 with cost.
 * Exported for the dashboard ("Sales today", "This week vs last week"): `salesSummary(reportDb(tx), shop, range, null)`.
 */
export async function salesSummary(
  db: ReportDb,
  shop: ReportShop,
  range: LocalRange,
  groupBy: ReportGroupBy | null,
  opts: { viewCost?: boolean; filters?: SalesFilters } = {},
): Promise<SalesData> {
  const f = opts.filters ?? {};
  const ib = bucketOf(Prisma.sql`i."businessDate"`, groupBy, shop.weekStartsOn);
  const rb = bucketOf(Prisma.sql`r."businessDate"`, groupBy, shop.weekStartsOn);
  const invFilter = Prisma.sql`${andEq(Prisma.sql`i."registerId"`, f.registerId)}${andEq(Prisma.sql`i."createdByUserId"`, f.staffUserId)}`;
  // A credit note: its own register; its original invoice's salesperson.
  const refFilter = Prisma.sql`${andEq(Prisma.sql`r."registerId"`, f.registerId)}${f.staffUserId ? Prisma.sql` AND oi."createdByUserId" = ${f.staffUserId}` : Prisma.empty}`;
  const refJoin = f.staffUserId ? Prisma.sql`JOIN "invoices" oi ON oi."shopId" = r."shopId" AND oi."id" = r."invoiceId"` : Prisma.empty;

  const inv = await db.rows<InvoiceAgg>(Prisma.sql`
    SELECT GROUPING(x.b)::int AS "isTotal", ${dateText(Prisma.sql`x.b`)} AS "bucket",
           count(*)::bigint AS "invoices", sum(x.gross)::bigint AS "gross", sum(x.disc)::bigint AS "discounts",
           sum(x.net)::bigint AS "net", sum(x.tax)::bigint AS "tax", sum(x.total)::bigint AS "total"
      FROM (SELECT ${ib} AS b, i."grossSubtotalMinor" AS gross, (i."lineDiscountMinor" + i."orderDiscountMinor") AS disc,
                   i."subtotalMinor" AS net, i."taxTotalMinor" AS tax, i."totalMinor" AS total
              FROM "invoices" i
             WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL${invFilter}) x
     GROUP BY GROUPING SETS ((x.b), ())`);
  const ref = await db.rows<RefundAgg>(Prisma.sql`
    SELECT GROUPING(x.b)::int AS "isTotal", ${dateText(Prisma.sql`x.b`)} AS "bucket",
           count(*)::bigint AS "count", sum(x.net)::bigint AS "net", sum(x.tax)::bigint AS "tax", sum(x.total)::bigint AS "total"
      FROM (SELECT ${rb} AS b, r."netMinor" AS net, r."taxMinor" AS tax, r."totalMinor" AS total
              FROM "refunds" r ${refJoin}
             WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND ${between(Prisma.sql`r."businessDate"`, range)}${refFilter}) x
     GROUP BY GROUPING SETS ((x.b), ())`);
  const cost = opts.viewCost
    ? await db.rows<CostAgg>(Prisma.sql`
    SELECT GROUPING(x.b)::int AS "isTotal", ${dateText(Prisma.sql`x.b`)} AS "bucket",
           sum(x.cogs)::bigint AS "cogs", sum(x.known_net)::bigint AS "knownNet",
           sum(x.unknown_lines)::bigint AS "unknownLines", sum(x.unknown_net)::bigint AS "unknownNet"
      FROM (${costLinesSql(shop, range, ib, rb, invFilter, refFilter, refJoin)}) x
     GROUP BY GROUPING SETS ((x.b), ())`)
    : [];

  const byBucket = new Map<string | null, SalesFigures>();
  const get = (k: string | null) => {
    let v = byBucket.get(k);
    if (!v) byBucket.set(k, (v = { ...EMPTY }));
    return v;
  };
  const keyOf = (r: { isTotal: number; bucket: string | null }) => (r.isTotal ? '__total' : r.bucket);
  for (const r of inv) {
    const v = get(keyOf(r));
    v.invoices = num(r.invoices);
    v.grossSalesMinor = num(r.gross);
    v.discountsMinor = num(r.discounts);
    v.netSalesMinor = num(r.net);
    v.taxMinor = num(r.tax);
    v.totalMinor = num(r.total);
  }
  for (const r of ref) {
    const v = get(keyOf(r));
    v.refundCount = num(r.count);
    v.refundNetMinor = num(r.net);
    v.refundTaxMinor = num(r.tax);
    v.refundTotalMinor = num(r.total);
  }
  let costUnknown: SalesData['costUnknown'];
  if (opts.viewCost) {
    for (const k of byBucket.keys()) {
      const v = get(k);
      v.cogsMinor = 0;
      v.grossProfitMinor = 0;
      v.marginBp = null;
    }
    for (const r of cost) {
      const v = get(keyOf(r));
      const cogs = num(r.cogs);
      const known = num(r.knownNet);
      v.cogsMinor = cogs;
      v.grossProfitMinor = known - cogs;
      v.marginBp = marginBp(known, cogs);
      if (r.isTotal) costUnknown = { lines: num(r.unknownLines), netMinor: num(r.unknownNet) };
    }
    costUnknown ??= { lines: 0, netMinor: 0 };
  }
  for (const v of byBucket.values()) {
    v.netAfterRefundsMinor = v.netSalesMinor - v.refundNetMinor;
    v.totalAfterRefundsMinor = v.totalMinor - v.refundTotalMinor;
  }
  const totals = get('__total');
  if (opts.viewCost && totals.cogsMinor === undefined) Object.assign(totals, { cogsMinor: 0, grossProfitMinor: 0, marginBp: null });
  const rows: SalesReportRow[] = groupBy
    ? listBuckets(range, groupBy, shop.weekStartsOn).map((b) => {
        const v = byBucket.get(b.key) ?? { ...EMPTY, ...(opts.viewCost ? { cogsMinor: 0, grossProfitMinor: 0, marginBp: null } : {}) };
        return { bucket: b.key, bucketFrom: b.from, bucketTo: b.to, ...v };
      })
    : [];
  return { totals: { ...totals, averageSaleMinor: averageSaleMinor(totals.totalMinor, totals.invoices) }, rows, ...(costUnknown ? { costUnknown } : {}) };
}

/**
 * Cost lines of sales (+) and credit notes (−) per bucket (F10). Shared with Sales by item and Technicians through
 * the same CASE rules: SERVICE → cost 0 (known); no cost → unknown; restocked units leave COGS.
 */
function costLinesSql(shop: ReportShop, range: LocalRange, ib: Prisma.Sql, rb: Prisma.Sql, invFilter: Prisma.Sql, refFilter: Prisma.Sql, refJoin: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    SELECT ${ib} AS b,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NULL THEN 0 ELSE l."unitCostMinor"::bigint * l."quantity" END AS cogs,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NOT NULL THEN l."netMinor" ELSE 0 END AS known_net,
           CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NULL THEN 1 ELSE 0 END AS unknown_lines,
           CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NULL THEN l."netMinor" ELSE 0 END AS unknown_net
      FROM "invoices" i
      JOIN "invoice_lines" l ON l."shopId" = i."shopId" AND l."invoiceId" = i."id"
     WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL${invFilter}
    UNION ALL
    SELECT ${rb} AS b,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NULL THEN 0 ELSE -(l."unitCostMinor"::bigint * rl."restockedQuantity") END,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NOT NULL THEN -rl."netMinor" ELSE 0 END,
           0,
           CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NULL THEN -rl."netMinor" ELSE 0 END
      FROM "refunds" r ${refJoin}
      JOIN "refund_lines" rl ON rl."shopId" = r."shopId" AND rl."refundId" = r."id"
      JOIN "invoice_lines" l ON l."shopId" = rl."shopId" AND l."id" = rl."invoiceLineId"
     WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND ${between(Prisma.sql`r."businessDate"`, range)}${refFilter}`;
}
