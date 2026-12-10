/**
 * Totals rows (decision M1, 2026-12-09), shared by the staff Quote panel, the public page, check-in and the print
 * mapping so every totals block reads the same and adds up:
 * - exclusive shops: Subtotal (gross) / Discount / one row per tax rate / Total — gross − discount + tax = total;
 * - inclusive shops: Subtotal (gross) / Discount / Total, then "Includes VAT 20% £x" per rate (not added).
 * Gross = Σ line price × qty before discounts, in the shop's price mode (`QuoteTotals.grossSubtotalMinor`).
 */
import { formatRate, type QuoteTotals } from '@repairos/contracts';

/** `grossSubtotalMinor` arrives with the backend's M1 contract change; optional here until both are merged. */
export type TotalsView = QuoteTotals & { grossSubtotalMinor?: number };

/**
 * The API's `grossSubtotalMinor`, else the same number from the other totals: Σ gross = Σ (net + discount) for
 * exclusive prices and Σ (total + discount) for inclusive ones (contracts `computeLine`).
 */
export function grossSubtotalOf(t: TotalsView): number {
  if (typeof t.grossSubtotalMinor === 'number') return t.grossSubtotalMinor;
  return (t.pricesIncludeTax ? t.totalMinor : t.subtotalMinor) + t.discountTotalMinor;
}

export interface TotalsRow {
  kind: 'subtotal' | 'discount' | 'tax' | 'total' | 'included';
  label: string;
  /** Positive amount as displayed (the discount row shows it as a deduction). */
  amountMinor: number;
  /** +1 / −1: how the row adds up to the total; 0 for the total itself and "Includes …" rows. */
  sign: 1 | -1 | 0;
}

/** "VAT 20%" for a tax row. */
export function rateLabel(row: { name: string; rateMilliPct: number }, locale: string): string {
  return `${row.name} ${formatRate(row.rateMilliPct, locale)}`;
}

export function totalsRows(t: TotalsView, locale: string): TotalsRow[] {
  const rows: TotalsRow[] = [{ kind: 'subtotal', label: 'Subtotal', amountMinor: grossSubtotalOf(t), sign: 1 }];
  if (t.discountTotalMinor) rows.push({ kind: 'discount', label: 'Discount', amountMinor: t.discountTotalMinor, sign: -1 });
  if (!t.pricesIncludeTax) for (const r of t.taxLines) rows.push({ kind: 'tax', label: rateLabel(r, locale), amountMinor: r.taxMinor, sign: 1 });
  rows.push({ kind: 'total', label: 'Total', amountMinor: t.totalMinor, sign: 0 });
  if (t.pricesIncludeTax) for (const r of t.taxLines) rows.push({ kind: 'included', label: `Includes ${rateLabel(r, locale)}`, amountMinor: r.taxMinor, sign: 0 });
  return rows;
}

/** Σ of the rows that add up (subtotal − discount + taxes); equals the total for every API totals block. */
export function rowsSum(rows: readonly TotalsRow[]): number {
  return rows.reduce((s, r) => s + r.sign * r.amountMinor, 0);
}
