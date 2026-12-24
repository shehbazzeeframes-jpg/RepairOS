/*
 * Report filters ↔ URL (spec sprint6 §0.2, §3.2). Pure, unit-tested.
 *
 * The URL uses the API's own query names (`REPORT_QUERY_SCHEMAS`: staffUserId, registerId, technicianUserId, …) so a
 * report URL and its API request are the same filters. `preset` is kept for the label; the API gets `from`/`to`.
 * - only `preset` → dates resolved from today in the shop timezone (a bookmark of "This month" keeps meaning it);
 * - `from`/`to` without a known preset, or dates that don't match the preset → Custom;
 * - invalid values are dropped (the page rewrites the URL with replace).
 */

import {
  DEFAULT_REPORT_PRESET,
  REPORTS,
  REPORT_PERIOD_OPTIONS,
  ReportPreset,
  checkReportRange,
  rangeDays,
  resolveReportRange,
  type ReportGroupBy,
  type ReportKey,
  type WeekStart,
} from '@repairos/contracts';

/** Filter params each report accepts besides the period (URL = API names). */
export const REPORT_FILTER_PARAMS: Record<ReportKey, readonly string[]> = {
  sales: ['groupBy', 'registerId', 'staffUserId'],
  payments: ['groupBy', 'method', 'otherMethodId', 'registerId', 'staffUserId'],
  tax: ['groupBy'],
  items: ['by', 'sort', 'categoryId', 'channel', 'staffUserId'],
  staff: ['staffUserId'],
  refunds: ['type', 'staffUserId', 'reason', 'cursor'],
  owed: ['q', 'age'],
  tickets: ['groupBy', 'technicianUserId', 'deviceType'],
  technicians: ['technicianUserId'],
  'inventory-value': ['categoryId', 'includeArchived', 'asOf', 'notSoldDays'],
  'low-stock': ['supplierId', 'categoryId'],
  registers: ['registerId', 'closerUserId'],
};

const ENUMS: Record<string, readonly string[]> = {
  groupBy: ['day', 'week', 'month'],
  method: ['CASH', 'CARD', 'OTHER'],
  by: ['item', 'category'],
  sort: ['net', 'quantity', 'profit'],
  channel: ['repair', 'retail'],
  type: ['refund', 'deposit_refund', 'void'],
  age: ['0_30', '31_60', '61_90', 'over_90'],
  includeArchived: ['true', 'false'],
  notSoldDays: ['90'],
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Group-by options per report (Tax: none/day/month; Payments, Tax: "None" is the default). */
export const GROUP_BY_OPTIONS: Partial<Record<ReportKey, readonly ('none' | ReportGroupBy)[]>> = {
  sales: ['day', 'week', 'month'],
  payments: ['none', 'day', 'week', 'month'],
  tax: ['none', 'day', 'month'],
  tickets: ['day', 'week', 'month'],
};

/** §4.1: Day for ≤ 31 days, Week for ≤ 120, Month beyond (the user's choice wins once made). */
export function defaultGroupBy(key: ReportKey, days: number): ReportGroupBy | undefined {
  if (key !== 'sales' && key !== 'tickets') return undefined;
  if (days <= 31) return 'day';
  if (days <= 120) return 'week';
  return 'month';
}

export interface ReportUrlState {
  key: ReportKey;
  snapshot: boolean;
  preset: ReportPreset;
  from: string;
  to: string;
  /** Explicit filters (no period, no defaults). */
  filters: Record<string, string>;
  /** Effective group by (explicit or default). */
  groupBy: string | undefined;
  /** INVALID_DATE_RANGE / REPORT_RANGE_TOO_LONG: no request is made. */
  rangeError: 'INVALID_DATE_RANGE' | 'REPORT_RANGE_TOO_LONG' | null;
  /** The URL had values that were dropped or resolved: rewrite it with replace. */
  needsRewrite: boolean;
}

function valid(param: string, value: string): boolean {
  if (ENUMS[param]) return ENUMS[param]!.includes(value);
  if (param === 'asOf') return DATE.test(value);
  if (param === 'q' || param === 'cursor' || param === 'reason') return value.length > 0 && value.length <= 500;
  if (param === 'deviceType') return /^[A-Z_]{2,30}$/.test(value);
  return ID.test(value);
}

/** Reads the URL for one report. `today` = shop-local "YYYY-MM-DD". */
export function parseReportUrl(key: ReportKey, params: URLSearchParams, today: string, ws: WeekStart): ReportUrlState {
  const snapshot = REPORTS[key].snapshot;
  let needsRewrite = false;
  const filters: Record<string, string> = {};
  for (const p of REPORT_FILTER_PARAMS[key]) {
    const v = params.get(p);
    if (v === null) continue;
    if (valid(p, v)) filters[p] = v;
    else needsRewrite = true;
  }
  if (key === 'tax' && filters.groupBy === 'week') {
    delete filters.groupBy;
    needsRewrite = true;
  }
  let preset: ReportPreset = DEFAULT_REPORT_PRESET;
  let from = '';
  let to = '';
  let rangeError: ReportUrlState['rangeError'] = null;
  if (!snapshot) {
    const rawPreset = ReportPreset.safeParse(params.get('preset'));
    const pFrom = params.get('from');
    const pTo = params.get('to');
    const hasDates = !!pFrom && !!pTo && DATE.test(pFrom) && DATE.test(pTo);
    if ((pFrom || pTo) && !hasDates) needsRewrite = true;
    if (hasDates) {
      from = pFrom!;
      to = pTo!;
      preset = rawPreset.success && rawPreset.data !== 'custom' ? rawPreset.data : 'custom';
      if (preset !== 'custom') {
        const r = resolveReportRange(preset, today, ws);
        // A stale "this_month" link from last month keeps its dates and reads as Custom.
        if (r.from !== from || r.to !== to) preset = 'custom';
      }
    } else {
      preset = rawPreset.success && rawPreset.data !== 'custom' ? rawPreset.data : DEFAULT_REPORT_PRESET;
      if (params.get('preset') && !rawPreset.success) needsRewrite = true;
      const r = resolveReportRange(preset, today, ws);
      from = r.from;
      to = r.to;
    }
    rangeError = checkReportRange(from, to);
  }
  const groupBy = filters.groupBy ?? (snapshot || rangeError ? undefined : defaultGroupBy(key, rangeDays({ from, to })));
  return { key, snapshot, preset, from, to, filters, groupBy, rangeError, needsRewrite };
}

/** The URL search for a state (`preset` + `from`/`to` + explicit filters). */
export function reportUrlSearch(s: Pick<ReportUrlState, 'snapshot' | 'preset' | 'from' | 'to' | 'filters'>): string {
  const p = new URLSearchParams();
  if (!s.snapshot) {
    p.set('preset', s.preset);
    p.set('from', s.from);
    p.set('to', s.to);
  }
  for (const [k, v] of Object.entries(s.filters)) if (v !== '') p.set(k, v);
  return p.toString();
}

/** The API query (the effective group by included; "none" is the API's absent groupBy). */
export function reportApiSearch(s: ReportUrlState): string {
  const p = new URLSearchParams();
  if (!s.snapshot) {
    p.set('from', s.from);
    p.set('to', s.to);
    p.set('preset', s.preset);
  }
  for (const [k, v] of Object.entries(s.filters)) if (k !== 'groupBy') p.set(k, v);
  if (s.groupBy && s.groupBy !== 'none') p.set('groupBy', s.groupBy);
  return p.toString();
}

/** Anything set beyond the period and the default group by (Reset filters, first-use vs no-results). */
export function hasExtraFilters(s: ReportUrlState): boolean {
  return Object.keys(s.filters).some((k) => k !== 'groupBy' && k !== 'cursor' && k !== 'sort' && k !== 'by');
}

/** Picking a preset: its dates, every other filter kept, the page cursor dropped. */
export function withPreset(s: ReportUrlState, preset: ReportPreset, today: string, ws: WeekStart): ReportUrlState {
  const r = resolveReportRange(preset, today, ws);
  const filters = { ...s.filters };
  delete filters.cursor;
  return { ...s, preset, from: r.from, to: r.to, filters };
}

export function withDates(s: ReportUrlState, from: string, to: string): ReportUrlState {
  const filters = { ...s.filters };
  delete filters.cursor;
  return { ...s, preset: 'custom', from, to, filters };
}

export function withFilter(s: ReportUrlState, param: string, value: string | null): ReportUrlState {
  const filters = { ...s.filters };
  if (value === null || value === '') delete filters[param];
  else filters[param] = value;
  if (param !== 'cursor') delete filters.cursor;
  return { ...s, filters };
}

/** "Try a longer period": Last 30 days, or This year when already 30 days or longer. */
export function longerPreset(s: ReportUrlState): ReportPreset {
  return rangeDays({ from: s.from, to: s.to }) >= 30 ? 'this_year' : 'last_30_days';
}

export { REPORT_PERIOD_OPTIONS };

const fmt = (locale: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...o });
const at = (d: string) => new Date(`${d}T12:00:00Z`);

/** "1–24 Dec 2026" / "1 Nov – 15 Dec 2026" / "24 Dec 2026" (US order follows the locale). */
export function formatRange(from: string, to: string, locale: string): string {
  if (from === to) return fmt(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(at(from));
  try {
    return fmt(locale, { day: 'numeric', month: 'short', year: 'numeric' }).formatRange(at(from), at(to));
  } catch {
    return `${fmt(locale, { day: 'numeric', month: 'short' }).format(at(from))} – ${fmt(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(at(to))}`;
  }
}

/** Bucket label for a table row (§4.1): "Mon 1 Dec", "Week of 1 Dec", "Dec 2026". */
export function bucketLabel(bucket: string, groupBy: string | undefined, locale: string): string {
  if (groupBy === 'month') return fmt(locale, { month: 'short', year: 'numeric' }).format(at(bucket));
  if (groupBy === 'week') return `Week of ${fmt(locale, { day: 'numeric', month: 'short' }).format(at(bucket))}`;
  return fmt(locale, { weekday: 'short', day: 'numeric', month: 'short' }).format(at(bucket));
}
