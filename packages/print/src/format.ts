import type { DateInput, Money } from './types';

export function escapeHtml(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** ISO 4217 minor-unit exponents for stored amounts (integer minor units). Default 2. */
const MINOR_UNITS: Record<string, number> = { JPY: 0, KRW: 0, BHD: 3, KWD: 3, OMR: 3, JOD: 3, TND: 3 };

/** Currencies shown without decimals although stored with 2 (docs/MARKETS.md: PKR). */
const DISPLAY_DIGITS: Record<string, number> = { PKR: 0 };

/**
 * Formats money for print. A string is taken as already formatted. A number is integer minor units in `currency`,
 * formatted with Intl in the shop locale; PKR is shown without decimals (rounded half away from zero).
 */
export function formatMoney(value: Money, currency: string, locale: string): string {
  if (typeof value === 'string') return value;
  if (!Number.isInteger(value)) throw new Error(`Money must be integer minor units (got ${value})`);
  const code = currency.toUpperCase();
  const major = value / 10 ** (MINOR_UNITS[code] ?? 2);
  const digits = DISPLAY_DIGITS[code];
  const rounded = digits === undefined ? major : Math.sign(major) * Math.round(Math.abs(major) * 10 ** digits) / 10 ** digits;
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: code,
    ...(digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits }),
  }).format(rounded);
}

function toDate(value: DateInput): Date {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${String(value)}`);
  return d;
}

/** "Fri, 12/11/2026, 5:00 PM" (en-US) / "Fri, 11/12/2026, 17:00" (en-GB), in the shop's time zone. */
export function formatDateTime(value: DateInput, locale: string, timeZone: string, withWeekday = false): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(withWeekday ? { weekday: 'short' as const } : {}),
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(toDate(value));
}

/** Short date for labels: "Fri 12/11" (en-US), "Fri 11/12" (en-GB). */
export function formatShortDate(value: DateInput, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, { timeZone, weekday: 'short', day: '2-digit', month: '2-digit' }).format(toDate(value)).replace(',', '');
}

export function formatDate(value: DateInput, locale: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, { timeZone, day: '2-digit', month: '2-digit', year: 'numeric' }).format(toDate(value));
}

const IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** Only raster data URLs may be embedded (no http(s) URLs, no SVG with scripts or external references). */
export function safeImageDataUrl(value: string | null | undefined): string | null {
  return value && value.length <= 2_000_000 && IMAGE_DATA_URL.test(value) ? value : null;
}

/** Multi-line plain text → escaped HTML paragraphs (blank line = new paragraph, single newline = <br>). */
export function paragraphs(text: string): string {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('');
}
