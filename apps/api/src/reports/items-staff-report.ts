/**
 * §2.4 Sales by item (SR4) and §2.5 Staff sales (SR5).
 *
 * Items: invoice lines of non-void invoices in the period minus credit-note lines in the period (on their own
 * dates), per product / service / "Custom lines" (or per category). COGS by F10 (see sales-report.ts). Filters:
 * line category (the snapshot on the line), line kind, channel (repair = lines on a ticket, retail = lines without),
 * salesperson (the invoice creator; credit-note lines follow their invoice). Top 500 on screen, the CSV has all rows.
 *
 * Staff: sales and discounts by the invoice creator (F11), refunds by who issued them (credit notes and deposit
 * refunds), voids by who voided (on the voided invoice's date), payments taken (money in: SALE and DEPOSIT, not
 * the SALE payments of a voided invoice) by who took them.
 */
import {
  type InvoiceLineKind,
  type ItemsReportRow,
  ITEMS_REPORT_SCREEN_LIMIT,
  type LocalRange,
  marginBp,
  ratioBp,
  type ReportSaleChannel,
  type StaffReportRow,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { andEq, between, num, type ReportDb, type ReportShop } from './report-db';

export interface ItemsOptions {
  by: 'item' | 'category';
  sort: 'net' | 'quantity' | 'profit';
  categoryId?: string;
  lineKind?: InvoiceLineKind;
  channel?: ReportSaleChannel;
  staffUserId?: string;
  viewCost: boolean;
  /** Rows to return (screen: 500; CSV: all = null). */
  limit: number | null;
  offset?: number;
}

interface ItemAgg {
  key: string;
  productId: string | null;
  serviceId: string | null;
  kind: string | null;
  name: string | null;
  sku: string | null;
  categoryId: string | null;
  categoryName: string | null;
  sold: bigint | null;
  refunded: bigint | null;
  net: bigint | null;
  cogs: bigint | null;
  knownNet: bigint | null;
  knownLines: bigint | null;
  fullCount: bigint;
}

interface ItemTotals {
  sold: bigint | null;
  refunded: bigint | null;
  net: bigint | null;
  cogs: bigint | null;
  knownNet: bigint | null;
  unknownLines: bigint | null;
  unknownNet: bigint | null;
  warrantyCost: bigint | null;
  rowCount: bigint;
}

/** Invoice (+) and credit-note (−) lines with every column the item report groups or filters by. */
function itemLinesSql(shop: ReportShop, range: LocalRange, o: ItemsOptions): Prisma.Sql {
  const lf = Prisma.sql`${andEq(Prisma.sql`l."categoryId"`, o.categoryId)}${andEq(Prisma.sql`l."kind"`, o.lineKind)}${
    o.channel === 'repair' ? Prisma.sql` AND l."ticketId" IS NOT NULL` : o.channel === 'retail' ? Prisma.sql` AND l."ticketId" IS NULL` : Prisma.empty
  }${andEq(Prisma.sql`i."createdByUserId"`, o.staffUserId)}`;
  return Prisma.sql`
    SELECT l."productId", l."serviceId", l."kind", l."categoryId", l."description", l."sku", l."createdAt", l."warrantyClaim",
           l."quantity"::bigint AS sold, 0::bigint AS refunded, l."netMinor"::bigint AS net,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NULL THEN 0 ELSE l."unitCostMinor"::bigint * l."quantity" END AS cogs,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NOT NULL THEN l."netMinor"::bigint ELSE 0 END AS known_net,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NOT NULL THEN 1 ELSE 0 END AS known_lines,
           CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NULL THEN 1 ELSE 0 END AS unknown_lines,
           CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NULL THEN l."netMinor"::bigint ELSE 0 END AS unknown_net,
           CASE WHEN l."warrantyClaim" AND l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NOT NULL THEN l."unitCostMinor"::bigint * l."quantity" ELSE 0 END AS warranty_cost
      FROM "invoices" i
      JOIN "invoice_lines" l ON l."shopId" = i."shopId" AND l."invoiceId" = i."id"
     WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL${lf}
    UNION ALL
    SELECT l."productId", l."serviceId", l."kind", l."categoryId", l."description", l."sku", l."createdAt", l."warrantyClaim",
           0::bigint, rl."quantity"::bigint, -rl."netMinor"::bigint,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NULL THEN 0 ELSE -(l."unitCostMinor"::bigint * rl."restockedQuantity") END,
           CASE WHEN l."kind" = 'SERVICE' OR l."unitCostMinor" IS NOT NULL THEN -rl."netMinor"::bigint ELSE 0 END,
           0,
           0,
           CASE WHEN l."kind" <> 'SERVICE' AND l."unitCostMinor" IS NULL THEN -rl."netMinor"::bigint ELSE 0 END,
           0
      FROM "refunds" r
      JOIN "refund_lines" rl ON rl."shopId" = r."shopId" AND rl."refundId" = r."id"
      JOIN "invoice_lines" l ON l."shopId" = rl."shopId" AND l."id" = rl."invoiceLineId"
      JOIN "invoices" i ON i."shopId" = l."shopId" AND i."id" = l."invoiceId"
     WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND ${between(Prisma.sql`r."businessDate"`, range)}${lf}`;
}

export async function salesByItem(
  db: ReportDb,
  shop: ReportShop,
  range: LocalRange,
  o: ItemsOptions,
): Promise<{
  totals: { quantitySold: number; quantityRefunded: number; netSalesMinor: number; cogsMinor?: number; grossProfitMinor?: number; marginBp?: number | null };
  rows: ItemsReportRow[];
  rowCount: number;
  costUnknown?: { lines: number; netMinor: number };
  warrantyCostMinor?: number;
}> {
  const lines = itemLinesSql(shop, range, o);
  // Row key: product / service / one "Custom lines" row (by item), or the category snapshot (by category).
  const keyExpr =
    o.by === 'category'
      ? Prisma.sql`coalesce(x."categoryId", 'none')`
      : Prisma.sql`CASE WHEN x."productId" IS NOT NULL THEN 'p:' || x."productId" WHEN x."serviceId" IS NOT NULL THEN 's:' || x."serviceId" ELSE 'custom' END`;
  const order =
    o.sort === 'quantity'
      ? Prisma.sql`sum(x.sold) DESC`
      : o.sort === 'profit' && o.viewCost
        ? Prisma.sql`(sum(x.known_net) - sum(x.cogs)) DESC`
        : Prisma.sql`sum(x.net) DESC`;
  const page = o.limit === null ? Prisma.empty : Prisma.sql` LIMIT ${o.limit} OFFSET ${o.offset ?? 0}`;
  const rows = await db.rows<ItemAgg>(Prisma.sql`
    WITH x AS (${lines})
    SELECT ${keyExpr} AS "key",
           ${o.by === 'category' ? Prisma.sql`NULL::text` : Prisma.sql`min(x."productId")`} AS "productId",
           ${o.by === 'category' ? Prisma.sql`NULL::text` : Prisma.sql`min(x."serviceId")`} AS "serviceId",
           ${o.by === 'category' ? Prisma.sql`NULL::text` : Prisma.sql`CASE WHEN min(x."productId") IS NULL AND min(x."serviceId") IS NULL THEN 'CUSTOM' ELSE min(x."kind") END`} AS "kind",
           ${
             o.by === 'category'
               ? Prisma.sql`(SELECT c."name" FROM "product_categories" c WHERE c."shopId" = ${shop.id} AND c."id" = min(x."categoryId"))`
               : Prisma.sql`CASE WHEN min(x."productId") IS NOT NULL THEN coalesce((SELECT p."name" FROM "products" p WHERE p."shopId" = ${shop.id} AND p."id" = min(x."productId")), (array_agg(x."description" ORDER BY x."createdAt" DESC))[1])
                                 WHEN min(x."serviceId") IS NOT NULL THEN coalesce((SELECT s."name" FROM "services" s WHERE s."shopId" = ${shop.id} AND s."id" = min(x."serviceId")), (array_agg(x."description" ORDER BY x."createdAt" DESC))[1])
                                 ELSE 'Custom lines' END`
           } AS "name",
           ${o.by === 'category' ? Prisma.sql`NULL::text` : Prisma.sql`CASE WHEN min(x."productId") IS NOT NULL THEN coalesce((SELECT p."sku" FROM "products" p WHERE p."shopId" = ${shop.id} AND p."id" = min(x."productId")), min(x."sku")) END`} AS "sku",
           ${
             o.by === 'category'
               ? Prisma.sql`min(x."categoryId")`
               : Prisma.sql`CASE WHEN min(x."productId") IS NOT NULL THEN (SELECT p."categoryId" FROM "products" p WHERE p."shopId" = ${shop.id} AND p."id" = min(x."productId")) END`
           } AS "categoryId",
           NULL::text AS "categoryName",
           sum(x.sold)::bigint AS "sold", sum(x.refunded)::bigint AS "refunded", sum(x.net)::bigint AS "net",
           sum(x.cogs)::bigint AS "cogs", sum(x.known_net)::bigint AS "knownNet", sum(x.known_lines)::bigint AS "knownLines",
           count(*) OVER ()::bigint AS "fullCount"
      FROM x
     GROUP BY ${keyExpr}
     ORDER BY ${order}, ${keyExpr}${page}`);
  const [t] = await db.rows<ItemTotals>(Prisma.sql`
    WITH x AS (${lines})
    SELECT sum(x.sold)::bigint AS "sold", sum(x.refunded)::bigint AS "refunded", sum(x.net)::bigint AS "net",
           sum(x.cogs)::bigint AS "cogs", sum(x.known_net)::bigint AS "knownNet",
           sum(x.unknown_lines)::bigint AS "unknownLines", sum(x.unknown_net)::bigint AS "unknownNet",
           sum(x.warranty_cost)::bigint AS "warrantyCost",
           (SELECT count(DISTINCT ${keyExpr}) FROM x)::bigint AS "rowCount"
      FROM x`);
  // Category names in one more statement only when needed (≤ 4 statements in all).
  const catIds = [...new Set(rows.map((r) => r.categoryId).filter((x): x is string => !!x))];
  const cats = catIds.length
    ? await db.rows<{ id: string; name: string }>(Prisma.sql`SELECT "id", "name" FROM "product_categories" WHERE "shopId" = ${shop.id} AND "id" = ANY(${catIds}::text[])`)
    : [];
  const catName = new Map(cats.map((c) => [c.id, c.name]));
  const out: ItemsReportRow[] = rows.map((r) => {
    const cost =
      o.viewCost && num(r.knownLines) > 0
        ? { cogsMinor: num(r.cogs), grossProfitMinor: num(r.knownNet) - num(r.cogs), marginBp: marginBp(num(r.knownNet), num(r.cogs)) }
        : o.viewCost
          ? { marginBp: null }
          : {};
    const categoryName = r.categoryId ? (catName.get(r.categoryId) ?? null) : null;
    return {
      key: r.key,
      productId: r.productId,
      serviceId: r.serviceId,
      kind: (r.kind as InvoiceLineKind | null) ?? null,
      name: o.by === 'category' ? (categoryName ?? 'No category') : (r.name ?? 'Custom lines'),
      sku: r.sku,
      categoryId: r.categoryId,
      categoryName: o.by === 'category' ? (categoryName ?? 'No category') : categoryName,
      quantitySold: num(r.sold),
      quantityRefunded: num(r.refunded),
      netSalesMinor: num(r.net),
      ...cost,
    };
  });
  if (o.by === 'category') {
    // "No category" last (§2.4.2), else the requested order.
    out.sort((a, b) => Number(a.key === 'none') - Number(b.key === 'none'));
  }
  const cogs = num(t?.cogs);
  const known = num(t?.knownNet);
  return {
    totals: {
      quantitySold: num(t?.sold),
      quantityRefunded: num(t?.refunded),
      netSalesMinor: num(t?.net),
      ...(o.viewCost ? { cogsMinor: cogs, grossProfitMinor: known - cogs, marginBp: marginBp(known, cogs) } : {}),
    },
    rows: out,
    rowCount: num(t?.rowCount),
    ...(o.viewCost ? { costUnknown: { lines: num(t?.unknownLines), netMinor: num(t?.unknownNet) }, warrantyCostMinor: num(t?.warrantyCost) } : {}),
  };
}

export const ITEMS_SCREEN_LIMIT = ITEMS_REPORT_SCREEN_LIMIT;

// ---------- Staff ----------

interface StaffAgg {
  isTotal: number;
  userId: string | null;
  name: string | null;
  status: string | null;
  invoices: bigint | null;
  net: bigint | null;
  gross: bigint | null;
  discounts: bigint | null;
  refundsCount: bigint | null;
  refunds: bigint | null;
  voidsCount: bigint | null;
  voids: bigint | null;
  paymentsCount: bigint | null;
  payments: bigint | null;
}

type StaffFigures = Omit<StaffReportRow, 'person'>;

export async function staffSales(db: ReportDb, shop: ReportShop, range: LocalRange, staffUserId?: string): Promise<{ totals: StaffFigures; rows: StaffReportRow[] }> {
  const u = (col: Prisma.Sql) => andEq(col, staffUserId);
  const rows = await db.rows<StaffAgg>(Prisma.sql`
    WITH x AS (
      SELECT i."createdByUserId" AS uid, 1 AS inv, i."subtotalMinor"::bigint AS net, i."grossSubtotalMinor"::bigint AS gross,
             (i."lineDiscountMinor" + i."orderDiscountMinor")::bigint AS disc, 0 AS rc, 0::bigint AS ra, 0 AS vc, 0::bigint AS va, 0 AS pc, 0::bigint AS pa
        FROM "invoices" i
       WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL${u(Prisma.sql`i."createdByUserId"`)}
      UNION ALL
      SELECT r."createdByUserId", 0, 0, 0, 0, 1, (CASE WHEN r."kind" = 'INVOICE' THEN r."totalMinor" ELSE r."paidOutMinor" END)::bigint, 0, 0, 0, 0
        FROM "refunds" r
       WHERE r."shopId" = ${shop.id} AND ${between(Prisma.sql`r."businessDate"`, range)}${u(Prisma.sql`r."createdByUserId"`)}
      UNION ALL
      SELECT i."voidedByUserId", 0, 0, 0, 0, 0, 0, 1, i."totalMinor"::bigint, 0, 0
        FROM "invoices" i
       WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NOT NULL${u(Prisma.sql`i."voidedByUserId"`)}
      UNION ALL
      SELECT p."createdByUserId", 0, 0, 0, 0, 0, 0, 0, 0, 1, p."amountMinor"::bigint
        FROM "payments" p
        LEFT JOIN "invoices" i ON i."shopId" = p."shopId" AND i."id" = p."invoiceId"
       WHERE p."shopId" = ${shop.id} AND ${between(Prisma.sql`p."businessDate"`, range)} AND p."kind" IN ('SALE', 'DEPOSIT')
         AND NOT (p."kind" = 'SALE' AND i."voidedAt" IS NOT NULL)${u(Prisma.sql`p."createdByUserId"`)}
    )
    SELECT GROUPING(x.uid)::int AS "isTotal", x.uid AS "userId",
           (SELECT u."name" FROM "users" u WHERE u."id" = x.uid) AS "name",
           (SELECT m."status"::text FROM "memberships" m WHERE m."shopId" = ${shop.id} AND m."userId" = x.uid) AS "status",
           sum(x.inv)::bigint AS "invoices", sum(x.net)::bigint AS "net", sum(x.gross)::bigint AS "gross", sum(x.disc)::bigint AS "discounts",
           sum(x.rc)::bigint AS "refundsCount", sum(x.ra)::bigint AS "refunds", sum(x.vc)::bigint AS "voidsCount", sum(x.va)::bigint AS "voids",
           sum(x.pc)::bigint AS "paymentsCount", sum(x.pa)::bigint AS "payments"
      FROM x
     GROUP BY GROUPING SETS ((x.uid), ())`);
  const fig = (r: StaffAgg | undefined): StaffFigures => ({
    invoices: num(r?.invoices),
    netSalesMinor: num(r?.net),
    discountsMinor: num(r?.discounts),
    discountBp: ratioBp(num(r?.discounts), num(r?.gross)),
    refundsCount: num(r?.refundsCount),
    refundsMinor: num(r?.refunds),
    voidsCount: num(r?.voidsCount),
    voidsMinor: num(r?.voids),
    paymentsCount: num(r?.paymentsCount),
    paymentsMinor: num(r?.payments),
  });
  const out: StaffReportRow[] = rows
    .filter((r) => !r.isTotal && r.userId)
    .map((r) => ({ ...fig(r), person: { userId: r.userId!, name: r.name ?? 'Former member', active: r.status === 'ACTIVE' } }));
  out.sort((a, b) => b.netSalesMinor - a.netSalesMinor || a.person.name.localeCompare(b.person.name));
  return { totals: fig(rows.find((r) => r.isTotal)), rows: out };
}
