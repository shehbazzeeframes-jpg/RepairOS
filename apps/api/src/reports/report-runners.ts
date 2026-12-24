/**
 * One runner per report key (F2): parses the contracts query, runs the report functions (≤ REPORT_MAX_STATEMENTS
 * statements, the shop row included), builds the JSON body and, for CSV, the flat rows + the "Total" row. Large
 * exports (refunds, invoice lines) stream in keyset pages instead of loading every row (`stream`).
 */
import {
  csvMoney,
  INVOICE_LINES_CSV_COLUMNS,
  type InventoryValueReportQuery,
  type ItemsReportQuery,
  ITEMS_REPORT_SCREEN_LIMIT,
  type LowStockReportQuery,
  type OwedReportQuery,
  type PaymentsReportQuery,
  REFUNDS_REPORT_PAGE_SIZE,
  type RefundsReportQuery,
  REPORT_CSV_COLUMNS,
  REPORT_QUERY_SCHEMAS,
  type ReportCsvColumn,
  type ReportKey,
  reportPersonLabel,
  reportToday,
  type RegistersReportQuery,
  type SalesReportQuery,
  type StaffReportQuery,
  type TaxReportQuery,
  type TechniciansReportQuery,
  type TicketsReportQuery,
  type LocalRange,
} from '@repairos/contracts';
import { Prisma } from '@repairos/db';
import { andEq, between, dateText, num, type ReportDb, type ReportShop } from './report-db';
import { paymentsByMethod, taxSummary } from './payments-tax-report';
import { salesByItem, staffSales } from './items-staff-report';
import { moneyOwed, refundReasonLabel, refundsPage, refundsTotals, REFUNDS_TYPE_LABELS, unpaidReasonLabel } from './refunds-owed-report';
import { techniciansReport, ticketsReport } from './repair-report';
import { salesSummary } from './sales-report';
import { inventoryValue, lowStock, registerSessions } from './stock-cash-report';

export interface RunContext {
  viewCost: boolean;
  now: Date;
}

/** What the service needs to build `meta` (the rest comes from the shop and the actor). */
export interface RunMeta {
  range: LocalRange | null;
  preset: string | null;
  asOf: string | null;
  rowCount: number;
  truncated: boolean;
  filters: Record<string, string | number | boolean>;
}

export type CsvRow = Record<string, unknown>;

export interface CsvPlan {
  columns: readonly ReportCsvColumn[];
  /** Data rows before streaming (the 100,000 cap is checked against it). */
  rowCount: number;
  /** Writes every data row (in order) through `emit`. */
  rows(emit: (rows: CsvRow[]) => Promise<void>): Promise<void>;
  /** The totals row (first column becomes "Total"). */
  totals: CsvRow;
  /** File name parts. */
  from: string;
  to: string;
}

export interface Runner {
  json(db: ReportDb, shop: ReportShop, query: unknown, c: RunContext): Promise<{ body: Record<string, unknown>; meta: RunMeta }>;
  csv(db: ReportDb, shop: ReportShop, query: unknown, c: RunContext): Promise<CsvPlan>;
}

/** Filters as sent, for `meta.filters` (ids and codes only; never free text beyond the query). */
function filtersOf(q: Record<string, unknown>, omit: string[] = []): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(q)) {
    if (['from', 'to', 'preset', 'cursor', ...omit].includes(k) || v === undefined || v === null) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

const rangeOf = (q: { from: string; to: string }): LocalRange => ({ from: q.from, to: q.to });
const dated = (q: { from: string; to: string; preset: string }, rowCount: number, truncated = false, filters: Record<string, string | number | boolean> = {}): RunMeta => ({
  range: rangeOf(q),
  preset: q.preset,
  asOf: null,
  rowCount,
  truncated,
  filters,
});
const inMemory = (columns: readonly ReportCsvColumn[], rows: CsvRow[], totals: CsvRow, from: string, to: string): CsvPlan => ({
  columns,
  rowCount: rows.length,
  rows: (emit) => emit(rows),
  totals,
  from,
  to,
});

const personName = (p: { name: string; active: boolean } | null | undefined, fallback = 'Unassigned') => reportPersonLabel(p ?? null, fallback);

// ---------- money ----------

const sales: Runner = {
  async json(db, shop, query, c) {
    const q = query as SalesReportQuery;
    const data = await salesSummary(db, shop, rangeOf(q), q.groupBy, { viewCost: c.viewCost, filters: { registerId: q.registerId, staffUserId: q.staffUserId } });
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query, c) {
    const q = query as SalesReportQuery;
    const data = await salesSummary(db, shop, rangeOf(q), q.groupBy, { viewCost: c.viewCost, filters: { registerId: q.registerId, staffUserId: q.staffUserId } });
    return inMemory(REPORT_CSV_COLUMNS.sales, data.rows, data.totals, q.from, q.to);
  },
};

const payments: Runner = {
  async json(db, shop, query) {
    const q = query as PaymentsReportQuery;
    const data = await paymentsByMethod(db, shop, rangeOf(q), q.groupBy ?? null, q);
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query) {
    const q = query as PaymentsReportQuery;
    const data = await paymentsByMethod(db, shop, rangeOf(q), q.groupBy ?? null, q);
    return inMemory(REPORT_CSV_COLUMNS.payments, data.rows, data.totals, q.from, q.to);
  },
};

const tax: Runner = {
  async json(db, shop, query) {
    const q = query as TaxReportQuery;
    const data = await taxSummary(db, shop, rangeOf(q), q.groupBy ?? null);
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query) {
    const q = query as TaxReportQuery;
    const data = await taxSummary(db, shop, rangeOf(q), q.groupBy ?? null);
    const label = new Map(data.groups.map((g) => [g.group, g.label]));
    const rows = data.rows.map((r) => ({ ...r, groupLabel: label.get(r.group) ?? r.group, ratePercent: r.kind === 'EXEMPT' ? null : r.rateMilliPct / 1000 }));
    return inMemory(REPORT_CSV_COLUMNS.tax, rows, { taxableNetMinor: data.totals.netMinor, taxMinor: data.totals.taxMinor }, q.from, q.to);
  },
};

const items: Runner = {
  async json(db, shop, query, c) {
    const q = query as ItemsReportQuery;
    const data = await salesByItem(db, shop, rangeOf(q), { ...q, viewCost: c.viewCost, limit: ITEMS_REPORT_SCREEN_LIMIT });
    const { rowCount, ...body } = data;
    return { body, meta: dated(q, rowCount, rowCount > data.rows.length, filtersOf(q)) };
  },
  async csv(db, shop, query, c) {
    const q = query as ItemsReportQuery;
    const data = await salesByItem(db, shop, rangeOf(q), { ...q, viewCost: c.viewCost, limit: null });
    return inMemory(REPORT_CSV_COLUMNS.items, data.rows, data.totals, q.from, q.to);
  },
};

const staff: Runner = {
  async json(db, shop, query) {
    const q = query as StaffReportQuery;
    const data = await staffSales(db, shop, rangeOf(q), q.staffUserId);
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query) {
    const q = query as StaffReportQuery;
    const data = await staffSales(db, shop, rangeOf(q), q.staffUserId);
    return inMemory(REPORT_CSV_COLUMNS.staff, data.rows.map((r) => ({ ...r, personName: personName(r.person) })), data.totals, q.from, q.to);
  },
};

const refunds: Runner = {
  async json(db, shop, query) {
    const q = query as RefundsReportQuery;
    const f = { type: q.type, staffUserId: q.staffUserId, reason: q.reason };
    const totals = await refundsTotals(db, shop, rangeOf(q), f);
    const page = await refundsPage(db, shop, rangeOf(q), f, { cursor: q.cursor, limit: REFUNDS_REPORT_PAGE_SIZE });
    return { body: { totals, rows: page.rows, nextCursor: page.nextCursor }, meta: dated(q, totals.count, totals.count > page.rows.length, filtersOf(q)) };
  },
  async csv(db, shop, query) {
    const q = query as RefundsReportQuery;
    const f = { type: q.type, staffUserId: q.staffUserId, reason: q.reason };
    const totals = await refundsTotals(db, shop, rangeOf(q), f);
    return {
      columns: REPORT_CSV_COLUMNS.refunds,
      rowCount: totals.count,
      from: q.from,
      to: q.to,
      totals: { amountMinor: totals.amountMinor },
      async rows(emit) {
        let cursor: string | undefined;
        for (;;) {
          const page = await refundsPage(db, shop, rangeOf(q), f, { cursor, limit: CSV_PAGE_SIZE });
          await emit(
            page.rows.map((r) => ({
              ...r,
              typeLabel: REFUNDS_TYPE_LABELS[r.type],
              reasonLabel: refundReasonLabel(r.type, String(r.reason)),
              moneyOutText: r.moneyOut.map((m) => `${m.methodLabel} ${csvMoney(m.amountMinor, shop.currency)}`).join('; '),
              personName: r.user ? personName(r.user) : '',
            })),
          );
          if (!page.nextCursor) break;
          cursor = page.nextCursor;
        }
      },
    };
  },
};

const owed: Runner = {
  async json(db, shop, query, c) {
    const q = query as OwedReportQuery;
    const today = reportToday(c.now, shop.timezone);
    const data = await moneyOwed(db, shop, today, q);
    return { body: { ...data }, meta: { range: null, preset: null, asOf: today, rowCount: data.rows.length, truncated: false, filters: filtersOf(q) } };
  },
  async csv(db, shop, query, c) {
    const q = query as OwedReportQuery;
    const today = reportToday(c.now, shop.timezone);
    const data = await moneyOwed(db, shop, today, q);
    return inMemory(REPORT_CSV_COLUMNS.owed, data.rows.map((r) => ({ ...r, unpaidReason: unpaidReasonLabel(r.unpaidReason) })), data.totals, today, today);
  },
};

// ---------- repairs ----------

const tickets: Runner = {
  async json(db, shop, query) {
    const q = query as TicketsReportQuery;
    const data = await ticketsReport(db, shop, rangeOf(q), q.groupBy, q);
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query) {
    const q = query as TicketsReportQuery;
    const data = await ticketsReport(db, shop, rangeOf(q), q.groupBy, q);
    return inMemory(REPORT_CSV_COLUMNS.tickets, data.rows, data.totals, q.from, q.to);
  },
};

const technicians: Runner = {
  async json(db, shop, query, c) {
    const q = query as TechniciansReportQuery;
    const data = await techniciansReport(db, shop, rangeOf(q), { viewCost: c.viewCost, technicianUserId: q.technicianUserId }, c.now);
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query, c) {
    const q = query as TechniciansReportQuery;
    const data = await techniciansReport(db, shop, rangeOf(q), { viewCost: c.viewCost, technicianUserId: q.technicianUserId }, c.now);
    const hours = (h: number | null) => (h === null ? null : Math.round(h * 10) / 10);
    return inMemory(
      REPORT_CSV_COLUMNS.technicians,
      data.rows.map((r) => ({ ...r, personName: personName(r.person), medianTurnaroundHours: hours(r.medianTurnaroundHours) })),
      { ...data.totals, medianTurnaroundHours: hours(data.totals.medianTurnaroundHours) },
      q.from,
      q.to,
    );
  },
};

// ---------- stock ----------

const inventory: Runner = {
  async json(db, shop, query, c) {
    const q = query as InventoryValueReportQuery;
    const data = await inventoryValue(db, shop, { ...q, viewCost: c.viewCost }, c.now);
    const asOf = q.asOf ?? reportToday(c.now, shop.timezone);
    return { body: { ...data }, meta: { range: null, preset: null, asOf, rowCount: data.rows.length + data.negative.length, truncated: false, filters: filtersOf(q) } };
  },
  async csv(db, shop, query, c) {
    const q = query as InventoryValueReportQuery;
    const data = await inventoryValue(db, shop, { ...q, viewCost: c.viewCost }, c.now);
    const asOf = q.asOf ?? reportToday(c.now, shop.timezone);
    const rows = [...data.negative, ...data.rows].map((r) => ({ ...r, archivedLabel: r.archived ? 'Archived' : '' }));
    return inMemory(
      REPORT_CSV_COLUMNS['inventory-value'],
      rows,
      { onHand: data.totals.units, valueAtCostMinor: data.totals.valueAtCostMinor, valueAtPriceMinor: data.totals.valueAtPriceMinor },
      asOf,
      asOf,
    );
  },
};

const lowStockRunner: Runner = {
  async json(db, shop, query, c) {
    const q = query as LowStockReportQuery;
    const data = await lowStock(db, shop, { ...q, viewCost: c.viewCost });
    return { body: { ...data }, meta: { range: null, preset: null, asOf: reportToday(c.now, shop.timezone), rowCount: data.totals.products, truncated: false, filters: filtersOf(q) } };
  },
  async csv(db, shop, query, c) {
    const q = query as LowStockReportQuery;
    const data = await lowStock(db, shop, { ...q, viewCost: c.viewCost });
    const today = reportToday(c.now, shop.timezone);
    const rows = data.groups.flatMap((g) => g.rows.map((r) => ({ ...r, supplierName: g.supplierName ?? 'No supplier' })));
    return inMemory(REPORT_CSV_COLUMNS['low-stock'], rows, { suggestedOrder: data.totals.suggestedUnits, orderValueMinor: data.totals.orderValueMinor }, today, today);
  },
};

// ---------- cash ----------

const registers: Runner = {
  async json(db, shop, query) {
    const q = query as RegistersReportQuery;
    const data = await registerSessions(db, shop, rangeOf(q), q);
    return { body: { ...data }, meta: dated(q, data.rows.length, false, filtersOf(q)) };
  },
  async csv(db, shop, query) {
    const q = query as RegistersReportQuery;
    const data = await registerSessions(db, shop, rangeOf(q), q);
    const rows = data.rows.map((r) => ({ ...r, openedByName: personName(r.openedBy), closedByName: r.closedBy ? personName(r.closedBy) : '' }));
    return inMemory(REPORT_CSV_COLUMNS.registers, rows, { overShortMinor: data.totals.netMinor }, q.from, q.to);
  },
};

export const REPORT_RUNNERS: Record<ReportKey, Runner> = {
  sales,
  payments,
  tax,
  items,
  staff,
  refunds,
  owed,
  tickets,
  technicians,
  'inventory-value': inventory,
  'low-stock': lowStockRunner,
  registers,
};

export const REPORT_SCHEMAS = REPORT_QUERY_SCHEMAS;

/** Rows per page when a CSV streams (refunds, invoice lines). */
export const CSV_PAGE_SIZE = 5_000;

// ---------- Sales summary → invoice-line detail export (cut item 4, §7.6) ----------

interface LineSql {
  d: string;
  src: number;
  docNo: number;
  pos: number;
  lineId: string;
  numberDisplay: string;
  businessDate: string;
  customerName: string | null;
  kind: string;
  description: string;
  sku: string | null;
  quantity: number;
  unitPriceMinor: number;
  discountMinor: number | null;
  netMinor: number;
  taxRateName: string | null;
  rateMilliPct: number;
  taxMinor: number;
  totalMinor: number;
  technicianId: string | null;
  technicianName: string | null;
  salespersonName: string | null;
  unitCostMinor: number | null;
}

function invoiceLinesSql(shop: ReportShop, range: LocalRange, f: { registerId?: string; staffUserId?: string }): Prisma.Sql {
  const inv = Prisma.sql`${andEq(Prisma.sql`i."registerId"`, f.registerId)}${andEq(Prisma.sql`i."createdByUserId"`, f.staffUserId)}`;
  const ref = Prisma.sql`${andEq(Prisma.sql`r."registerId"`, f.registerId)}${andEq(Prisma.sql`i."createdByUserId"`, f.staffUserId)}`;
  return Prisma.sql`
    SELECT i."businessDate" AS d, 0 AS src, i."number" AS doc_no, l."position" AS pos, l."id" AS line_id, i."numberDisplay" AS doc, i."billToName" AS customer,
           l."kind", l."description", l."sku", l."quantity" AS qty, l."unitPriceMinor" AS unit, l."discountMinor" AS disc, l."netMinor" AS net,
           l."taxRateName" AS rn, l."rateMilliPct" AS rate, l."taxMinor" AS tax, l."totalMinor" AS total, l."technicianUserId" AS tech,
           i."createdByUserId" AS seller, l."unitCostMinor" AS cost
      FROM "invoices" i JOIN "invoice_lines" l ON l."shopId" = i."shopId" AND l."invoiceId" = i."id"
     WHERE i."shopId" = ${shop.id} AND ${between(Prisma.sql`i."businessDate"`, range)} AND i."voidedAt" IS NULL${inv}
    UNION ALL
    SELECT r."businessDate", 1, r."number", l."position", rl."id", r."numberDisplay", r."billToName",
           l."kind", l."description", l."sku", -rl."quantity", l."unitPriceMinor", NULL::int, -rl."netMinor",
           rl."taxRateName", rl."rateMilliPct", -rl."taxMinor", -rl."totalMinor", l."technicianUserId",
           i."createdByUserId", l."unitCostMinor"
      FROM "refunds" r
      JOIN "refund_lines" rl ON rl."shopId" = r."shopId" AND rl."refundId" = r."id"
      JOIN "invoice_lines" l ON l."shopId" = rl."shopId" AND l."id" = rl."invoiceLineId"
      JOIN "invoices" i ON i."shopId" = l."shopId" AND i."id" = l."invoiceId"
     WHERE r."shopId" = ${shop.id} AND r."kind" = 'INVOICE' AND ${between(Prisma.sql`r."businessDate"`, range)}${ref}`;
}

const NAME = (shopId: string, col: Prisma.Sql) =>
  Prisma.sql`(SELECT CASE WHEN m."status"::text = 'ACTIVE' THEN u."name" ELSE u."name" || ' (inactive)' END
                FROM "users" u LEFT JOIN "memberships" m ON m."shopId" = ${shopId} AND m."userId" = u."id" WHERE u."id" = ${col})`;

export async function invoiceLinesPlan(db: ReportDb, shop: ReportShop, q: SalesReportQuery): Promise<CsvPlan> {
  const range = rangeOf(q);
  const f = { registerId: q.registerId, staffUserId: q.staffUserId };
  const [t] = await db.rows<{ count: bigint; net: bigint | null; tax: bigint | null; total: bigint | null }>(Prisma.sql`
    SELECT count(*)::bigint AS "count", sum(x.net)::bigint AS "net", sum(x.tax)::bigint AS "tax", sum(x.total)::bigint AS "total"
      FROM (${invoiceLinesSql(shop, range, f)}) x`);
  return {
    columns: INVOICE_LINES_CSV_COLUMNS,
    rowCount: num(t?.count),
    from: q.from,
    to: q.to,
    totals: { netMinor: num(t?.net), taxMinor: num(t?.tax), totalMinor: num(t?.total) },
    async rows(emit) {
      let after: LineSql | null = null;
      for (;;) {
        const page: LineSql[] = await db.rows<LineSql>(Prisma.sql`
          SELECT x.d::text AS "d", x.src AS "src", x.doc_no AS "docNo", x.pos AS "pos", x.line_id AS "lineId", x.doc AS "numberDisplay", ${dateText(Prisma.sql`x.d`)} AS "businessDate",
                 x.customer AS "customerName", x."kind", x."description", x."sku", x.qty AS "quantity", x.unit AS "unitPriceMinor", x.disc AS "discountMinor",
                 x.net AS "netMinor", x.rn AS "taxRateName", x.rate AS "rateMilliPct", x.tax AS "taxMinor", x.total AS "totalMinor",
                 x.tech AS "technicianId", ${NAME(shop.id, Prisma.sql`x.tech`)} AS "technicianName", ${NAME(shop.id, Prisma.sql`x.seller`)} AS "salespersonName",
                 x.cost AS "unitCostMinor"
            FROM (${invoiceLinesSql(shop, range, f)}) x
           ${after ? Prisma.sql`WHERE (x.d, x.src, x.doc_no, x.pos, x.line_id) > (${after.d}::date, ${after.src}, ${after.docNo}, ${after.pos}, ${after.lineId})` : Prisma.empty}
           ORDER BY x.d, x.src, x.doc_no, x.pos, x.line_id
           LIMIT ${CSV_PAGE_SIZE}`);
        await emit(
          page.map((r) => ({
            ...r,
            customerName: r.customerName ?? 'Walk-in',
            ratePercent: r.rateMilliPct / 1000,
            technicianName: r.technicianId ? r.technicianName : '',
            salespersonName: r.salespersonName ?? '',
          })),
        );
        if (page.length < CSV_PAGE_SIZE) break;
        after = page[page.length - 1]!;
      }
    },
  };
}
