import type { CurrencyCode } from './markets';
import { WHOLE_UNIT_CURRENCIES } from './money';
import { zonedParts } from './due-dates';
import { csvCell } from './timeclock';

/**
 * Sprint 6 §7 CSV writer (F16, F17). One format for every report export:
 * - UTF-8 with a byte-order mark (Excel opens £ and Rs correctly), comma separator, CRLF line ends, RFC 4180 quoting;
 * - English headers; totals row last, labelled "Total" in the first column;
 * - money as plain decimal major units, no symbol or thousands separator ("1299.00", PKR "1500"), minus sign for
 *   negatives, plus a Currency column; dates `YYYY-MM-DD`; date-times shop-local `YYYY-MM-DD HH:mm` with a Timezone
 *   column;
 * - injection: TEXT cells starting with `= + - @`, tab or CR (after optional spaces) get a leading `'` (`csvCell`);
 *   numbers, money and dates the API writes are never prefixed, so -12.50 stays a number.
 * Cost columns are left out of the file (not blank) without `inventory.view_cost` (§7.4).
 */

export const CSV_BOM = '\uFEFF';
export const CSV_EOL = '\r\n';

/** Column value types. `text` is the only type that is injection-escaped. */
export type CsvColumnType = 'text' | 'money' | 'int' | 'date' | 'datetime' | 'bp' | 'decimal';

export interface ReportCsvColumn {
  /** Property of the row object (dot paths not supported: flatten rows first). */
  key: string;
  header: string;
  type: CsvColumnType;
  /** Cost / COGS / margin / value at cost: only with `inventory.view_cost`. */
  cost?: boolean;
}

export interface CsvContext {
  currency: CurrencyCode;
  timezone: string;
}

/** Plain decimal major units: 129900 USD → "1299.00", -1250 → "-12.50", PKR 150000 → "1500". Integer maths only. */
export function csvMoney(minor: number, currency: CurrencyCode): string {
  if (!Number.isSafeInteger(minor)) throw new RangeError('csvMoney: minor units must be a safe integer');
  const neg = minor < 0;
  const abs = Math.abs(minor);
  const major = Math.floor(abs / 100);
  const cents = abs % 100;
  const body = WHOLE_UNIT_CURRENCIES.includes(currency) ? String(Math.round(abs / 100)) : `${major}.${String(cents).padStart(2, '0')}`;
  return neg && body !== '0' && body !== '0.00' ? `-${body}` : body;
}

/** Basis points → percent with two decimals ("12.50"), the way spreadsheets expect a number. */
export function csvBp(bp: number): string {
  const neg = bp < 0;
  const abs = Math.abs(Math.round(bp));
  const s = `${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  return neg ? `-${s}` : s;
}

/** Shop-local "YYYY-MM-DD HH:mm". */
export function csvDateTime(instant: Date | string, timeZone: string): string {
  const p = zonedParts(typeof instant === 'string' ? new Date(instant) : instant, timeZone);
  return `${p.date} ${p.time}`;
}

/** One typed value → its escaped cell. null/undefined → empty. */
export function csvValue(value: unknown, type: CsvColumnType, ctx: CsvContext): string {
  if (value === null || value === undefined || value === '') return '';
  switch (type) {
    case 'text':
      return csvCell(String(value));
    case 'money':
      return csvMoney(Number(value), ctx.currency);
    case 'int':
      return String(Math.trunc(Number(value)));
    case 'decimal':
      return csvCell(Number(value));
    case 'bp':
      return csvBp(Number(value));
    case 'date': {
      const s = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : csvCell(s);
    }
    case 'datetime':
      return csvDateTime(value as Date | string, ctx.timezone);
  }
}

/** Columns visible to this user: cost columns dropped without `inventory.view_cost`. */
export function visibleCsvColumns(columns: readonly ReportCsvColumn[], canViewCost: boolean): ReportCsvColumn[] {
  return columns.filter((c) => canViewCost || !c.cost);
}

/** Whether the file needs a Timezone column (any date-time column). */
export const csvHasTimes = (columns: readonly ReportCsvColumn[]) => columns.some((c) => c.type === 'datetime');

/**
 * The header line, CRLF-terminated. A `Currency` column is appended when any column is money, and `Timezone` when any
 * column is a date-time. Pass `{ bom: true }` for the first chunk of the file.
 */
export function csvHeaderLine(columns: readonly ReportCsvColumn[], opts: { bom?: boolean } = {}): string {
  const headers = columns.map((c) => c.header);
  if (columns.some((c) => c.type === 'money')) headers.push('Currency');
  if (csvHasTimes(columns)) headers.push('Timezone');
  return `${opts.bom ? CSV_BOM : ''}${headers.map((h) => csvCell(h)).join(',')}${CSV_EOL}`;
}

/** One data line, CRLF-terminated. `label` replaces the first column (the totals row uses "Total"). */
export function csvRecordLine(columns: readonly ReportCsvColumn[], row: Record<string, unknown>, ctx: CsvContext, label?: string): string {
  const cells = columns.map((c, i) => (i === 0 && label !== undefined ? csvCell(label) : csvValue(row[c.key], c.type, ctx)));
  if (columns.some((c) => c.type === 'money')) cells.push(ctx.currency);
  if (csvHasTimes(columns)) cells.push(csvCell(ctx.timezone));
  return `${cells.join(',')}${CSV_EOL}`;
}

/** Whole file in memory (small reports and tests). Exports stream `csvHeaderLine` + `csvRecordLine` instead. */
export function buildCsv(
  columns: readonly ReportCsvColumn[],
  rows: readonly Record<string, unknown>[],
  ctx: CsvContext,
  totals?: Record<string, unknown>,
): string {
  let out = csvHeaderLine(columns, { bom: true });
  for (const r of rows) out += csvRecordLine(columns, r, ctx);
  if (totals) out += csvRecordLine(columns, totals, ctx, 'Total');
  return out;
}

/** `repairos-{report}-{from}_{to}.csv`; snapshots (no range) use the export date for both. */
export function reportCsvFileName(report: string, from: string, to: string): string {
  const slug = report.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `repairos-${slug}-${from}_${to}.csv`;
}
