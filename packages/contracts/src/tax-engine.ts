import { z } from 'zod';
import type { CurrencyCode } from './markets';
import { WHOLE_UNIT_CURRENCIES } from './money';
import { MAX_RATE_MILLI_PCT } from './tax';

/**
 * Tax/totals engine (Sprint 3 story LI3, decisions B6–B8, B12–B13; MARKETS.md "Tax engine").
 *
 * THE single source of truth for line and ticket arithmetic. The API stores exactly what `computeLine` returns and
 * the web, print templates and the public page display stored values (or call these functions); nobody else
 * multiplies money.
 *
 * Rules:
 * - Integer minor units only; rates in thousandths of a percent (`rateMilliPct`, 20000 = 20%).
 * - Exclusive (`pricesIncludeTax = false`): gross = unit × qty; net = gross − discount;
 *   tax = roundHalfUp(net × rate / 100,000); total = net + tax.
 * - Inclusive (`pricesIncludeTax = true`): gross = unit × qty (tax included); afterDiscount = gross − discount;
 *   net = roundHalfUp(afterDiscount × 100,000 / (100,000 + rate)); tax = afterDiscount − net; total = afterDiscount.
 * - Rounding is per line, half-up, to the currency's rounding unit: 1 minor unit, or 100 (whole rupees) for PKR (B6).
 * - EXEMPT lines have no tax (rate forced to 0) and are not in any tax row.
 * - Ticket totals are plain sums of the stored line amounts, never re-rounded, so receipts always add up.
 *
 * Big products (999 × 1,000,000.00 × 100,000) exceed 2^53, so the multiply/divide steps use BigInt.
 */

/** GOODS = parts/accessories, SERVICES = labour, EXEMPT = no tax. */
export const TaxClass = z.enum(['GOODS', 'SERVICES', 'EXEMPT']);
export type TaxClass = z.infer<typeof TaxClass>;
export const TAX_CLASS_LABELS: Record<TaxClass, string> = { GOODS: 'Goods', SERVICES: 'Services', EXEMPT: 'Exempt' };

/** Max quantity per line (LI1.3). */
export const MAX_LINE_QUANTITY = 999;
/** Max lines per ticket (LI1.7). */
export const MAX_TICKET_LINES = 50;
/** Max unit/list price: 1,000,000 major units (same as a price-list price). */
export const MAX_UNIT_PRICE_MINOR = 100_000_000;
/** Max line total: 1,000,000 major units (LI1.7). */
export const MAX_LINE_TOTAL_MINOR = 100_000_000;
/** Max ticket total: 10,000,000 major units (LI1.7). */
export const MAX_TICKET_TOTAL_MINOR = 1_000_000_000;
/** Discount percentages are stored for display in basis points: 1 = 0.01%, 10,000 = 100%. */
export const MAX_DISCOUNT_PERCENT_BP = 10_000;

/** Rounding unit in minor units: 100 for whole-unit currencies (PKR, B6), else 1. */
export function roundingUnitMinor(currency: CurrencyCode): number {
  return WHOLE_UNIT_CURRENCIES.includes(currency) ? 100 : 1;
}

/**
 * round-half-up(numerator / denominator) to a multiple of `unit` (all non-negative integers).
 * Example: roundHalfUpDiv(79_984n, 1n, 100) → 80_000 (Rs 799.84 → Rs 800).
 */
export function roundHalfUpDiv(numerator: bigint, denominator: bigint, unit = 1): number {
  if (denominator <= 0n || numerator < 0n) throw new RangeError('roundHalfUpDiv expects a non-negative numerator and positive denominator');
  const d = denominator * BigInt(unit);
  const q = (numerator * 2n + d) / (2n * d);
  return Number(q * BigInt(unit));
}

/** Discount amount for a percentage (basis points) of the gross, rounded half-up to the currency unit. */
export function discountFromPercent(grossMinor: number, percentBp: number, currency: CurrencyCode): number {
  if (!Number.isInteger(percentBp) || percentBp < 0 || percentBp > MAX_DISCOUNT_PERCENT_BP) throw new RangeError('percentBp out of range');
  return Math.min(grossMinor, roundHalfUpDiv(BigInt(grossMinor) * BigInt(percentBp), 10_000n, roundingUnitMinor(currency)));
}

/** What the engine needs about one line (snapshot values from the line). */
export interface LineInput {
  quantity: number;
  unitPriceMinor: number;
  /** Discount amount in minor units (≥ 0, ≤ gross). Wins over `discountPercentBp` when both are given. */
  discountMinor?: number;
  /**
   * Percentage discount in basis points (1–10,000), converted with `discountFromPercent`: half-up to the currency's
   * rounding unit, so PKR discounts are whole rupees (R16, B6). The API stores the resulting amount.
   */
  discountPercentBp?: number;
  taxClass: TaxClass;
  /** Snapshotted rate; ignored (0) for EXEMPT. */
  rateMilliPct: number;
}

export interface LineAmounts {
  /** unit × qty (tax-inclusive when prices include tax) */
  grossMinor: number;
  discountMinor: number;
  /** Amount before tax. */
  netMinor: number;
  taxMinor: number;
  /** What the customer pays for the line. */
  totalMinor: number;
  /** Effective rate used (0 for EXEMPT). */
  rateMilliPct: number;
}

export interface EngineOptions {
  pricesIncludeTax: boolean;
  currency: CurrencyCode;
}

/** Why a line input can't be computed (programming/validation error; the API maps these to 400 VALIDATION_FAILED). */
export function lineInputProblem(line: LineInput, opts: EngineOptions): string | null {
  const unit = roundingUnitMinor(opts.currency);
  const pct = line.discountPercentBp;
  if (line.discountMinor === undefined && pct !== undefined && (!Number.isInteger(pct) || pct < 0 || pct > MAX_DISCOUNT_PERCENT_BP)) {
    return 'Use a discount from 0.01% to 100%';
  }
  const discount = effectiveDiscountMinor(line, opts.currency);
  if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > MAX_LINE_QUANTITY) return 'Use a quantity from 1 to 999';
  if (!Number.isInteger(line.unitPriceMinor) || line.unitPriceMinor < 0 || line.unitPriceMinor > MAX_UNIT_PRICE_MINOR) return 'Enter a price from 0 to 1,000,000';
  if (line.unitPriceMinor % unit !== 0) return 'Use a whole amount';
  if (!Number.isInteger(discount) || discount < 0) return 'Enter a discount of 0 or more';
  if (discount % unit !== 0) return 'Use a whole amount';
  if (discount > line.unitPriceMinor * line.quantity) return "Discount can't be more than the line amount";
  if (!Number.isInteger(line.rateMilliPct) || line.rateMilliPct < 0 || line.rateMilliPct > MAX_RATE_MILLI_PCT) return 'Invalid tax rate';
  return null;
}

/** The discount amount a line gets: `discountMinor`, else `discountPercentBp` of the gross (unit-rounded), else 0. */
export function effectiveDiscountMinor(line: Pick<LineInput, 'quantity' | 'unitPriceMinor' | 'discountMinor' | 'discountPercentBp'>, currency: CurrencyCode): number {
  if (line.discountMinor !== undefined) return line.discountMinor;
  const pct = line.discountPercentBp;
  if (pct === undefined || !Number.isInteger(pct) || pct < 0 || pct > MAX_DISCOUNT_PERCENT_BP) return 0;
  const gross = line.unitPriceMinor * line.quantity;
  return Number.isSafeInteger(gross) && gross >= 0 ? discountFromPercent(gross, pct, currency) : 0;
}

/**
 * Computes one line (LI3.3–LI3.5). Throws RangeError on invalid input (check `lineInputProblem` first).
 * Line-total limits are checked separately (`lineLimitProblem`) so the API can return a field error.
 *
 * Who calls it (R1): the API, to compute and STORE every line (authoritative); the web ONLY for the live preview in the
 * Edit line dialog while a manager types a price or discount. Saved lines and all totals the web displays come from
 * the API (`TicketItemsResponse`, `TicketDetail.quote`), never from a client-side recomputation.
 */
export function computeLine(line: LineInput, opts: EngineOptions): LineAmounts {
  const problem = lineInputProblem(line, opts);
  if (problem) throw new RangeError(problem);
  const unit = roundingUnitMinor(opts.currency);
  const rate = line.taxClass === 'EXEMPT' ? 0 : line.rateMilliPct;
  const gross = line.unitPriceMinor * line.quantity;
  const discount = effectiveDiscountMinor(line, opts.currency);
  const afterDiscount = gross - discount;
  if (opts.pricesIncludeTax) {
    const net = rate === 0 ? afterDiscount : roundHalfUpDiv(BigInt(afterDiscount) * 100_000n, BigInt(100_000 + rate), unit);
    return { grossMinor: gross, discountMinor: discount, netMinor: net, taxMinor: afterDiscount - net, totalMinor: afterDiscount, rateMilliPct: rate };
  }
  const tax = roundHalfUpDiv(BigInt(afterDiscount) * BigInt(rate), 100_000n, unit);
  return { grossMinor: gross, discountMinor: discount, netMinor: afterDiscount, taxMinor: tax, totalMinor: afterDiscount + tax, rateMilliPct: rate };
}

/** LI1.7: "A line can't be more than 1,000,000" (null = fine). */
export function lineLimitProblem(amounts: Pick<LineAmounts, 'totalMinor' | 'grossMinor'>): string | null {
  return Math.max(amounts.totalMinor, amounts.grossMinor) > MAX_LINE_TOTAL_MINOR ? "A line can't be more than 1,000,000" : null;
}

/** A computed line as stored, plus its tax-row key. */
export interface TotalsLine {
  /** unit × qty before the discount, in the ticket's price mode (tax-inclusive when prices include tax). */
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
  discountMinor: number;
  taxClass: TaxClass;
  /** Snapshotted rate name, e.g. "VAT"; null for EXEMPT. */
  taxRateName: string | null;
  rateMilliPct: number;
}

export interface TaxRow {
  /** e.g. "VAT" */
  name: string;
  rateMilliPct: number;
  /** Σ net of the lines in this row (shown as "on £107.50" where useful). */
  netMinor: number;
  taxMinor: number;
}

export interface TicketTotals {
  /**
   * Review M1: Σ gross (price × qty before discounts, in the shop's price mode). This is the "Subtotal" row customers
   * see: exclusive shops show gross − discount + tax = total; inclusive shops show gross − discount = total (the tax
   * rows are "includes VAT …").
   */
  grossSubtotalMinor: number;
  /** Σ net (before tax, after discounts) */
  subtotalMinor: number;
  /** Σ discount (0 = row hidden) */
  discountTotalMinor: number;
  /** Σ tax */
  taxTotalMinor: number;
  /** One row per (rate name, rateMilliPct), highest rate first, then name. EXEMPT lines never appear. */
  taxLines: TaxRow[];
  /** Σ line totals */
  totalMinor: number;
  /** Σ net of EXEMPT lines (shown as "Exempt: £x" when > 0). */
  exemptNetMinor: number;
  lineCount: number;
}

/**
 * LI3.6: totals are sums of the stored line amounts (never re-rounded). A 0% non-exempt rate gets its own row
 * ("Sales tax 0%: $0.00"); EXEMPT lines don't.
 */
export function computeTicketTotals(lines: readonly TotalsLine[]): TicketTotals {
  const rows = new Map<string, TaxRow>();
  let gross = 0;
  let subtotal = 0;
  let discount = 0;
  let tax = 0;
  let total = 0;
  let exempt = 0;
  for (const l of lines) {
    gross += l.grossMinor;
    subtotal += l.netMinor;
    discount += l.discountMinor;
    tax += l.taxMinor;
    total += l.totalMinor;
    if (l.taxClass === 'EXEMPT') {
      exempt += l.netMinor;
      continue;
    }
    const name = l.taxRateName ?? 'Tax';
    const key = `${l.rateMilliPct}\u0000${name}`;
    const row = rows.get(key) ?? { name, rateMilliPct: l.rateMilliPct, netMinor: 0, taxMinor: 0 };
    row.netMinor += l.netMinor;
    row.taxMinor += l.taxMinor;
    rows.set(key, row);
  }
  const taxLines = [...rows.values()].sort((a, b) => b.rateMilliPct - a.rateMilliPct || a.name.localeCompare(b.name));
  return {
    grossSubtotalMinor: gross,
    subtotalMinor: subtotal,
    discountTotalMinor: discount,
    taxTotalMinor: tax,
    taxLines,
    totalMinor: total,
    exemptNetMinor: exempt,
    lineCount: lines.length,
  };
}

/** LI1.7: "The quote can't be more than 10,000,000" (null = fine). */
export function ticketTotalProblem(totals: Pick<TicketTotals, 'totalMinor'>): string | null {
  return totals.totalMinor > MAX_TICKET_TOTAL_MINOR ? "The quote can't be more than 10,000,000" : null;
}

/** Minimal tax-rate shape for picking a line's rate. */
export interface RateForPick {
  id: string;
  name: string;
  rateMilliPct: number;
  isDefaultGoods: boolean;
  isDefaultServices: boolean;
  archivedAt: string | Date | null;
}

export type PickedRate = { taxRateId: string | null; taxRateName: string | null; rateMilliPct: number };

/**
 * LI3.2: rate for a new line = the catalogue override if set and active, else the shop default for its class;
 * EXEMPT → no rate. Returns null when the class has no default (impossible by D1; API → 409 TAX_RATE_MISSING).
 * An archived override falls back to the class default (price-list warning badge, §1 edge cases).
 */
export function pickLineRate(taxClass: TaxClass, rates: readonly RateForPick[], overrideRateId?: string | null): PickedRate | null {
  if (taxClass === 'EXEMPT') return { taxRateId: null, taxRateName: null, rateMilliPct: 0 };
  const active = rates.filter((r) => !r.archivedAt);
  const override = overrideRateId ? active.find((r) => r.id === overrideRateId) : undefined;
  const chosen = override ?? active.find((r) => (taxClass === 'GOODS' ? r.isDefaultGoods : r.isDefaultServices));
  return chosen ? { taxRateId: chosen.id, taxRateName: chosen.name, rateMilliPct: chosen.rateMilliPct } : null;
}

// ---------- Wire shapes ----------

/** One tax row as sent to clients. */
export const TaxRowSchema = z.object({
  name: z.string(),
  rateMilliPct: z.number().int().min(0),
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
});
export type TaxRowSchema = z.infer<typeof TaxRowSchema>;

/**
 * Totals block as returned by the API (ticket Quote panel, quote revisions, print data, public page). Computed with
 * `computeTicketTotals` from the stored lines; `currency` is the ticket's (= shop's) currency;
 * `pricesIncludeTax` is the ticket's snapshot (B7), driving "includes VAT £21.50" vs "VAT 20%: £21.50".
 */
export const QuoteTotals = z.object({
  currency: z.enum(['USD', 'GBP', 'PKR']),
  pricesIncludeTax: z.boolean(),
  /**
   * Review M1: Σ price × qty before discounts, in the shop's price mode: the "Subtotal" row. Exclusive:
   * grossSubtotalMinor − discountTotalMinor + taxTotalMinor = totalMinor. Inclusive: grossSubtotalMinor −
   * discountTotalMinor = totalMinor (tax rows are "includes …").
   */
  grossSubtotalMinor: z.number().int(),
  /** Σ net (before tax, after discounts); the tax base. Not a display row on its own. */
  subtotalMinor: z.number().int(),
  discountTotalMinor: z.number().int(),
  taxTotalMinor: z.number().int(),
  taxLines: z.array(TaxRowSchema),
  totalMinor: z.number().int(),
  exemptNetMinor: z.number().int(),
  lineCount: z.number().int().min(0),
});
export type QuoteTotals = z.infer<typeof QuoteTotals>;

/**
 * Totals stored in a quote revision snapshot before review M1 have no `grossSubtotalMinor`: derive it from the
 * snapshot's lines (Σ line gross).
 */
export function withGrossSubtotal<T extends Omit<QuoteTotals, 'grossSubtotalMinor'> & { grossSubtotalMinor?: number }>(
  totals: T,
  lines: readonly { grossMinor: number }[],
): T & { grossSubtotalMinor: number } {
  if (typeof totals.grossSubtotalMinor === 'number') return totals as T & { grossSubtotalMinor: number };
  return { ...totals, grossSubtotalMinor: lines.reduce((s, l) => s + l.grossMinor, 0) };
}
