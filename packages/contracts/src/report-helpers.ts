import { z } from 'zod';
import { suggestReorderQty } from './inventory-helpers';
import { addCalendarDays, localDateInZone, weekdayOf, zonedTimeToUtc } from './due-dates';
import type { CountryCode } from './markets';
import type { TaxClass } from './tax-engine';

/**
 * Sprint 6 Part A — report helpers (story §1–§8, decisions F4–F17). Pure functions, no I/O; unit-tested in
 * `report-helpers.test.ts`. Reports add up STORED amounts in SQL; these helpers only work out dates, buckets, ratios,
 * the counting rules (as a reference implementation that reconciliation tests compare the SQL with) and formatting.
 */

// ---------- Limits (F4, F12, F14) ----------

export const REPORT_MAX_RANGE_DAYS = 366;
export const EXPORT_MAX_ROWS = 100_000;
/** `statement_timeout` inside the report transaction (F12) and for CSV streams. */
export const REPORT_STATEMENT_TIMEOUT_MS = 10_000;
export const EXPORT_STATEMENT_TIMEOUT_MS = 30_000;
/** 30 exports per user per hour (§7.5). */
export const EXPORT_RATE_LIMIT = { max: 30, windowSeconds: 3600 } as const;
/** Sales by item shows the top 500 rows on screen (§2.4.5). */
export const ITEMS_REPORT_SCREEN_LIMIT = 500;
/** Refunds and voids: 50 per page (§2.6.4). */
export const REFUNDS_REPORT_PAGE_SIZE = 50;
/** Dashboard "Waiting for pickup over 3 days" (§P1.2). */
export const WAITING_FOR_PICKUP_DAYS = 3;
export const WAITING_FOR_PICKUP_LIST_SIZE = 5;
/** Technician/brand breakdowns: top 10 + Other (§3.1.4). */
export const REPORT_TOP_BRANDS = 10;
/** Report SQL budget per request (§8.2.2) and the dashboard's (§P1.5). */
export const REPORT_MAX_STATEMENTS = 5;
export const DASHBOARD_MAX_STATEMENTS = 8;

// ---------- Dates (F5, RP2) ----------

/** 0 = Sunday, 1 = Monday. */
export type WeekStart = 0 | 1;

/**
 * F5: weeks start on Sunday in the US and on Monday in GB and PK. Accepts a country code or the shop locale
 * ("en-US" → Sunday; "en-GB" — which PK shops also use — → Monday).
 */
export function weekStartsOn(localeOrCountry: string): WeekStart {
  const v = localeOrCountry.trim();
  if (v === 'US' || /^en-US$/i.test(v)) return 0;
  return 1;
}

/** `last_7_days` is internal (dashboard Cash variance link, G15): accepted everywhere, not offered in the Period list. */
export const ReportPreset = z.enum(['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'last_7_days', 'last_30_days', 'this_year', 'custom']);
export type ReportPreset = z.infer<typeof ReportPreset>;
export const DEFAULT_REPORT_PRESET: ReportPreset = 'this_month';

export const REPORT_PRESET_LABELS: Record<ReportPreset, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  this_week: 'This week',
  last_week: 'Last week',
  this_month: 'This month',
  last_month: 'Last month',
  last_7_days: 'Last 7 days',
  last_30_days: 'Last 30 days',
  this_year: 'This year',
  custom: 'Custom',
};

/** Presets in the Period selector, in order (RP2.2). */
export const REPORT_PERIOD_OPTIONS: readonly ReportPreset[] = ['today', 'yesterday', 'this_week', 'last_week', 'this_month', 'last_month', 'last_30_days', 'this_year', 'custom'];

export interface LocalRange {
  from: string;
  to: string;
}

/** "Today" in the shop's timezone (RP2.2). */
export function reportToday(now: Date, timeZone: string): string {
  return localDateInZone(now, timeZone);
}

/** First day of the week containing `date`. */
export function startOfWeek(date: string, ws: WeekStart): string {
  const back = (weekdayOf(date) - ws + 7) % 7;
  return addCalendarDays(date, -back);
}

export function startOfMonth(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

export function endOfMonth(date: string): string {
  const [y, m] = date.split('-').map(Number) as [number, number];
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
  return addCalendarDays(next, -1);
}

/**
 * RP2.3: the date range of a preset, from the shop-local today. Ranges are inclusive. "This week/month/year" end
 * today (not at the end of the period), so the totals never include the future. `custom` needs `custom`.
 */
export function resolveReportRange(preset: ReportPreset, todayLocal: string, ws: WeekStart, custom?: LocalRange): LocalRange {
  switch (preset) {
    case 'today':
      return { from: todayLocal, to: todayLocal };
    case 'yesterday': {
      const y = addCalendarDays(todayLocal, -1);
      return { from: y, to: y };
    }
    case 'this_week':
      return { from: startOfWeek(todayLocal, ws), to: todayLocal };
    case 'last_week': {
      const from = addCalendarDays(startOfWeek(todayLocal, ws), -7);
      return { from, to: addCalendarDays(from, 6) };
    }
    case 'this_month':
      return { from: startOfMonth(todayLocal), to: todayLocal };
    case 'last_month': {
      const to = addCalendarDays(startOfMonth(todayLocal), -1);
      return { from: startOfMonth(to), to };
    }
    case 'last_7_days':
      return { from: addCalendarDays(todayLocal, -6), to: todayLocal };
    case 'last_30_days':
      return { from: addCalendarDays(todayLocal, -29), to: todayLocal };
    case 'this_year':
      return { from: `${todayLocal.slice(0, 4)}-01-01`, to: todayLocal };
    case 'custom':
      if (!custom) throw new Error('resolveReportRange: custom needs from/to');
      return custom;
  }
}

/** Inclusive day count. */
export function rangeDays(r: LocalRange): number {
  return Math.round((Date.parse(`${r.to}T00:00:00Z`) - Date.parse(`${r.from}T00:00:00Z`)) / 86_400_000) + 1;
}

/** RP2.4: `INVALID_DATE_RANGE` when `to` < `from`, `REPORT_RANGE_TOO_LONG` beyond 366 days, else null. */
export function checkReportRange(from: string, to: string): 'INVALID_DATE_RANGE' | 'REPORT_RANGE_TOO_LONG' | null {
  if (to < from) return 'INVALID_DATE_RANGE';
  if (rangeDays({ from, to }) > REPORT_MAX_RANGE_DAYS) return 'REPORT_RANGE_TOO_LONG';
  return null;
}

/**
 * F6: the UTC instants of a shop-local date range, for reports on timestamps (tickets, stock, register `closedAt`):
 * `start` = local midnight of `from`, `endExclusive` = local midnight after `to`. Query `ts >= start AND ts < end`.
 */
export function localRangeToUtc(r: LocalRange, timeZone: string): { start: Date; endExclusive: Date } {
  return { start: zonedTimeToUtc(r.from, '00:00', timeZone), endExclusive: zonedTimeToUtc(addCalendarDays(r.to, 1), '00:00', timeZone) };
}

/** "This month: 1–24 Dec 2026" style label (the web formats; this gives the parts). */
export function presetLabel(preset: ReportPreset): string {
  return REPORT_PRESET_LABELS[preset];
}

// ---------- Buckets (RP2.5) ----------

export const ReportGroupBy = z.enum(['day', 'week', 'month']);
export type ReportGroupBy = z.infer<typeof ReportGroupBy>;

/**
 * The bucket a shop-local date falls in, as its first day. In SQL, Postgres `date_trunc('week', d)` starts on Monday;
 * for US (Sunday) weeks use `d - extract(dow from d)::int`, for Monday weeks `d - ((extract(dow from d)::int + 6) % 7)`.
 */
export function bucketStart(date: string, groupBy: ReportGroupBy, ws: WeekStart): string {
  if (groupBy === 'day') return date;
  if (groupBy === 'week') return startOfWeek(date, ws);
  return startOfMonth(date);
}

/**
 * Every bucket of a range, in order, clipped to the range (a week that starts before `from` starts at `from` in
 * `from`/`to`, but keeps its true `key`). Reports return every bucket, including empty ones, so charts and CSVs have
 * no gaps.
 */
export function listBuckets(r: LocalRange, groupBy: ReportGroupBy, ws: WeekStart): { key: string; from: string; to: string }[] {
  const out: { key: string; from: string; to: string }[] = [];
  let key = bucketStart(r.from, groupBy, ws);
  while (key <= r.to) {
    const next = groupBy === 'day' ? addCalendarDays(key, 1) : groupBy === 'week' ? addCalendarDays(key, 7) : addCalendarDays(endOfMonth(key), 1);
    const last = addCalendarDays(next, -1);
    out.push({ key, from: key < r.from ? r.from : key, to: last > r.to ? r.to : last });
    key = next;
  }
  return out;
}


// ---------- Ratios and durations ----------

/** Margin in basis points (gross profit ÷ net), rounded half away from zero; null when net is 0. */
export function marginBp(netMinor: number, cogsMinor: number): number | null {
  if (netMinor === 0) return null;
  return roundHalfAway(((netMinor - cogsMinor) * 10_000) / netMinor);
}

/** Margin as a percentage with one decimal (12.5), null when net is 0 (screen spec helper name). */
export function marginPct(netMinor: number, cogsMinor: number): number | null {
  const bp = marginBp(netMinor, cogsMinor);
  return bp === null ? null : Math.round(bp / 10) / 10;
}

/** Share in basis points (`part ÷ whole`); null when `whole` is 0. Used for discount % of gross and warranty rate. */
export function ratioBp(part: number, whole: number): number | null {
  if (whole === 0) return null;
  return roundHalfAway((part * 10_000) / whole);
}

function roundHalfAway(x: number): number {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

/** "12.5 %" from basis points; "—" for null. */
export function formatBp(bp: number | null): string {
  if (bp === null) return '—';
  return `${(bp / 100).toFixed(1)} %`;
}

/** Hours between two instants (calendar time, F13). */
export function hoursBetween(from: Date, to: Date): number {
  return (to.getTime() - from.getTime()) / 3_600_000;
}

/** TR1.2 (the screen spec's `formatDuration`; that name is the timesheet minutes formatter): "2.4 days" from one day on (one decimal), "5 h" under a day, "< 1 h" under an hour, "—" for null. */
export function formatTurnaround(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return '—';
  if (hours < 1) return '< 1 h';
  if (hours < 24) return `${Math.round(hours)} h`;
  const d = Math.round((hours / 24) * 10) / 10;
  return `${d.toFixed(1)} ${d === 1 ? 'day' : 'days'}`;
}

/**
 * Postgres `percentile_cont(p) WITHIN GROUP (ORDER BY x)`: linear interpolation between the closest ranks. The SQL
 * computes medians and the 90th percentile (§3.1.8); this mirror is for hand-computed test fixtures.
 */
export function percentileCont(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const rank = p * (s.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return s[lo]! + (s[hi]! - s[lo]!) * (rank - lo);
}

export const median = (values: readonly number[]) => percentileCont(values, 0.5);

/** Money owed age buckets (SR7.2). */
export const OwedAgeBucket = z.enum(['0_30', '31_60', '61_90', 'over_90']);
export type OwedAgeBucket = z.infer<typeof OwedAgeBucket>;
export const OWED_AGE_BUCKET_LABELS: Record<OwedAgeBucket, string> = { '0_30': '0–30 days', '31_60': '31–60 days', '61_90': '61–90 days', over_90: 'Over 90 days' };

/** Days outstanding = shop-local today − issue date (0 on the issue day). */
export function daysOutstanding(issueDate: string, todayLocal: string): number {
  return Math.max(0, rangeDays({ from: issueDate, to: todayLocal }) - 1);
}

export function owedAgeBucket(days: number): OwedAgeBucket {
  if (days <= 30) return '0_30';
  if (days <= 60) return '31_60';
  if (days <= 90) return '61_90';
  return 'over_90';
}

/**
 * IR2.1 after Sprint 7 BF4 (G35): the Sprint 4 rule, `suggestReorderQty`; 0 when open POs already cover it.
 * Mirrored in SQL by the Low stock report.
 */
export function lowStockSuggestedOrder(p: { onHand: number; onOrder: number; reorderPoint: number | null; reorderQty: number | null }): number {
  const s = suggestReorderQty(p);
  return s.covered ? 0 : s.quantity;
}

/** "This week vs last week" (§P1.1): change in basis points and the arrow; null change when last week was 0. */
export function weekOverWeek(thisWeekMinor: number, lastWeekMinor: number): { changeBp: number | null; direction: 'up' | 'down' | 'flat' } {
  const direction = thisWeekMinor > lastWeekMinor ? 'up' : thisWeekMinor < lastWeekMinor ? 'down' : 'flat';
  return { changeBp: lastWeekMinor === 0 ? null : ratioBp(thisWeekMinor - lastWeekMinor, Math.abs(lastWeekMinor)), direction };
}

// ---------- Counting rules (§2 table, F7, F8, F10, F11) ----------

/** Minimal invoice shape for the reference implementation. `businessDate` "YYYY-MM-DD". */
export interface CountInvoice {
  id: string;
  businessDate: string;
  /** VOID invoices never count as sales, whenever they were voided (F7). */
  status: string;
  grossSubtotalMinor: number;
  lineDiscountMinor: number;
  orderDiscountMinor: number;
  subtotalMinor: number;
  taxTotalMinor: number;
  totalMinor: number;
}

export interface CountRefund {
  /** INVOICE = credit note (counted against sales); DEPOSIT = deposit refund (Payments / Refunds list only). */
  kind: 'INVOICE' | 'DEPOSIT';
  businessDate: string;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
}

export interface SalesTotals {
  invoices: number;
  grossSalesMinor: number;
  discountsMinor: number;
  netSalesMinor: number;
  taxMinor: number;
  totalMinor: number;
  refundCount: number;
  refundNetMinor: number;
  refundTaxMinor: number;
  refundTotalMinor: number;
  netAfterRefundsMinor: number;
  totalAfterRefundsMinor: number;
}

const inRange = (d: string, r: LocalRange) => d >= r.from && d <= r.to;

/**
 * SR1 reference: invoices issued in the range excluding voids (F7), minus credit notes issued in the range on THEIR
 * date (F8). Deposits are not sales; deposit refunds are not credit notes. Discounts = line + order discount (F11).
 * Zero-total invoices count in `invoices`.
 */
export function salesTotals(invoices: readonly CountInvoice[], refunds: readonly CountRefund[], r: LocalRange): SalesTotals {
  const t: SalesTotals = {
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
  for (const i of invoices) {
    if (i.status === 'VOID' || !inRange(i.businessDate, r)) continue;
    t.invoices += 1;
    t.grossSalesMinor += i.grossSubtotalMinor;
    t.discountsMinor += i.lineDiscountMinor + i.orderDiscountMinor;
    t.netSalesMinor += i.subtotalMinor;
    t.taxMinor += i.taxTotalMinor;
    t.totalMinor += i.totalMinor;
  }
  for (const f of refunds) {
    if (f.kind !== 'INVOICE' || !inRange(f.businessDate, r)) continue;
    t.refundCount += 1;
    t.refundNetMinor += f.netMinor;
    t.refundTaxMinor += f.taxMinor;
    t.refundTotalMinor += f.totalMinor;
  }
  t.netAfterRefundsMinor = t.netSalesMinor - t.refundNetMinor;
  t.totalAfterRefundsMinor = t.totalMinor - t.refundTotalMinor;
  return t;
}

/** Average sale = total incl. tax ÷ invoices, rounded half up; null without invoices (SR1.2). */
export function averageSaleMinor(totalMinor: number, invoices: number): number | null {
  return invoices > 0 ? Math.round(totalMinor / invoices) : null;
}

export interface CogsInvoiceLine {
  kind: 'SERVICE' | 'PART' | 'ACCESSORY' | 'CUSTOM';
  quantity: number;
  unitCostMinor: number | null;
  netMinor: number;
}

export interface CogsRefundLine {
  /** The refunded invoice line's kind and cost snapshot. */
  kind: 'SERVICE' | 'PART' | 'ACCESSORY' | 'CUSTOM';
  unitCostMinor: number | null;
  restockedQuantity: number;
  netMinor: number;
}

export interface CogsResult {
  /** Σ cost of lines with a known cost − restocked units' cost. */
  cogsMinor: number;
  /** Net of the lines with a known cost (services included at cost 0): the base of "margin on lines with a known cost". */
  knownCostNetMinor: number;
  /** "Cost unknown: 3 lines, $45.00 net". */
  costUnknownLines: number;
  costUnknownNetMinor: number;
  marginBp: number | null;
}

/**
 * F10: COGS = Σ(unitCost × qty) of invoice lines − Σ(unitCost × restockedQuantity) of refund lines. Services cost 0
 * (labour is not COGS). Part/accessory/custom lines without a cost are left out of COGS and margin and counted.
 * Refund lines reduce the net of their own group (known / unknown cost) so margin stays on comparable lines. Warranty
 * lines (price 0, cost > 0) simply add cost.
 */
export function cogsOf(lines: readonly CogsInvoiceLine[], refundLines: readonly CogsRefundLine[] = []): CogsResult {
  let cogs = 0;
  let knownNet = 0;
  let unknownLines = 0;
  let unknownNet = 0;
  for (const l of lines) {
    if (l.kind === 'SERVICE') {
      knownNet += l.netMinor;
    } else if (l.unitCostMinor === null) {
      unknownLines += 1;
      unknownNet += l.netMinor;
    } else {
      cogs += l.unitCostMinor * l.quantity;
      knownNet += l.netMinor;
    }
  }
  for (const r of refundLines) {
    if (r.kind === 'SERVICE') {
      knownNet -= r.netMinor;
    } else if (r.unitCostMinor === null) {
      unknownNet -= r.netMinor;
    } else {
      cogs -= r.unitCostMinor * r.restockedQuantity;
      knownNet -= r.netMinor;
    }
  }
  return { cogsMinor: cogs, knownCostNetMinor: knownNet, costUnknownLines: unknownLines, costUnknownNetMinor: unknownNet, marginBp: marginBp(knownNet, cogs) };
}

// ---------- Tax summary grouping (§2.3, F9) ----------

export const TaxRowKind = z.enum(['TAXED', 'ZERO', 'EXEMPT']);
export type TaxRowKind = z.infer<typeof TaxRowKind>;

/** EXEMPT tax class → Exempt (net only); a 0 % rate → its own 0 % row; otherwise taxed. */
export function taxRowKind(taxClass: TaxClass, rateMilliPct: number): TaxRowKind {
  if (taxClass === 'EXEMPT') return 'EXEMPT';
  return rateMilliPct === 0 ? 'ZERO' : 'TAXED';
}

/** PK files goods (GST) and services (provincial sales tax) separately (§2.3.3). */
export const TaxGroup = z.enum(['ALL', 'GOODS', 'SERVICES', 'NOT_TAXED']);
export type TaxGroup = z.infer<typeof TaxGroup>;

export const TAX_GROUP_LABELS: Record<CountryCode, Partial<Record<TaxGroup, string>>> = {
  US: { ALL: 'Sales tax', NOT_TAXED: 'Not taxed' },
  GB: { ALL: 'VAT on sales' },
  PK: { GOODS: 'Goods (GST)', SERVICES: 'Services (provincial sales tax)', NOT_TAXED: 'Not taxed' },
};

/**
 * Market grouping of one tax-summary row (§2.3.3): US → taxed rows in ALL, 0 % / exempt in NOT_TAXED; GB → every row
 * (20 / 5 / 0 % / Exempt) in ALL ("VAT on sales"); PK → GOODS or SERVICES by tax class, exempt in NOT_TAXED (a 0 % PK
 * row stays in its class's group).
 */
export function taxGroupFor(country: CountryCode, taxClass: TaxClass, rateMilliPct: number): TaxGroup {
  const kind = taxRowKind(taxClass, rateMilliPct);
  if (country === 'GB') return 'ALL';
  if (country === 'US') return kind === 'TAXED' ? 'ALL' : 'NOT_TAXED';
  if (kind === 'EXEMPT') return 'NOT_TAXED';
  return taxClass === 'SERVICES' ? 'SERVICES' : 'GOODS';
}

/** Order the groups are shown in, per market. */
export const TAX_GROUP_ORDER: Record<CountryCode, readonly TaxGroup[]> = {
  US: ['ALL', 'NOT_TAXED'],
  GB: ['ALL'],
  PK: ['GOODS', 'SERVICES', 'NOT_TAXED'],
};

export interface TaxSummaryInputRow {
  taxClass: TaxClass;
  rateName: string | null;
  rateMilliPct: number;
  taxableNetMinor: number;
  taxMinor: number;
}

/** Groups (already aggregated) rate rows per market with group subtotals and the grand total (§2.3.2). */
export function groupTaxRows<T extends TaxSummaryInputRow>(country: CountryCode, rows: readonly T[]) {
  const groups = TAX_GROUP_ORDER[country].map((g) => ({ group: g, label: TAX_GROUP_LABELS[country][g] ?? g, rows: [] as (T & { kind: TaxRowKind })[], netMinor: 0, taxMinor: 0 }));
  for (const r of rows) {
    const g = groups.find((x) => x.group === taxGroupFor(country, r.taxClass, r.rateMilliPct))!;
    g.rows.push({ ...r, kind: taxRowKind(r.taxClass, r.rateMilliPct) });
    g.netMinor += r.taxableNetMinor;
    g.taxMinor += r.taxMinor;
  }
  const nonEmpty = groups.filter((g) => g.rows.length > 0);
  for (const g of nonEmpty) g.rows.sort((a, b) => b.rateMilliPct - a.rateMilliPct || (a.rateName ?? '').localeCompare(b.rateName ?? ''));
  return {
    groups: nonEmpty,
    totals: { netMinor: nonEmpty.reduce((s, g) => s + g.netMinor, 0), taxMinor: nonEmpty.reduce((s, g) => s + g.taxMinor, 0) },
  };
}

/** UK note (§2.3.3). */
export const UK_TAX_SUMMARY_NOTE = 'This is not a VAT return. Your accountant uses these totals for boxes 1 and 6.';

// ---------- Turnaround (§3.1, F13) ----------

/** Check-in → first ready, in hours; null when the ticket never became ready. */
export function turnaroundHours(t: { createdAt: Date; firstReadyAt: Date | null }): number | null {
  return t.firstReadyAt ? hoursBetween(t.createdAt, t.firstReadyAt) : null;
}

/**
 * TR1.2 reference: median and 90th percentile of check-in → first ready for tickets whose first ready is in the range
 * (cancelled tickets excluded), `[start, endExclusive)` instants (`localRangeToUtc`).
 */
export function turnaroundStats(
  tickets: readonly { createdAt: Date; firstReadyAt: Date | null; cancelled: boolean }[],
  range: { start: Date; endExclusive: Date },
): { completed: number; medianHours: number | null; p90Hours: number | null } {
  const hours = tickets
    .filter((t) => !t.cancelled && t.firstReadyAt && t.firstReadyAt >= range.start && t.firstReadyAt < range.endExclusive)
    .map((t) => hoursBetween(t.createdAt, t.firstReadyAt!));
  return { completed: hours.length, medianHours: median(hours), p90Hours: percentileCont(hours, 0.9) };
}
