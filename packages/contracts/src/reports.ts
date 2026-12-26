import { z } from 'zod';
import { IdParam, IsoDateTime, LocalDate, UserRef } from './common';
import { DeviceType } from './devices';
import { CountryCode, CurrencyCode } from './markets';
import { DEFAULT_REPORT_PRESET, OwedAgeBucket, ReportGroupBy, ReportPreset, TaxGroup, TaxRowKind } from './report-helpers';
import type { ReportCsvColumn } from './report-csv';
import { PaymentMethod } from './sales-helpers';
import { InvoiceLineKind, RefundReason, VoidReason } from './sales';
import { TaxClass } from './tax-engine';
import { CancelReason } from './ticket-presets';

/**
 * Sprint 6 Part A — report contracts (story §1–§8). Twelve fixed reports (F2), each:
 * - `GET /api/reports/:key?…` → JSON (`reports.view`; cost fields only with `inventory.view_cost`, absent otherwise);
 * - `GET /api/reports/:key/export.csv?…` → CSV (`reports.export`; columns in `REPORT_CSV_COLUMNS`).
 * Every response has `meta` (`ReportMeta`), `totals` and `rows`. Money is integer minor units of `meta.currency`.
 * Filters are scoped to the shop: another shop's id returns an empty report, never an error (§8.3.3).
 * Errors: 400 REPORT_RANGE_TOO_LONG / INVALID_DATE_RANGE / VALIDATION_FAILED, 403 FORBIDDEN, 404 REPORT_NOT_FOUND,
 * 413/422 EXPORT_TOO_LARGE (CSV), 429 RATE_LIMITED (CSV), 503 REPORT_TIMEOUT.
 */

export const REPORT_KEYS = [
  'sales',
  'payments',
  'tax',
  'items',
  'staff',
  'refunds',
  'owed',
  'tickets',
  'technicians',
  'inventory-value',
  'low-stock',
  'registers',
] as const;
export const ReportKey = z.enum(REPORT_KEYS);
export type ReportKey = z.infer<typeof ReportKey>;

export const ReportGroup = z.enum(['money', 'repairs', 'stock', 'cash']);
export type ReportGroup = z.infer<typeof ReportGroup>;

export interface ReportInfo {
  key: ReportKey;
  group: ReportGroup;
  title: string;
  /** Web path (RP1.2). */
  path: string;
  /** One-line definition shown under the title and printed (RP1.3). */
  definition: string;
  /** Snapshot reports have no date range (owed, low stock, current inventory value). */
  snapshot: boolean;
  /** Has columns that need `inventory.view_cost`. */
  hasCost: boolean;
}

/** Bump when a definition (what is counted) changes, so exported files can be told apart. */
export const REPORT_DEFINITION_VERSION = 1;

export const REPORTS: Record<ReportKey, ReportInfo> = {
  sales: {
    key: 'sales',
    group: 'money',
    title: 'Sales summary',
    path: '/reports/sales',
    definition: 'Invoices issued in the period, excluding voids, minus credit notes issued in the period. Amounts as charged.',
    snapshot: false,
    hasCost: true,
  },
  payments: {
    key: 'payments',
    group: 'money',
    title: 'Payments by method',
    path: '/reports/payments',
    definition: 'Money that moved in the period. Sales are on the Sales summary.',
    snapshot: false,
    hasCost: false,
  },
  tax: {
    key: 'tax',
    group: 'money',
    title: 'Tax summary',
    path: '/reports/tax',
    definition: 'Tax on invoices issued in the period minus credit notes issued in the period, per tax rate (invoice basis: counted when invoiced, not when paid).',
    snapshot: false,
    hasCost: false,
  },
  items: {
    key: 'items',
    group: 'money',
    title: 'Sales by item',
    path: '/reports/items',
    definition: 'Quantities and net sales per product or service on invoices issued in the period, minus credit notes. Margin on lines with a known cost.',
    snapshot: false,
    hasCost: true,
  },
  staff: {
    key: 'staff',
    group: 'money',
    title: 'Staff sales',
    path: '/reports/staff',
    definition: 'Sales, discounts, refunds, voids and payments per person. Discounts count for the person who checked out, including line discounts set on the ticket earlier.',
    snapshot: false,
    hasCost: false,
  },
  refunds: {
    key: 'refunds',
    group: 'money',
    title: 'Refunds and voids',
    path: '/reports/refunds',
    definition: 'Every credit note and deposit refund issued in the period, and every voided invoice of the period.',
    snapshot: false,
    hasCost: false,
  },
  owed: {
    key: 'owed',
    group: 'money',
    title: 'Money owed',
    path: '/reports/owed',
    definition: 'Invoices with a balance due right now.',
    snapshot: true,
    hasCost: false,
  },
  tickets: {
    key: 'tickets',
    group: 'repairs',
    title: 'Tickets and turnaround',
    path: '/reports/tickets',
    definition: 'Tickets checked in, completed (first ready), collected and cancelled in the period. Turnaround is check-in to first ready, in calendar time. Imported repairs aren\'t counted in check-ins or turnaround.',
    snapshot: false,
    hasCost: false,
  },
  technicians: {
    key: 'technicians',
    group: 'repairs',
    title: 'Technician performance',
    path: '/reports/technicians',
    definition: 'Completed tickets count for who was assigned when the ticket was first ready; repair revenue follows the technician on the invoice line. Imported repairs aren\'t counted in turnaround.',
    snapshot: false,
    hasCost: true,
  },
  'inventory-value': {
    key: 'inventory-value',
    group: 'stock',
    title: 'Inventory value',
    path: '/reports/inventory-value',
    definition: 'Tracked products in stock, valued at average cost and at selling price. As of a past date: from the stock ledger; price is today’s price.',
    snapshot: true,
    hasCost: true,
  },
  'low-stock': {
    key: 'low-stock',
    group: 'stock',
    title: 'Low stock',
    path: '/reports/low-stock',
    definition: 'Active tracked products at or below their reorder point, grouped by preferred supplier.',
    snapshot: true,
    hasCost: true,
  },
  registers: {
    key: 'registers',
    group: 'cash',
    title: 'Register sessions and variance',
    path: '/reports/registers',
    definition: 'Register sessions closed in the period, with expected and counted cash as stored at close.',
    snapshot: false,
    hasCost: false,
  },
};

/**
 * Definition line per report and market (contract ask 11), so the copy lives once (screen, print header, CSV notes).
 * Only the tax summary differs by market today.
 */
export const REPORT_DEFINITIONS: Record<ReportKey, Record<CountryCode, string>> = Object.fromEntries(
  REPORT_KEYS.map((k) => {
    const base = REPORTS[k].definition;
    if (k !== 'tax') return [k, { US: base, GB: base, PK: base }];
    return [
      k,
      {
        US: 'Sales tax on invoices issued in the period minus credit notes issued in the period, per tax rate (counted when invoiced, not when paid).',
        GB: 'VAT on invoices issued in the period minus credit notes issued in the period, per VAT rate (invoice basis). This is not a VAT return.',
        PK: 'Sales tax on invoices issued in the period minus credit notes issued in the period, goods (GST) and services (provincial sales tax) separately.',
      },
    ];
  }),
) as Record<ReportKey, Record<CountryCode, string>>;

/**
 * Extra words the reports hub search matches besides the title and definition (screens §2 "Find": vat, gst, z-report,
 * cogs, margin, dead stock, debtors), so owners find a report by the word their accountant uses.
 */
export const REPORT_SEARCH_KEYWORDS: Record<ReportKey, readonly string[]> = {
  sales: ['revenue', 'turnover', 'takings', 'gross sales', 'net sales', 'discounts', 'margin', 'profit', 'cogs', 'average sale'],
  payments: ['tenders', 'card', 'cash', 'bank', 'deposits', 'payment methods', 'reconcile'],
  tax: ['vat', 'gst', 'sales tax', 'pst', 'provincial', 'vat return', 'output vat', 'tax rate'],
  items: ['products', 'parts', 'services', 'best sellers', 'cogs', 'margin', 'profit', 'categories'],
  staff: ['employees', 'salesperson', 'commission', 'discounts', 'voids'],
  refunds: ['credit notes', 'returns', 'voids', 'refund reasons'],
  owed: ['debtors', 'receivables', 'accounts receivable', 'unpaid', 'balance due', 'aged debt', 'pay later'],
  tickets: ['repairs', 'turnaround', 'repair time', 'completed', 'cancelled', 'warranty'],
  technicians: ['techs', 'repairs', 'warranty returns', 'productivity'],
  'inventory-value': ['stock value', 'stock valuation', 'dead stock', 'slow movers', 'slow moving', 'cogs', 'cost'],
  'low-stock': ['reorder', 'purchase', 'suppliers', 'out of stock'],
  registers: ['z-report', 'x-report', 'z report', 'x report', 'cash drawer', 'till', 'over short', 'variance', 'cash up'],
};

/** Report titles by key (screen spec name). */
export const REPORT_LABELS: Record<ReportKey, string> = Object.fromEntries(REPORT_KEYS.map((k) => [k, REPORTS[k].title])) as Record<ReportKey, string>;

// ---------- Query (RP2, RP3) ----------

/** Line kind filter (RP3.4) and the repairs / retail split of Sales by item (§2.4.4). */
export const ReportSaleChannel = z.enum(['repair', 'retail']);
export type ReportSaleChannel = z.infer<typeof ReportSaleChannel>;

/**
 * Shared query of the dated reports. `from`/`to`: shop-local dates, inclusive. `preset` only labels the view (the API
 * receives the resolved dates, RP2.3). Range checks are NOT in the schema because they have their own codes:
 * call `checkReportRange(from, to)` (400 INVALID_DATE_RANGE / REPORT_RANGE_TOO_LONG).
 */
export const ReportRangeQuery = z.object({
  from: LocalDate,
  to: LocalDate,
  preset: ReportPreset.default(DEFAULT_REPORT_PRESET),
});

export const ReportQuery = ReportRangeQuery.extend({
  groupBy: ReportGroupBy.optional(),
  staffUserId: IdParam.optional(),
  method: PaymentMethod.optional(),
  otherMethodId: IdParam.optional(),
  registerId: IdParam.optional(),
  categoryId: IdParam.optional(),
  lineKind: InvoiceLineKind.optional(),
  channel: ReportSaleChannel.optional(),
});
export type ReportQuery = z.infer<typeof ReportQuery>;

export const SalesReportQuery = ReportRangeQuery.extend({ groupBy: ReportGroupBy.default('day'), registerId: IdParam.optional(), staffUserId: IdParam.optional() });
export type SalesReportQuery = z.infer<typeof SalesReportQuery>;

export const PaymentsReportQuery = ReportRangeQuery.extend({
  groupBy: ReportGroupBy.optional(),
  method: PaymentMethod.optional(),
  otherMethodId: IdParam.optional(),
  registerId: IdParam.optional(),
  staffUserId: IdParam.optional(),
});
export type PaymentsReportQuery = z.infer<typeof PaymentsReportQuery>;

/** Tax summary groups by Day / Month / none (default none, §2.3.6). */
export const TaxReportQuery = ReportRangeQuery.extend({ groupBy: z.enum(['day', 'month']).optional() });
export type TaxReportQuery = z.infer<typeof TaxReportQuery>;

export const ItemsReportSort = z.enum(['net', 'quantity', 'profit']);
export const ItemsReportQuery = ReportRangeQuery.extend({
  by: z.enum(['item', 'category']).default('item'),
  sort: ItemsReportSort.default('net'),
  categoryId: IdParam.optional(),
  lineKind: InvoiceLineKind.optional(),
  channel: ReportSaleChannel.optional(),
  staffUserId: IdParam.optional(),
});
export type ItemsReportQuery = z.infer<typeof ItemsReportQuery>;

export const StaffReportQuery = ReportRangeQuery.extend({ staffUserId: IdParam.optional() });
export type StaffReportQuery = z.infer<typeof StaffReportQuery>;

export const RefundsReportType = z.enum(['refund', 'deposit_refund', 'void']);
export type RefundsReportType = z.infer<typeof RefundsReportType>;
export const RefundsReportQuery = ReportRangeQuery.extend({
  type: RefundsReportType.optional(),
  staffUserId: IdParam.optional(),
  reason: z.string().min(1).max(40).optional(),
  cursor: z.string().min(1).max(500).optional(),
});
export type RefundsReportQuery = z.infer<typeof RefundsReportQuery>;

export const OwedReportQuery = z.object({ q: z.string().trim().max(100).optional(), age: OwedAgeBucket.optional() });
export type OwedReportQuery = z.infer<typeof OwedReportQuery>;

export const TicketsReportQuery = ReportRangeQuery.extend({
  groupBy: ReportGroupBy.default('day'),
  technicianUserId: IdParam.optional(),
  deviceType: DeviceType.optional(),
});
export type TicketsReportQuery = z.infer<typeof TicketsReportQuery>;

export const TechniciansReportQuery = ReportRangeQuery.extend({ technicianUserId: IdParam.optional() });
export type TechniciansReportQuery = z.infer<typeof TechniciansReportQuery>;

export const InventoryValueReportQuery = z.object({
  categoryId: IdParam.optional(),
  includeArchived: z.union([z.boolean(), z.enum(['true', 'false', '1', '0'])]).optional().transform((v) => v === undefined || v === true || v === 'true' || v === '1'),
  /** IR1.4: shop-local date; absent = current. */
  asOf: LocalDate.optional(),
  /** IR1.5 slow movers: not sold in 90 days. */
  notSoldDays: z.coerce.number().int().refine((n) => n === 90, 'Use 90').optional(),
});
export type InventoryValueReportQuery = z.infer<typeof InventoryValueReportQuery>;

export const LowStockReportQuery = z.object({ supplierId: IdParam.optional(), categoryId: IdParam.optional() });
export type LowStockReportQuery = z.infer<typeof LowStockReportQuery>;

export const RegistersReportQuery = ReportRangeQuery.extend({ registerId: IdParam.optional(), closerUserId: IdParam.optional() });
export type RegistersReportQuery = z.infer<typeof RegistersReportQuery>;

export const REPORT_QUERY_SCHEMAS = {
  sales: SalesReportQuery,
  payments: PaymentsReportQuery,
  tax: TaxReportQuery,
  items: ItemsReportQuery,
  staff: StaffReportQuery,
  refunds: RefundsReportQuery,
  owed: OwedReportQuery,
  tickets: TicketsReportQuery,
  technicians: TechniciansReportQuery,
  'inventory-value': InventoryValueReportQuery,
  'low-stock': LowStockReportQuery,
  registers: RegistersReportQuery,
} as const satisfies Record<ReportKey, z.ZodTypeAny>;

// ---------- Meta ----------

export const ReportMeta = z.object({
  key: ReportKey,
  /** null for snapshots. */
  from: LocalDate.nullable(),
  to: LocalDate.nullable(),
  preset: ReportPreset.nullable(),
  /** Inventory value as of a date; Money owed / Low stock: the shop-local date of the snapshot. */
  asOf: LocalDate.nullable(),
  timezone: z.string(),
  currency: CurrencyCode,
  country: CountryCode,
  generatedAt: IsoDateTime,
  /** "Generated … by Sara K." (print, PV1). */
  generatedBy: z.string(),
  /** The filters applied, as sent (ids, codes): for the print header and CSV name; never free text beyond the query. */
  filters: z.record(z.union([z.string(), z.number(), z.boolean()])),
  definitionVersion: z.number().int(),
  /** Cost columns are present (the viewer has `inventory.view_cost`). */
  includesCost: z.boolean(),
  /** 0 = Sunday, 1 = Monday (F5, G13): week buckets and "this week" follow it. */
  weekStartsOn: z.union([z.literal(0), z.literal(1)]),
  /** The market's definition line (`REPORT_DEFINITIONS`). */
  definition: z.string(),
  /** Rows in the full result, and whether `rows` was cut (items top 500, refunds pages). */
  rowCount: z.number().int().min(0),
  truncated: z.boolean(),
});
export type ReportMeta = z.infer<typeof ReportMeta>;

const Int = z.number().int();
const Minor = z.number().int();
const OptMinor = Minor.optional();
const Bp = z.number().int().nullable();

/** "Sara K." with "(inactive)" decided by `active` (RP3.1). */
export const ReportPerson = UserRef;

// ---------- 2.1 Sales summary ----------

export const SalesFigures = z.object({
  invoices: Int,
  grossSalesMinor: Minor,
  discountsMinor: Minor,
  netSalesMinor: Minor,
  taxMinor: Minor,
  totalMinor: Minor,
  refundCount: Int,
  refundNetMinor: Minor,
  refundTaxMinor: Minor,
  refundTotalMinor: Minor,
  netAfterRefundsMinor: Minor,
  totalAfterRefundsMinor: Minor,
  /** With `inventory.view_cost` (F10). */
  cogsMinor: OptMinor,
  grossProfitMinor: OptMinor,
  marginBp: Bp.optional(),
});
export type SalesFigures = z.infer<typeof SalesFigures>;

export const SalesReportRow = SalesFigures.extend({ bucket: LocalDate, bucketFrom: LocalDate, bucketTo: LocalDate });
export type SalesReportRow = z.infer<typeof SalesReportRow>;

export const SalesReportResponse = z.object({
  meta: ReportMeta,
  totals: SalesFigures.extend({ averageSaleMinor: Minor.nullable() }),
  rows: z.array(SalesReportRow),
  /** With cost: lines without a cost left out of COGS ("Cost unknown: 3 lines, $45.00 net"). */
  costUnknown: z.object({ lines: Int, netMinor: Minor }).optional(),
});
export type SalesReportResponse = z.infer<typeof SalesReportResponse>;

// ---------- 2.2 Payments by method ----------

export const PaymentsFigures = z.object({
  salesMinor: Minor,
  depositsMinor: Minor,
  /** Negative (money out). */
  refundedMinor: Minor,
  depositsReturnedMinor: Minor,
  netMinor: Minor,
  /** Cash only (memo columns). */
  roundingMinor: Minor.nullable(),
  changeGivenMinor: Minor.nullable(),
  count: Int,
});
export const PaymentsReportRow = PaymentsFigures.extend({
  method: PaymentMethod,
  otherMethodId: z.string().nullable(),
  /** Current label of an Other method (snapshot label of the latest payment when switched off). */
  methodLabel: z.string(),
  /** Present when grouped by day/week/month. */
  bucket: LocalDate.nullable(),
});
export type PaymentsReportRow = z.infer<typeof PaymentsReportRow>;
export const PaymentsReportResponse = z.object({
  meta: ReportMeta,
  totals: PaymentsFigures,
  rows: z.array(PaymentsReportRow),
  memo: z.object({ depositsAppliedMinor: Minor }),
});
export type PaymentsReportResponse = z.infer<typeof PaymentsReportResponse>;

// ---------- 2.3 Tax summary ----------

export const TaxReportRow = z.object({
  group: TaxGroup,
  kind: TaxRowKind,
  taxClass: TaxClass,
  /** Snapshot rate name ("NY combined 8.875 %"); "Exempt" for exempt lines. */
  rateName: z.string(),
  rateMilliPct: Int,
  bucket: LocalDate.nullable(),
  taxableNetMinor: Minor,
  taxMinor: Minor,
  /** The snapshot rate still matches a current, active rate; false shows "(no longer used)" (G23). */
  isCurrentRate: z.boolean().optional(),
});
export type TaxReportRow = z.infer<typeof TaxReportRow>;
export const TaxReportResponse = z.object({
  meta: ReportMeta,
  /** Documents behind the totals, for the "Reconciles with N invoices and M credit notes" line (G24). */
  totals: z.object({ netMinor: Minor, taxMinor: Minor, invoiceCount: Int, creditNoteCount: Int }),
  groups: z.array(z.object({ group: TaxGroup, label: z.string(), netMinor: Minor, taxMinor: Minor })),
  rows: z.array(TaxReportRow),
  /** UK: "This is not a VAT return…" (UK_TAX_SUMMARY_NOTE); null elsewhere. */
  note: z.string().nullable(),
});
export type TaxReportResponse = z.infer<typeof TaxReportResponse>;

// ---------- 2.4 Sales by item ----------

export const ItemsReportRow = z.object({
  /** productId / serviceId / "custom" / categoryId / "none". */
  key: z.string(),
  productId: z.string().nullable(),
  serviceId: z.string().nullable(),
  kind: InvoiceLineKind.nullable(),
  /** Product or service name; "Custom lines"; category name or "No category". */
  name: z.string(),
  sku: z.string().nullable(),
  categoryId: z.string().nullable(),
  categoryName: z.string().nullable(),
  quantitySold: Int,
  quantityRefunded: Int,
  netSalesMinor: Minor,
  cogsMinor: OptMinor,
  grossProfitMinor: OptMinor,
  marginBp: Bp.optional(),
});
export type ItemsReportRow = z.infer<typeof ItemsReportRow>;
export const ItemsReportResponse = z.object({
  meta: ReportMeta,
  totals: z.object({ quantitySold: Int, quantityRefunded: Int, netSalesMinor: Minor, cogsMinor: OptMinor, grossProfitMinor: OptMinor, marginBp: Bp.optional() }),
  rows: z.array(ItemsReportRow),
  /** Top 500 on screen (§2.4.5): `meta.rowCount` is the full count, `meta.truncated` set when cut. */
  costUnknown: z.object({ lines: Int, netMinor: Minor }).optional(),
  /** Warranty lines' cost (with cost, §2.4.3). */
  warrantyCostMinor: OptMinor,
});
export type ItemsReportResponse = z.infer<typeof ItemsReportResponse>;

// ---------- 2.5 Staff sales ----------

export const StaffFigures = z.object({
  invoices: Int,
  netSalesMinor: Minor,
  discountsMinor: Minor,
  discountBp: Bp,
  refundsCount: Int,
  refundsMinor: Minor,
  voidsCount: Int,
  voidsMinor: Minor,
  paymentsCount: Int,
  paymentsMinor: Minor,
});
export const StaffReportRow = StaffFigures.extend({ person: ReportPerson });
export type StaffReportRow = z.infer<typeof StaffReportRow>;
export const StaffReportResponse = z.object({ meta: ReportMeta, totals: StaffFigures, rows: z.array(StaffReportRow) });
export type StaffReportResponse = z.infer<typeof StaffReportResponse>;

// ---------- 2.6 Refunds and voids ----------

export const RefundsReportRow = z.object({
  type: RefundsReportType,
  /** Refund id or voided invoice id. */
  id: z.string(),
  businessDate: LocalDate,
  /** "CN-00007" / "Deposit refund" / "INV-00042 VOID". */
  documentLabel: z.string(),
  invoiceId: z.string().nullable(),
  invoiceNumberDisplay: z.string().nullable(),
  ticketId: z.string().nullable(),
  /** Bill-to snapshot or "Walk-in". */
  customerName: z.string(),
  reason: z.union([RefundReason, VoidReason, CancelReason, z.string()]),
  /** First 80 characters. */
  note: z.string().nullable(),
  amountMinor: Minor,
  moneyOut: z.array(z.object({ method: PaymentMethod, methodLabel: z.string(), amountMinor: Minor })),
  restockedUnits: Int,
  user: ReportPerson.nullable(),
});
export type RefundsReportRow = z.infer<typeof RefundsReportRow>;
export const RefundsReportResponse = z.object({
  meta: ReportMeta,
  totals: z.object({
    count: Int,
    amountMinor: Minor,
    byType: z.array(z.object({ type: RefundsReportType, count: Int, amountMinor: Minor })),
    byReason: z.array(z.object({ reason: z.string(), count: Int, amountMinor: Minor })),
  }),
  rows: z.array(RefundsReportRow),
  nextCursor: z.string().nullable(),
});
export type RefundsReportResponse = z.infer<typeof RefundsReportResponse>;

// ---------- 2.7 Money owed ----------

export const OwedReportRow = z.object({
  invoiceId: z.string(),
  numberDisplay: z.string(),
  issueDate: LocalDate,
  customerId: z.string().nullable(),
  customerName: z.string(),
  totalMinor: Minor,
  paidMinor: Minor,
  balanceDueMinor: Minor,
  daysOutstanding: Int,
  ageBucket: OwedAgeBucket,
  unpaidReason: z.string().nullable(),
});
export type OwedReportRow = z.infer<typeof OwedReportRow>;
export const OwedReportResponse = z.object({
  meta: ReportMeta,
  totals: z.object({ count: Int, balanceDueMinor: Minor, totalMinor: Minor, paidMinor: Minor }),
  buckets: z.array(z.object({ bucket: OwedAgeBucket, count: Int, balanceDueMinor: Minor })),
  rows: z.array(OwedReportRow),
});
export type OwedReportResponse = z.infer<typeof OwedReportResponse>;

// ---------- 3.1 Tickets and turnaround ----------

export const TicketCountsFigures = z.object({ checkedIn: Int, completed: Int, collected: Int, cancelled: Int, warranty: Int });
export const TurnaroundFigures = z.object({ count: Int, medianHours: z.number().nullable(), p90Hours: z.number().nullable() });

export const TicketsReportResponse = z.object({
  meta: ReportMeta,
  totals: TicketCountsFigures,
  rows: z.array(TicketCountsFigures.extend({ bucket: LocalDate, bucketFrom: LocalDate, bucketTo: LocalDate })),
  cancelledByReason: z.array(z.object({ reason: CancelReason.nullable(), count: Int })),
  turnaround: TurnaroundFigures,
  /** First ready → collected, tickets collected in the period. */
  waitingForPickup: z.object({ count: Int, medianHours: z.number().nullable() }),
  /** First ready → invoice issued, invoiced tickets in the period. */
  timeToPay: z.object({ count: Int, medianHours: z.number().nullable() }),
  byDeviceType: z.array(z.object({ deviceType: DeviceType, completed: Int, medianHours: z.number().nullable() })),
  /** Top 10 brands + "Other". */
  byBrand: z.array(z.object({ brand: z.string(), completed: Int, medianHours: z.number().nullable() })),
  /** Snapshot, not the period. */
  openNow: z.array(
    z.object({
      statusId: z.string(),
      name: z.string(),
      category: z.string(),
      count: Int,
      oldest: z.object({ ticketId: z.string(), numberLabel: z.string(), since: IsoDateTime }).nullable(),
    }),
  ),
  /** Cut item 3: median hours in each status, from status changes that left it in the period. */
  timeInStatus: z.array(z.object({ statusId: z.string(), name: z.string(), transitions: Int, medianHours: z.number().nullable() })).optional(),
});
export type TicketsReportResponse = z.infer<typeof TicketsReportResponse>;

// ---------- 3.2 Technician performance ----------

export const TechnicianFigures = z.object({
  completed: Int,
  medianTurnaroundHours: z.number().nullable(),
  repairRevenueMinor: Minor,
  partsCostMinor: OptMinor,
  grossProfitMinor: OptMinor,
  warrantyReturns: Int,
  /** returns ÷ completed in the same period ("approximate"). */
  warrantyRateBp: Bp,
  warrantyCostMinor: OptMinor,
  openNow: Int,
  overdue: Int,
});
/** `unassigned` marks the row of tickets with no assignee when first ready (`person` null). */
export const TechnicianReportRow = TechnicianFigures.extend({ person: ReportPerson.nullable(), unassigned: z.boolean() });
export type TechnicianReportRow = z.infer<typeof TechnicianReportRow>;
export const TechniciansReportResponse = z.object({ meta: ReportMeta, totals: TechnicianFigures, rows: z.array(TechnicianReportRow) });
export type TechniciansReportResponse = z.infer<typeof TechniciansReportResponse>;

// ---------- 4.1 Inventory value ----------

export const InventoryValueRow = z.object({
  productId: z.string(),
  sku: z.string().nullable(),
  name: z.string(),
  categoryId: z.string().nullable(),
  categoryName: z.string().nullable(),
  archived: z.boolean(),
  onHand: Int,
  avgCostMinor: Minor.nullable().optional(),
  valueAtCostMinor: Minor.nullable().optional(),
  /** On hand × today's price, as entered (incl. VAT for inclusive shops). */
  valueAtPriceMinor: Minor,
  lastSoldAt: IsoDateTime.nullable(),
});
export type InventoryValueRow = z.infer<typeof InventoryValueRow>;
const InventoryTotals = z.object({ products: Int, units: Int, valueAtCostMinor: OptMinor, valueAtPriceMinor: Minor });
export const InventoryValueReportResponse = z.object({
  meta: ReportMeta,
  totals: InventoryTotals,
  byCategory: z.array(InventoryTotals.extend({ categoryId: z.string().nullable(), categoryName: z.string() })),
  rows: z.array(InventoryValueRow),
  /** "Stock below zero: count these" (add 0 to value). */
  negative: z.array(InventoryValueRow),
  /** With cost: products whose cost is unknown (add 0 to value at cost). */
  costUnknown: z.object({ products: Int }).optional(),
  /** Price is today's price (as of a past date, IR1.4). */
  priceIsToday: z.boolean(),
});
export type InventoryValueReportResponse = z.infer<typeof InventoryValueReportResponse>;

// ---------- 4.2 Low stock ----------

export const LowStockReportRow = z.object({
  productId: z.string(),
  sku: z.string().nullable(),
  name: z.string(),
  categoryName: z.string().nullable(),
  onHand: Int,
  /** Sprint 7 (BF4): null for a negative product without a reorder point (the "Below zero" group). */
  reorderPoint: Int.nullable(),
  onOrder: Int,
  /** `suggestReorderQty` (the Sprint 4 rule); 0 when `covered`. */
  suggestedOrder: Int,
  /** Sprint 7 (BF4): open POs already bring it above the reorder point ("Covered by open POs"). */
  covered: z.boolean().optional(),
  supplierSku: z.string().nullable(),
  lastCostMinor: Minor.nullable().optional(),
  orderValueMinor: Minor.nullable().optional(),
});
export type LowStockReportRow = z.infer<typeof LowStockReportRow>;
export const LowStockReportResponse = z.object({
  meta: ReportMeta,
  totals: z.object({ products: Int, suggestedUnits: Int, orderValueMinor: OptMinor }),
  /**
   * Grouped by preferred supplier; no supplier after them (`supplierId` null); Sprint 7 (BF4): negative products
   * without a reorder point last, in one group with `belowZero: true` ("Below zero").
   */
  groups: z.array(
    z.object({ supplierId: z.string().nullable(), supplierName: z.string().nullable(), belowZero: z.literal(true).optional(), rows: z.array(LowStockReportRow) }),
  ),
});
export type LowStockReportResponse = z.infer<typeof LowStockReportResponse>;

// ---------- 5 Register sessions ----------

export const RegisterSessionReportRow = z.object({
  sessionId: z.string(),
  registerId: z.string(),
  registerName: z.string(),
  number: Int,
  openedBy: ReportPerson,
  openedAt: IsoDateTime,
  closedBy: ReportPerson.nullable(),
  closedAt: IsoDateTime.nullable(),
  /** Shop-local date of closedAt (the period filter). */
  closedDate: LocalDate.nullable(),
  expectedCashMinor: Minor.nullable(),
  countedCashMinor: Minor.nullable(),
  overShortMinor: Minor.nullable(),
  beyondThreshold: z.boolean(),
  openingVarianceMinor: Minor.nullable(),
  closeNote: z.string().nullable(),
  notesCount: Int,
  cardTerminalDifferenceMinor: Minor.nullable(),
});
export type RegisterSessionReportRow = z.infer<typeof RegisterSessionReportRow>;
export const RegistersReportResponse = z.object({
  meta: ReportMeta,
  thresholdMinor: Minor,
  totals: z.object({ sessions: Int, overMinor: Minor, shortMinor: Minor, netMinor: Minor, beyondThreshold: Int }),
  byCloser: z.array(z.object({ person: ReportPerson, sessions: Int, netMinor: Minor, beyondThreshold: Int })),
  /** Listed above the table; not in the totals. */
  openSessions: z.array(z.object({ sessionId: z.string(), registerName: z.string(), openedAt: IsoDateTime, openedBy: ReportPerson })),
  rows: z.array(RegisterSessionReportRow),
});
export type RegistersReportResponse = z.infer<typeof RegistersReportResponse>;

export const REPORT_RESPONSE_SCHEMAS = {
  sales: SalesReportResponse,
  payments: PaymentsReportResponse,
  tax: TaxReportResponse,
  items: ItemsReportResponse,
  staff: StaffReportResponse,
  refunds: RefundsReportResponse,
  owed: OwedReportResponse,
  tickets: TicketsReportResponse,
  technicians: TechniciansReportResponse,
  'inventory-value': InventoryValueReportResponse,
  'low-stock': LowStockReportResponse,
  registers: RegistersReportResponse,
} as const satisfies Record<ReportKey, z.ZodTypeAny>;

export const REPORTS_PATHS = {
  report: (key: ReportKey) => `/api/reports/${key}`,
  export: (key: ReportKey) => `/api/reports/${key}/export.csv`,
  /** Cut item 4: invoice-line detail export from the Sales summary. */
  invoiceLinesExport: '/api/reports/sales/invoice-lines.csv',
} as const;

/**
 * CSV stream contract (G4, G5): the file ALWAYS ends with the "Total" row, or — when the stream is aborted (timeout or
 * error after headers were sent) — with this marker line, so the web can tell a cut file from a complete one by its
 * last line. Export 429 carries `Retry-After` (seconds).
 */
export const CSV_TRUNCATION_MARKER = '# The export stopped before the end. Try a shorter period.';
export const CSV_TOTAL_LABEL = 'Total';

// ---------- CSV columns (§7; rows are flattened before writing: person → personName, etc.) ----------

const col = (key: string, header: string, type: ReportCsvColumn['type'], cost = false): ReportCsvColumn => (cost ? { key, header, type, cost } : { key, header, type });

const SALES_FIGURE_COLUMNS: ReportCsvColumn[] = [
  col('invoices', 'Invoices', 'int'),
  col('grossSalesMinor', 'Gross sales', 'money'),
  col('discountsMinor', 'Discounts', 'money'),
  col('netSalesMinor', 'Net sales excl. tax', 'money'),
  col('taxMinor', 'Tax', 'money'),
  col('totalMinor', 'Total incl. tax', 'money'),
  col('refundCount', 'Refunds', 'int'),
  col('refundNetMinor', 'Refunds net', 'money'),
  col('refundTaxMinor', 'Refunds tax', 'money'),
  col('refundTotalMinor', 'Refunds total', 'money'),
  col('netAfterRefundsMinor', 'Net after refunds', 'money'),
  col('totalAfterRefundsMinor', 'Total after refunds', 'money'),
  col('cogsMinor', 'COGS', 'money', true),
  col('grossProfitMinor', 'Gross profit', 'money', true),
  col('marginBp', 'Margin %', 'bp', true),
];

/**
 * Columns of each report's CSV, in order. The first column holds "Total" on the totals row. Rows with a person carry
 * `personName` ("Sara K. (inactive)"); nested arrays (moneyOut) are flattened to text by the API.
 */
export const REPORT_CSV_COLUMNS: Record<ReportKey, readonly ReportCsvColumn[]> = {
  sales: [col('bucket', 'Period', 'date'), ...SALES_FIGURE_COLUMNS],
  payments: [
    col('bucket', 'Date', 'date'),
    col('methodLabel', 'Method', 'text'),
    col('salesMinor', 'Sales payments', 'money'),
    col('depositsMinor', 'Deposits taken', 'money'),
    col('refundedMinor', 'Refunded', 'money'),
    col('depositsReturnedMinor', 'Deposits returned', 'money'),
    col('netMinor', 'Net', 'money'),
    col('roundingMinor', 'Cash rounding', 'money'),
    col('changeGivenMinor', 'Change given', 'money'),
  ],
  tax: [
    col('groupLabel', 'Group', 'text'),
    col('bucket', 'Period', 'date'),
    col('rateName', 'Tax rate', 'text'),
    col('ratePercent', 'Rate %', 'decimal'),
    col('taxableNetMinor', 'Taxable net', 'money'),
    col('taxMinor', 'Tax', 'money'),
  ],
  items: [
    col('name', 'Item', 'text'),
    col('kind', 'Kind', 'text'),
    col('sku', 'SKU', 'text'),
    col('categoryName', 'Category', 'text'),
    col('quantitySold', 'Quantity sold', 'int'),
    col('quantityRefunded', 'Quantity refunded', 'int'),
    col('netSalesMinor', 'Net sales', 'money'),
    col('cogsMinor', 'COGS', 'money', true),
    col('grossProfitMinor', 'Gross profit', 'money', true),
    col('marginBp', 'Margin %', 'bp', true),
  ],
  staff: [
    col('personName', 'Salesperson', 'text'),
    col('invoices', 'Invoices', 'int'),
    col('netSalesMinor', 'Net sales', 'money'),
    col('discountsMinor', 'Discounts given', 'money'),
    col('discountBp', 'Discount %', 'bp'),
    col('refundsCount', 'Refunds issued', 'int'),
    col('refundsMinor', 'Refunds total', 'money'),
    col('voidsCount', 'Voids', 'int'),
    col('voidsMinor', 'Voids total', 'money'),
    col('paymentsCount', 'Payments taken', 'int'),
    col('paymentsMinor', 'Payments total', 'money'),
  ],
  refunds: [
    col('businessDate', 'Date', 'date'),
    col('typeLabel', 'Type', 'text'),
    col('documentLabel', 'Document', 'text'),
    col('invoiceNumberDisplay', 'Original invoice', 'text'),
    col('customerName', 'Customer', 'text'),
    col('reasonLabel', 'Reason', 'text'),
    col('note', 'Note', 'text'),
    col('amountMinor', 'Amount', 'money'),
    col('moneyOutText', 'Money out', 'text'),
    col('restockedUnits', 'Restocked units', 'int'),
    col('personName', 'User', 'text'),
  ],
  owed: [
    col('numberDisplay', 'Invoice', 'text'),
    col('issueDate', 'Issue date', 'date'),
    col('customerName', 'Customer', 'text'),
    col('totalMinor', 'Total', 'money'),
    col('paidMinor', 'Paid', 'money'),
    col('balanceDueMinor', 'Balance due', 'money'),
    col('daysOutstanding', 'Days outstanding', 'int'),
    col('unpaidReason', 'Unpaid reason', 'text'),
  ],
  tickets: [
    col('bucket', 'Period', 'date'),
    col('checkedIn', 'Checked in', 'int'),
    col('completed', 'Completed', 'int'),
    col('collected', 'Collected', 'int'),
    col('cancelled', 'Cancelled', 'int'),
    col('warranty', 'Warranty', 'int'),
  ],
  technicians: [
    col('personName', 'Technician', 'text'),
    col('completed', 'Completed', 'int'),
    col('medianTurnaroundHours', 'Median turnaround (hours)', 'decimal'),
    col('repairRevenueMinor', 'Repair revenue', 'money'),
    col('partsCostMinor', 'Parts cost', 'money', true),
    col('grossProfitMinor', 'Gross profit', 'money', true),
    col('warrantyReturns', 'Warranty returns', 'int'),
    col('warrantyRateBp', 'Warranty return rate %', 'bp'),
    col('warrantyCostMinor', 'Warranty cost', 'money', true),
    col('openNow', 'Open now', 'int'),
    col('overdue', 'Overdue', 'int'),
  ],
  'inventory-value': [
    col('sku', 'SKU', 'text'),
    col('name', 'Product', 'text'),
    col('categoryName', 'Category', 'text'),
    col('archivedLabel', 'Archived', 'text'),
    col('onHand', 'On hand', 'int'),
    col('avgCostMinor', 'Average cost', 'money', true),
    col('valueAtCostMinor', 'Value at cost', 'money', true),
    col('valueAtPriceMinor', 'Value at price', 'money'),
    col('lastSoldAt', 'Last sold', 'datetime'),
  ],
  'low-stock': [
    col('supplierName', 'Supplier', 'text'),
    col('sku', 'SKU', 'text'),
    col('name', 'Product', 'text'),
    col('categoryName', 'Category', 'text'),
    col('onHand', 'On hand', 'int'),
    col('reorderPoint', 'Reorder point', 'int'),
    col('onOrder', 'On order', 'int'),
    col('suggestedOrder', 'Suggested order', 'int'),
    col('supplierSku', 'Supplier SKU', 'text'),
    col('lastCostMinor', 'Last cost', 'money', true),
    col('orderValueMinor', 'Order value', 'money', true),
  ],
  registers: [
    col('registerName', 'Register', 'text'),
    col('number', 'Session', 'int'),
    col('openedByName', 'Opened by', 'text'),
    col('openedAt', 'Opened at', 'datetime'),
    col('closedByName', 'Closed by', 'text'),
    col('closedAt', 'Closed at', 'datetime'),
    col('expectedCashMinor', 'Expected', 'money'),
    col('countedCashMinor', 'Counted', 'money'),
    col('overShortMinor', 'Over/short', 'money'),
    col('openingVarianceMinor', 'Opening variance', 'money'),
    col('cardTerminalDifferenceMinor', 'Card terminal difference', 'money'),
    col('notesCount', 'Notes', 'int'),
    col('closeNote', 'Close note', 'text'),
  ],
};

/** Cut item 4: one row per invoice line, credit-note lines as negative rows (§7.6). */
export const INVOICE_LINES_CSV_COLUMNS: readonly ReportCsvColumn[] = [
  col('numberDisplay', 'Document', 'text'),
  col('businessDate', 'Date', 'date'),
  col('customerName', 'Customer', 'text'),
  col('kind', 'Kind', 'text'),
  col('description', 'Description', 'text'),
  col('sku', 'SKU', 'text'),
  col('quantity', 'Quantity', 'int'),
  col('unitPriceMinor', 'Unit price', 'money'),
  col('discountMinor', 'Discount', 'money'),
  col('netMinor', 'Net', 'money'),
  col('taxRateName', 'Tax rate', 'text'),
  col('ratePercent', 'Rate %', 'decimal'),
  col('taxMinor', 'Tax', 'money'),
  col('totalMinor', 'Total', 'money'),
  col('technicianName', 'Technician', 'text'),
  col('salespersonName', 'Salesperson', 'text'),
  col('unitCostMinor', 'Unit cost', 'money', true),
];

/** "Sara K." / "Sara K. (inactive)" (RP3.1). */
export function reportPersonLabel(p: { name: string; active: boolean } | null, fallback = 'Unassigned'): string {
  if (!p) return fallback;
  return p.active ? p.name : `${p.name} (inactive)`;
}
