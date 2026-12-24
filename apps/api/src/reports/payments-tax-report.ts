/**
 * §2.2 Payments by method (SR2) and §2.3 Tax summary (SR3, F9).
 *
 * Payments: money that moved, on the PAYMENT's `businessDate`. SALE / DEPOSIT in, REFUND / DEPOSIT_RETURN out (signed
 * amounts as stored, change already netted). A SALE payment of a voided invoice is left out (the void gave it back,
 * same rule as the Z-report). Cash rounding and change given are memo columns. Deposits applied at checkout are not
 * money (memo line: Σ `depositsAppliedMinor` of the period's non-void invoices).
 *
 * Tax: per stored rate snapshot (class + name + rate), invoice lines of non-void invoices on the invoice date minus
 * credit-note lines on the credit note's date. Totals from the same statement; they reconcile with Σ invoice
 * `taxTotalMinor` − Σ credit note `taxMinor` (and net with `subtotalMinor` − `netMinor`).
 */
import {
  groupTaxRows,
  type LocalRange,
  type PaymentMethod,
  type PaymentsReportRow,
  type ReportGroupBy,
  type TaxClass,
  type TaxReportRow,
  taxGroupFor,
  taxRowKind,
  UK_TAX_SUMMARY_NOTE,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { andEq, between, bucketOf, dateText, num, type ReportDb, type ReportShop } from './report-db';

// ---------- Payments ----------

export interface PaymentsFilters {
  method?: PaymentMethod;
  otherMethodId?: string;
  registerId?: string;
  staffUserId?: string;
}

interface PaymentAgg {
  isTotal: number;
  bucket: string | null;
  method: string | null;
  otherMethodId: string | null;
  label: string | null;
  sales: bigint | null;
  deposits: bigint | null;
  refunded: bigint | null;
  depositsReturned: bigint | null;
  net: bigint | null;
  rounding: bigint | null;
  change: bigint | null;
  count: bigint;
}

type Figures = Omit<PaymentsReportRow, 'method' | 'otherMethodId' | 'methodLabel' | 'bucket'>;

const METHOD_ORDER: Record<string, number> = { CASH: 0, CARD: 1, OTHER: 2 };

export async function paymentsByMethod(
  db: ReportDb,
  shop: ReportShop,
  range: LocalRange,
  groupBy: ReportGroupBy | null,
  filters: PaymentsFilters = {},
): Promise<{ totals: Figures; rows: PaymentsReportRow[]; memo: { depositsAppliedMinor: number } }> {
  const pb = bucketOf(Prisma.sql`p."businessDate"`, groupBy, shop.weekStartsOn);
  const where = Prisma.sql`${andEq(Prisma.sql`p."method"`, filters.method)}${andEq(Prisma.sql`p."otherMethodId"`, filters.otherMethodId)}${andEq(
    Prisma.sql`p."registerId"`,
    filters.registerId,
  )}${andEq(Prisma.sql`p."createdByUserId"`, filters.staffUserId)}`;
  const rows = await db.rows<PaymentAgg>(Prisma.sql`
    SELECT GROUPING(x.b, x.method, x.other)::int AS "isTotal", ${dateText(Prisma.sql`x.b`)} AS "bucket", x.method AS "method", x.other AS "otherMethodId",
           (array_agg(x.label ORDER BY x.at DESC, x.id DESC))[1] AS "label",
           coalesce(sum(x.amount) FILTER (WHERE x.kind = 'SALE'), 0)::bigint AS "sales",
           coalesce(sum(x.amount) FILTER (WHERE x.kind = 'DEPOSIT'), 0)::bigint AS "deposits",
           coalesce(sum(x.amount) FILTER (WHERE x.kind = 'REFUND'), 0)::bigint AS "refunded",
           coalesce(sum(x.amount) FILTER (WHERE x.kind = 'DEPOSIT_RETURN'), 0)::bigint AS "depositsReturned",
           coalesce(sum(x.amount), 0)::bigint AS "net",
           coalesce(sum(x.rounding) FILTER (WHERE x.method = 'CASH'), 0)::bigint AS "rounding",
           coalesce(sum(x.change) FILTER (WHERE x.method = 'CASH'), 0)::bigint AS "change",
           count(*)::bigint AS "count"
      FROM (SELECT ${pb} AS b, p."method" AS method, p."otherMethodId" AS other, p."methodLabel" AS label, p."createdAt" AS at, p."id" AS id,
                   p."kind" AS kind, p."amountMinor" AS amount, p."roundingMinor" AS rounding, coalesce(p."changeMinor", 0) AS change
              FROM "payments" p
              LEFT JOIN "invoices" i ON i."shopId" = p."shopId" AND i."id" = p."invoiceId"
             WHERE p."shopId" = ${shop.id} AND ${between(Prisma.sql`p."businessDate"`, range)}
               AND NOT (p."kind" = 'SALE' AND i."voidedAt" IS NOT NULL)${where}) x
     GROUP BY GROUPING SETS ((x.b, x.method, x.other), ())`);
  const invWhere = Prisma.sql`${andEq(Prisma.sql`i."registerId"`, filters.registerId)}${andEq(Prisma.sql`i."createdByUserId"`, filters.staffUserId)}`;
  const [applied] = await db.rows<{ applied: bigint | null }>(Prisma.sql`
    SELECT coalesce(sum(i."depositsAppliedMinor"), 0)::bigint AS "applied" FROM "invoices" i
     WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL${invWhere}`);

  const labelOf = (method: string, otherId: string | null, snapshot: string | null) => {
    if (method === 'CASH') return 'Cash';
    if (method === 'CARD') return 'Card';
    return shop.otherMethods.find((m) => m.id === otherId)?.label ?? snapshot ?? 'Other';
  };
  const figures = (r: PaymentAgg, cash: boolean): Figures => ({
    salesMinor: num(r.sales),
    depositsMinor: num(r.deposits),
    refundedMinor: num(r.refunded),
    depositsReturnedMinor: num(r.depositsReturned),
    netMinor: num(r.net),
    roundingMinor: cash ? num(r.rounding) : null,
    changeGivenMinor: cash ? num(r.change) : null,
    count: num(r.count),
  });
  const total = rows.find((r) => r.isTotal);
  const out: PaymentsReportRow[] = rows
    .filter((r) => !r.isTotal && r.method)
    .map((r) => ({
      ...figures(r, r.method === 'CASH'),
      method: r.method as PaymentMethod,
      otherMethodId: r.otherMethodId,
      methodLabel: labelOf(r.method!, r.otherMethodId, r.label),
      bucket: r.bucket,
    }));
  out.sort(
    (a, b) =>
      (a.bucket ?? '').localeCompare(b.bucket ?? '') ||
      METHOD_ORDER[a.method]! - METHOD_ORDER[b.method]! ||
      a.methodLabel.localeCompare(b.methodLabel, undefined, { sensitivity: 'base' }) ||
      (a.otherMethodId ?? '').localeCompare(b.otherMethodId ?? ''),
  );
  const totals: Figures = total
    ? { ...figures(total, true) }
    : { salesMinor: 0, depositsMinor: 0, refundedMinor: 0, depositsReturnedMinor: 0, netMinor: 0, roundingMinor: 0, changeGivenMinor: 0, count: 0 };
  return { totals, rows: out, memo: { depositsAppliedMinor: num(applied?.applied) } };
}

// ---------- Tax ----------

interface TaxAgg {
  isTotal: number;
  bucket: string | null;
  taxClass: string | null;
  rateName: string | null;
  rate: number | null;
  net: bigint | null;
  tax: bigint | null;
  isCurrent: boolean | null;
  invoiceCount: bigint;
  creditNoteCount: bigint;
}

export interface TaxData {
  totals: { netMinor: number; taxMinor: number; invoiceCount: number; creditNoteCount: number };
  groups: { group: TaxReportRow['group']; label: string; netMinor: number; taxMinor: number }[];
  rows: TaxReportRow[];
  note: string | null;
}

/** One statement: rate rows, totals (GROUPING SETS) and the document counts behind them (G24). */
export async function taxSummary(db: ReportDb, shop: ReportShop, range: LocalRange, groupBy: 'day' | 'month' | null): Promise<TaxData> {
  const ib = bucketOf(Prisma.sql`i."businessDate"`, groupBy, shop.weekStartsOn);
  const rb = bucketOf(Prisma.sql`r."businessDate"`, groupBy, shop.weekStartsOn);
  const rows = await db.rows<TaxAgg>(Prisma.sql`
    WITH lines AS (
      SELECT ${ib} AS b, l."taxClass"::text AS tc, l."taxRateName" AS rn, l."rateMilliPct" AS rate, l."netMinor"::bigint AS net, l."taxMinor"::bigint AS tax
        FROM "invoices" i
        JOIN "invoice_lines" l ON l."shopId" = i."shopId" AND l."invoiceId" = i."id"
       WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL
      UNION ALL
      SELECT ${rb}, l."taxClass"::text, rl."taxRateName", rl."rateMilliPct", -rl."netMinor"::bigint, -rl."taxMinor"::bigint
        FROM "refunds" r
        JOIN "refund_lines" rl ON rl."shopId" = r."shopId" AND rl."refundId" = r."id"
        JOIN "invoice_lines" l ON l."shopId" = rl."shopId" AND l."id" = rl."invoiceLineId"
       WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND ${between(Prisma.sql`r."businessDate"`, range)}
    )
    SELECT GROUPING(x.b, x.tc, x.rn, x.rate)::int AS "isTotal", ${dateText(Prisma.sql`x.b`)} AS "bucket", x.tc AS "taxClass", x.rn AS "rateName", x.rate AS "rate",
           sum(x.net)::bigint AS "net", sum(x.tax)::bigint AS "tax",
           CASE WHEN GROUPING(x.b, x.tc, x.rn, x.rate) = 0 AND x.tc <> 'EXEMPT' THEN EXISTS (
             SELECT 1 FROM "tax_rates" tr WHERE tr."shopId" = ${shop.id} AND tr."archivedAt" IS NULL AND tr."name" = x.rn AND tr."rateMilliPct" = x.rate) END AS "isCurrent",
           (SELECT count(*) FROM "invoices" i WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL)::bigint AS "invoiceCount",
           (SELECT count(*) FROM "refunds" r WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND ${between(Prisma.sql`r."businessDate"`, range)})::bigint AS "creditNoteCount"
      FROM lines x
     GROUP BY GROUPING SETS ((x.b, x.tc, x.rn, x.rate), ())`);
  const total = rows.find((r) => r.isTotal);
  const rateRows = rows
    .filter((r) => !r.isTotal)
    .map((r) => {
      const taxClass = r.taxClass as TaxClass;
      const rate = num(r.rate);
      const kind = taxRowKind(taxClass, rate);
      const row: TaxReportRow = {
        group: taxGroupFor(shop.country, taxClass, rate),
        kind,
        taxClass,
        rateName: kind === 'EXEMPT' ? 'Exempt' : (r.rateName ?? `${rate / 1000} %`),
        rateMilliPct: rate,
        bucket: r.bucket,
        taxableNetMinor: num(r.net),
        taxMinor: num(r.tax),
        ...(kind === 'EXEMPT' ? {} : { isCurrentRate: r.isCurrent === true }),
      };
      return row;
    });
  // Market groups (US: taxed / not taxed; GB: one VAT group; PK: goods / services / not taxed) with subtotals.
  const grouped = groupTaxRows(shop.country, rateRows.map((r) => ({ ...r, rateName: r.rateName })));
  const order = new Map(grouped.groups.map((g, i) => [g.group, i]));
  const kindOrder = { TAXED: 0, ZERO: 1, EXEMPT: 2 } as const;
  rateRows.sort(
    (a, b) =>
      (a.bucket ?? '').localeCompare(b.bucket ?? '') ||
      (order.get(a.group) ?? 9) - (order.get(b.group) ?? 9) ||
      kindOrder[a.kind] - kindOrder[b.kind] ||
      b.rateMilliPct - a.rateMilliPct ||
      a.rateName.localeCompare(b.rateName),
  );
  return {
    totals: { netMinor: num(total?.net), taxMinor: num(total?.tax), invoiceCount: num(total?.invoiceCount), creditNoteCount: num(total?.creditNoteCount) },
    groups: grouped.groups.map((g) => ({ group: g.group, label: g.label, netMinor: g.netMinor, taxMinor: g.taxMinor })),
    rows: rateRows,
    note: shop.country === 'GB' ? UK_TAX_SUMMARY_NOTE : null,
  };
}
