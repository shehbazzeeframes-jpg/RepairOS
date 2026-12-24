import { z } from 'zod';
import { addCalendarDays, localDateInZone } from './due-dates';
import type { CountryCode, CurrencyCode } from './markets';
import {
  computeLine,
  computeTicketTotals,
  discountFromPercent,
  lineInputProblem,
  roundHalfUpDiv,
  roundingUnitMinor,
  type LineAmounts,
  type TaxClass,
  type TaxRow,
  type TicketTotals,
} from './tax-engine';

/**
 * Sprint 5 money helpers (story "Conventions", §3–§6, §9, E4/E7/E16/E20/E21/E33/E34). Pure functions, no I/O; unit
 * tested in `sales-helpers.test.ts` with US/UK/PK vectors.
 *
 * THE single place POS money is computed. The API stores what these return; the web and print templates display the
 * stored values and call these only for a live preview (Sprint 3 R1). Amounts are integer minor units of the shop
 * currency; PKR amounts are whole rupees (multiples of 100, B6). Everything builds on the Sprint 3 tax engine
 * (`computeLine`, `computeTicketTotals`), so tax is always per line, half-up, on the discounted price.
 */

// ---------- Documents and numbers (§5.1, E1, E17, E38) ----------

/** Zero-padding of invoice and credit-note numbers ("INV-00042"); longer numbers simply grow ("INV-123456"). */
export const DOCUMENT_NUMBER_PAD = 5;

/** `{prefix}{number padded to 5}`: formatDocumentNumber('INV-', 42) → "INV-00042". */
export function formatDocumentNumber(prefix: string, n: number): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('Document numbers start at 1');
  return `${prefix}${String(n).padStart(DOCUMENT_NUMBER_PAD, '0')}`;
}

/**
 * Lookup of an invoice / credit-note number typed or scanned with ANY prefix (§5.1.4, like `parseTicketNumberQuery`):
 * "INV-00042", "inv42", "#42", "42", "CN-7" → 42 (and the letters typed before it, upper-cased, without '-'/'#', as `prefix`). Null when the query
 * is not a number with an optional `[A-Za-z-#]{0,8}` prefix, or the number is out of range.
 */
export function parseDocumentNumberQuery(q: string): { number: number; prefix: string } | null {
  const m = /^\s*#?((?:[A-Za-z][A-Za-z0-9-]{0,7}?)?)-?0*(\d{1,9})\s*$/.exec(q);
  if (!m) return null;
  const number = Number(m[2]);
  if (!Number.isSafeInteger(number) || number < 1) return null;
  return { number, prefix: (m[1] ?? '').replace(/-+$/, '').toUpperCase() };
}

/** Shop-local business date (E33) of an instant: "YYYY-MM-DD" in the shop's timezone. */
export function businessDate(instant: Date, timeZone: string): string {
  return localDateInZone(instant, timeZone);
}

export const DocumentPaper = z.enum(['THERMAL_80', 'FULL_PAGE']);
export type DocumentPaper = z.infer<typeof DocumentPaper>;

/** Shop tax ids that decide the invoice title (ShopPrintSettings). */
export interface ShopTaxIds {
  vatNumber?: string | null;
  ntn?: string | null;
  strn?: string | null;
}

/**
 * Invoice title by market and registration (§8 PR1.2, E14):
 * US Receipt / Invoice; GB with a VAT number "VAT receipt" (thermal, simplified VAT invoice) / "VAT invoice";
 * PK with an STRN "Sales tax invoice" (both); otherwise Receipt (thermal) / Invoice (full page).
 */
export function invoiceTitle(country: CountryCode, taxIds: ShopTaxIds, paper: DocumentPaper): string {
  if (country === 'GB' && taxIds.vatNumber) return paper === 'THERMAL_80' ? 'VAT receipt' : 'VAT invoice';
  if (country === 'PK' && taxIds.strn) return 'Sales tax invoice';
  return paper === 'THERMAL_80' ? 'Receipt' : 'Invoice';
}

/** R5: the deposit receipt title in every market ("not a tax invoice"; E23 wording replaced by the ruling). */
export const DEPOSIT_RECEIPT_TITLE = 'Deposit receipt — not a tax invoice';

/** Credit-note title (§8 PR2.3): "Credit note CN-00007" on full page, "Refund receipt" on thermal. */
export function creditNoteTitle(numberDisplay: string | null, paper: DocumentPaper): string {
  if (paper === 'THERMAL_80' || !numberDisplay) return 'Refund receipt';
  return `Credit note ${numberDisplay}`;
}

// ---------- Card data guard (E15) ----------

/**
 * True when the text holds a run of 12 or more digits, also when grouped by single spaces or dashes
 * ("4242 4242 4242 4242"): a full card number must never be stored (400 CARD_NUMBER_NOT_ALLOWED).
 */
export function looksLikeCardNumber(text: string | null | undefined): boolean {
  if (!text) return false;
  return /\d(?:[ -]?\d){11,}/.test(text);
}

// ---------- Order discount (CO3, E4) ----------

/**
 * Spreads an order discount over the lines in proportion to each line's amount after its own discount (E4).
 * Largest remainder in the currency's rounding unit (1 minor unit; 100 = whole rupees for PKR), ties to the earlier
 * line; zero-amount lines get nothing; no line gets more than its amount. Σ result = discountMinor exactly.
 *
 * `lineAmountsMinor[i]` = the line's gross − its own discount (≥ 0, a multiple of the rounding unit).
 * Throws RangeError when the discount is negative, not a multiple of the unit, or more than Σ amounts.
 */
export function allocateOrderDiscount(lineAmountsMinor: readonly number[], discountMinor: number, currency: CurrencyCode): number[] {
  const unit = roundingUnitMinor(currency);
  if (!Number.isSafeInteger(discountMinor) || discountMinor < 0) throw new RangeError('Order discount must be 0 or more');
  if (discountMinor % unit !== 0) throw new RangeError('Use a whole amount');
  for (const a of lineAmountsMinor) {
    if (!Number.isSafeInteger(a) || a < 0 || a % unit !== 0) throw new RangeError('Line amounts must be whole, non-negative amounts');
  }
  const units = lineAmountsMinor.map((a) => BigInt(a / unit));
  const totalUnits = units.reduce((s, u) => s + u, 0n);
  const discountUnits = BigInt(discountMinor / unit);
  if (discountUnits > totalUnits) throw new RangeError("The discount can't be more than the sale");
  if (discountUnits === 0n) return lineAmountsMinor.map(() => 0);
  const shares = units.map((u) => (discountUnits * u) / totalUnits);
  const remainders = units.map((u, i) => ({ i, r: (discountUnits * u) % totalUnits }));
  let left = discountUnits - shares.reduce((s, x) => s + x, 0n);
  // Largest remainder first; ties → earlier line (stable by index).
  remainders.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (const { i, r } of remainders) {
    if (left === 0n) break;
    if (r === 0n) continue;
    shares[i] = shares[i]! + 1n;
    left -= 1n;
  }
  return shares.map((s) => Number(s) * unit);
}

/** Order discount input (CO3): an amount, or a percentage in basis points of the after-line-discount gross. */
export interface OrderDiscountSpec {
  amountMinor?: number;
  percentBp?: number;
}

/**
 * CO3.3–4: the order discount amount. A percentage becomes an amount once (`discountFromPercent` of the cart's
 * after-line-discount gross, whole rupees for PKR); an amount is used as is. Null when it exceeds the base.
 */
export function orderDiscountAmount(spec: OrderDiscountSpec | null | undefined, baseMinor: number, currency: CurrencyCode): number | null {
  if (!spec) return 0;
  const amount = spec.amountMinor !== undefined ? spec.amountMinor : spec.percentBp !== undefined ? discountFromPercent(baseMinor, spec.percentBp, currency) : 0;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > baseMinor) return null;
  if (amount % roundingUnitMinor(currency) !== 0) return null;
  return amount;
}

/** One sale line for `computeSale` (snapshot values: price, own discount, tax class and rate). */
export interface SaleLineInput {
  quantity: number;
  unitPriceMinor: number;
  /** The line's own discount amount (LI2 / B3), ≥ 0. */
  lineDiscountMinor: number;
  taxClass: TaxClass;
  /** Snapshotted rate name, null for EXEMPT. */
  taxRateName: string | null;
  rateMilliPct: number;
}

export interface SaleLineAmounts extends LineAmounts {
  lineDiscountMinor: number;
  /** This line's share of the order discount (E4). */
  orderDiscountShareMinor: number;
}

export interface SaleTotals extends TicketTotals {
  lineDiscountMinor: number;
  orderDiscountMinor: number;
}

/**
 * The whole sale (CO1.6, CO3, E4): allocates the order discount, then computes each line with `computeLine` on its
 * total discount (own + share), so tax is on the discounted price; totals are plain sums (`computeTicketTotals`).
 * `orderDiscountMinor` is the already-resolved amount (`orderDiscountAmount`). Throws RangeError on invalid lines.
 */
export function computeSale(
  lines: readonly SaleLineInput[],
  orderDiscountMinor: number,
  opts: { pricesIncludeTax: boolean; currency: CurrencyCode },
): { lines: SaleLineAmounts[]; totals: SaleTotals } {
  const afterLine = lines.map((l) => {
    const problem = lineInputProblem({ ...l, discountMinor: l.lineDiscountMinor }, opts);
    if (problem) throw new RangeError(problem);
    return l.unitPriceMinor * l.quantity - l.lineDiscountMinor;
  });
  const shares = allocateOrderDiscount(afterLine, orderDiscountMinor, opts.currency);
  const computed = lines.map((l, i): SaleLineAmounts => {
    const amounts = computeLine(
      { quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, discountMinor: l.lineDiscountMinor + shares[i]!, taxClass: l.taxClass, rateMilliPct: l.rateMilliPct },
      opts,
    );
    return { ...amounts, lineDiscountMinor: l.lineDiscountMinor, orderDiscountShareMinor: shares[i]! };
  });
  const totals = computeTicketTotals(
    computed.map((c, i) => ({ ...c, taxClass: lines[i]!.taxClass, taxRateName: lines[i]!.taxClass === 'EXEMPT' ? null : lines[i]!.taxRateName })),
  );
  return {
    lines: computed,
    totals: { ...totals, lineDiscountMinor: lines.reduce((s, l) => s + l.lineDiscountMinor, 0), orderDiscountMinor },
  };
}

// ---------- Cash: rounding and change (PY1.2, PY2, E7) ----------

/** Shop cash-rounding units allowed per currency (null = none). */
export const CASH_ROUNDING_UNITS: Record<CurrencyCode, readonly number[]> = { USD: [5], GBP: [5], PKR: [500, 1000] };

/**
 * Rounds a cash amount half-up to the shop's cash rounding unit (E7): $24.98 → $25.00 (+2), $24.97 → $24.95 (−2).
 * `unitMinor` null/0/1 = no rounding. Returns the amount to take in cash and the signed rounding.
 */
export function cashRound(amountMinor: number, unitMinor: number | null | undefined): { roundedMinor: number; roundingMinor: number } {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new RangeError('Cash amounts are 0 or more');
  if (!unitMinor || unitMinor <= 1) return { roundedMinor: amountMinor, roundingMinor: 0 };
  const roundedMinor = roundHalfUpDiv(BigInt(amountMinor), 1n, unitMinor);
  return { roundedMinor, roundingMinor: roundedMinor - amountMinor };
}

export interface CashTenderInput {
  /** What this tender pays towards the sale/balance (≤ remaining). */
  amountMinor: number;
  /** Cash handed over by the customer. */
  tenderedMinor: number;
  /** What is still to pay before this tender. */
  remainingMinor: number;
  /** ShopSalesSettings.cashRoundingUnitMinor (null = none). */
  cashRoundingUnitMinor: number | null;
}

export type CashTenderResult =
  | {
      ok: true;
      /** Stored as `payments.amountMinor` (counts against the balance; the invoice total never changes). */
      amountMinor: number;
      /** Signed; non-zero only when the cash settles the whole remaining amount (PY2.1, PY2.3). */
      roundingMinor: number;
      /** Cash the customer actually owes for this tender (amount + rounding). */
      cashDueMinor: number;
      tenderedMinor: number;
      changeMinor: number;
      settles: boolean;
    }
  | { ok: false; code: 'PAYMENT_EXCEEDS_BALANCE' | 'TENDER_INSUFFICIENT' | 'VALIDATION_FAILED' };

/**
 * PY1.2 / PY2: a cash tender. When it settles the whole remaining amount (`amountMinor === remainingMinor`), the cash
 * due is `cashRound`ed and the difference is the payment's `roundingMinor`; a part payment is never rounded. Change =
 * tendered − cash due (change is only ever given from cash). Tendered less than the cash due → TENDER_INSUFFICIENT;
 * an amount above the remaining → PAYMENT_EXCEEDS_BALANCE.
 */
export function computeChange(t: CashTenderInput): CashTenderResult {
  const ints = [t.amountMinor, t.tenderedMinor, t.remainingMinor];
  if (ints.some((x) => !Number.isSafeInteger(x) || x < 0) || t.amountMinor === 0) return { ok: false, code: 'VALIDATION_FAILED' };
  if (t.amountMinor > t.remainingMinor) return { ok: false, code: 'PAYMENT_EXCEEDS_BALANCE' };
  const settles = t.amountMinor === t.remainingMinor;
  const { roundedMinor, roundingMinor } = settles ? cashRound(t.amountMinor, t.cashRoundingUnitMinor) : { roundedMinor: t.amountMinor, roundingMinor: 0 };
  if (t.tenderedMinor < roundedMinor) return { ok: false, code: 'TENDER_INSUFFICIENT' };
  return { ok: true, amountMinor: t.amountMinor, roundingMinor, cashDueMinor: roundedMinor, tenderedMinor: t.tenderedMinor, changeMinor: t.tenderedMinor - roundedMinor, settles };
}

// ---------- Payments, invoice balance and status (§4, §5.2, E21, E22) ----------

export const PaymentKind = z.enum(['SALE', 'DEPOSIT', 'DEPOSIT_RETURN', 'REFUND']);
export type PaymentKind = z.infer<typeof PaymentKind>;
export const PaymentMethod = z.enum(['CASH', 'CARD', 'OTHER']);
export type PaymentMethod = z.infer<typeof PaymentMethod>;
export const InvoiceStatus = z.enum(['PAID', 'PARTIALLY_PAID', 'UNPAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'VOID']);
export type InvoiceStatus = z.infer<typeof InvoiceStatus>;
export const INVOICE_STATUS_LABELS: Record<InvoiceStatus, string> = {
  PAID: 'Paid',
  PARTIALLY_PAID: 'Partly paid',
  UNPAID: 'Unpaid',
  PARTIALLY_REFUNDED: 'Partly refunded',
  REFUNDED: 'Refunded',
  VOID: 'Void',
};

/** A payment row as the balance needs it (signed amount: + money in, − money out). */
export interface PaymentForBalance {
  kind: PaymentKind;
  amountMinor: number;
}

export interface InvoiceBalanceInput {
  totalMinor: number;
  depositsAppliedMinor: number;
  /** Σ refunds.totalMinor of the invoice (credit notes). */
  creditedMinor: number;
  /** Payment rows linked to the invoice (SALE, DEPOSIT_RETURN at checkout, REFUND). */
  payments: readonly PaymentForBalance[];
  voided: boolean;
}

export interface InvoiceCached {
  /** Money received for the invoice: Σ SALE + deposits applied + Σ DEPOSIT_RETURN (negative) on the invoice. */
  paidMinor: number;
  creditedMinor: number;
  /** Money paid out by refunds: −Σ REFUND payments. */
  refundedMinor: number;
  /** max(0, total − credited − (paid − refunded)); 0 when void. */
  balanceDueMinor: number;
  status: InvoiceStatus;
}

/**
 * §5.2 / E21: the invoice's cached columns from its immutable rows. The database computes the same values in
 * `app_invoice_cached` (trigger on `invoices`, `recomputeInvoiceBalance` in @repairos/db); a test keeps them equal.
 * Status: VOID when voided; REFUNDED when everything is credited (total > 0); PARTIALLY_REFUNDED when something is;
 * else UNPAID (nothing paid, balance > 0) / PARTIALLY_PAID (balance > 0) / PAID.
 */
export function invoiceBalance(i: InvoiceBalanceInput): InvoiceCached {
  let sale = 0;
  let depositReturn = 0;
  let refundOut = 0;
  for (const p of i.payments) {
    if (p.kind === 'SALE') sale += p.amountMinor;
    else if (p.kind === 'DEPOSIT_RETURN') depositReturn += p.amountMinor;
    else if (p.kind === 'REFUND') refundOut += -p.amountMinor;
  }
  const paidMinor = sale + i.depositsAppliedMinor + depositReturn;
  const balance = i.voided ? 0 : Math.max(0, i.totalMinor - i.creditedMinor - (paidMinor - refundOut));
  let status: InvoiceStatus;
  if (i.voided) status = 'VOID';
  else if (i.totalMinor > 0 && i.creditedMinor >= i.totalMinor) status = 'REFUNDED';
  else if (i.creditedMinor > 0) status = 'PARTIALLY_REFUNDED';
  else if (balance > 0) status = paidMinor > 0 ? 'PARTIALLY_PAID' : 'UNPAID';
  else status = 'PAID';
  return { paidMinor, creditedMinor: i.creditedMinor, refundedMinor: refundOut, balanceDueMinor: balance, status };
}

// ---------- Ticket payment state (§5.4.6) ----------

export const TicketPaymentState = z.enum(['NONE', 'DEPOSIT', 'PAID', 'BALANCE_DUE', 'REFUNDED']);
export type TicketPaymentState = z.infer<typeof TicketPaymentState>;
export const TICKET_PAYMENT_STATE_LABELS: Record<TicketPaymentState, string> = {
  NONE: 'Not invoiced',
  DEPOSIT: 'Deposit',
  PAID: 'Paid',
  BALANCE_DUE: 'Balance due',
  REFUNDED: 'Refunded',
};

/**
 * Ticket payment state (denormalised on the ticket, `app_recompute_ticket_payment` in the database): with an active
 * (non-void) invoice → REFUNDED (fully credited) / BALANCE_DUE (balance > 0) / PAID; without one → DEPOSIT when net
 * deposits > 0, else NONE.
 */
export function ticketPaymentState(t: { invoice: { status: InvoiceStatus; balanceDueMinor: number } | null; netDepositMinor: number }): TicketPaymentState {
  if (t.invoice && t.invoice.status !== 'VOID') {
    if (t.invoice.status === 'REFUNDED') return 'REFUNDED';
    return t.invoice.balanceDueMinor > 0 ? 'BALANCE_DUE' : 'PAID';
  }
  return t.netDepositMinor > 0 ? 'DEPOSIT' : 'NONE';
}

/** Net deposits on a ticket = Σ DEPOSIT + Σ DEPOSIT_RETURN (negative) payments with that ticketId (E22). */
export function netDeposits(payments: readonly PaymentForBalance[]): number {
  return payments.reduce((s, p) => (p.kind === 'DEPOSIT' || p.kind === 'DEPOSIT_RETURN' ? s + p.amountMinor : s), 0);
}

/**
 * PY4.2 as ruled in R8 (G8): the deposit cap without a quote or estimate is a per-currency constant —
 * USD $100, GBP £100, PKR Rs 25,000.
 */
export const MAX_DEPOSIT_WITHOUT_QUOTE_MINOR: Record<CurrencyCode, number> = { USD: 10_000, GBP: 10_000, PKR: 2_500_000 };
/** PY edge cases: one tender ≤ 10,000,000 major units; cash tendered ≤ total + 100,000 major units. */
export const MAX_TENDER_MINOR = 10_000_000 * 100;
export const MAX_CASH_OVER_TENDER_MINOR = 100_000 * 100;

/** PY4.2: the most a new deposit may be (quote total − net deposits; the per-currency cap without a quote), never < 0. */
export function maxDepositMinor(quoteTotalMinor: number | null, netDepositMinor: number, currency: CurrencyCode): number {
  const cap = quoteTotalMinor === null ? MAX_DEPOSIT_WITHOUT_QUOTE_MINOR[currency] : quoteTotalMinor;
  return Math.max(0, cap - netDepositMinor);
}

// ---------- Voids (§6.1, E18, E19) ----------

export const FRONT_DESK_VOID_WINDOW_MINUTES = 10;
export const VoidNotAllowedReason = z.enum(['session_closed', 'has_refunds', 'too_late', 'not_creator', 'already_void']);
export type VoidNotAllowedReason = z.infer<typeof VoidNotAllowedReason>;

/**
 * VR1.1: void needs the invoice's session open, no refunds and no later payments, and `pos.refund` — or, without it,
 * being the creator within 10 minutes (E19). Later payments are reported as `has_refunds` (one message: "This sale
 * already has refunds or later payments").
 */
export function voidCheck(v: {
  voided: boolean;
  sessionOpen: boolean;
  hasRefunds: boolean;
  hasLaterPayments: boolean;
  canRefund: boolean;
  isCreator: boolean;
  issuedAt: Date;
  now: Date;
}): { ok: true } | { ok: false; reason: VoidNotAllowedReason } {
  if (v.voided) return { ok: false, reason: 'already_void' };
  if (!v.sessionOpen) return { ok: false, reason: 'session_closed' };
  if (v.hasRefunds || v.hasLaterPayments) return { ok: false, reason: 'has_refunds' };
  if (v.canRefund) return { ok: true };
  if (!v.isCreator) return { ok: false, reason: 'not_creator' };
  if (v.now.getTime() - v.issuedAt.getTime() > FRONT_DESK_VOID_WINDOW_MINUTES * 60_000) return { ok: false, reason: 'too_late' };
  return { ok: true };
}

/**
 * `InvoiceDetail.actions.void.until` (G10, D14): the end of the front-desk window for the creator without
 * `pos.refund`; null when the caller may void without a time limit or not at all.
 */
export function voidAvailableUntil(issuedAt: Date, opts: { canRefund: boolean; isCreator: boolean }): Date | null {
  if (opts.canRefund || !opts.isCreator) return null;
  return new Date(issuedAt.getTime() + FRONT_DESK_VOID_WINDOW_MINUTES * 60_000);
}

// ---------- Refunds (§6.2, E16, E20) ----------

/** An invoice line as a refund needs it (stored amounts). */
export interface RefundableLineInput {
  id: string;
  quantity: number;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
  taxClass: TaxClass;
  rateMilliPct: number;
}

/** Earlier refund lines of the same invoice line. */
export interface RefundedSoFar {
  quantity: number;
  netMinor: number;
  taxMinor: number;
  totalMinor: number;
}

export interface RefundableLine {
  invoiceLineId: string;
  quantitySold: number;
  quantityRefunded: number;
  quantityRemaining: number;
  netRemainingMinor: number;
  taxRemainingMinor: number;
  totalRemainingMinor: number;
}

/** "Refundable amount" per line (RF1.1): quantity and value still creditable after earlier refund lines. */
export function refundableLine(line: RefundableLineInput, earlier: readonly RefundedSoFar[]): RefundableLine {
  const sum = (f: (r: RefundedSoFar) => number) => earlier.reduce((s, r) => s + f(r), 0);
  const q = sum((r) => r.quantity);
  return {
    invoiceLineId: line.id,
    quantitySold: line.quantity,
    quantityRefunded: q,
    quantityRemaining: Math.max(0, line.quantity - q),
    netRemainingMinor: Math.max(0, line.netMinor - sum((r) => r.netMinor)),
    taxRemainingMinor: Math.max(0, line.taxMinor - sum((r) => r.taxMinor)),
    totalRemainingMinor: Math.max(0, line.totalMinor - sum((r) => r.totalMinor)),
  };
}

/**
 * Splits `amountMinor` over `parts` equal units by largest remainder in `unit` steps (ties to the earlier unit) and
 * returns the sum of units [from, from + count). Taking every unit returns exactly `amountMinor`.
 */
function unitSlice(amountMinor: number, parts: number, from: number, count: number, unit: number): number {
  const total = BigInt(amountMinor / unit);
  const n = BigInt(parts);
  const base = total / n;
  const extra = Number(total % n); // the first `extra` units get one more step
  let s = 0n;
  for (let k = from; k < from + count; k++) s += base + (k < extra ? 1n : 0n);
  return Number(s) * unit;
}

export type RefundLineRequest = { quantity: number; amountMinor?: undefined } | { amountMinor: number; quantity?: undefined };

export type RefundLineResult =
  | { ok: true; quantity: number; netMinor: number; taxMinor: number; totalMinor: number }
  | { ok: false; code: 'REFUND_EXCEEDS' | 'VALIDATION_FAILED' };

/**
 * Splits a credit `amountMinor` (tax included) into net and tax at the line's ORIGINAL rate (`computeLine` in
 * tax-inclusive arithmetic, whatever the invoice's price mode), clamped so neither part exceeds what is left of the
 * line. The caller guarantees `amountMinor` ≤ the line's remaining total.
 */
function splitCredit(line: RefundableLineInput, left: RefundableLine, amountMinor: number, currency: CurrencyCode): { netMinor: number; taxMinor: number } {
  if (amountMinor <= 0) return { netMinor: 0, taxMinor: 0 };
  const split = computeLine({ quantity: 1, unitPriceMinor: amountMinor, taxClass: line.taxClass, rateMilliPct: line.rateMilliPct }, { pricesIncludeTax: true, currency });
  let tax = Math.min(split.taxMinor, left.taxRemainingMinor, amountMinor);
  let net = amountMinor - tax;
  if (net > left.netRemainingMinor) {
    net = left.netRemainingMinor;
    tax = amountMinor - net;
  }
  return { netMinor: net, taxMinor: tax };
}

/**
 * RF1.3 (E16): the credit for one invoice line.
 * - Quantity refund (QA S5 BUG-02): the line's TOTAL is split over its units by largest remainder (in the currency's
 *   rounding unit) and the units after those already refunded are taken, so 1 of 3 × £9.99 credits £9.99. Net and tax
 *   are then derived at the original rate (as for an amount refund). The refund that takes the last remaining units
 *   takes exactly what is left of the line's net, tax and total, so refunding every unit returns the line exactly.
 *   Clamped to what earlier (amount) refunds left.
 * - Amount refund (`amountMinor` = the money credited, tax included): split into net and tax at the line's ORIGINAL
 *   rate, clamped so neither part exceeds what is left. `quantity` is 0.
 * A 0-value line (included part) refunds 0 (restock only).
 */
export function refundLineAmounts(line: RefundableLineInput, earlier: readonly RefundedSoFar[], req: RefundLineRequest, currency: CurrencyCode): RefundLineResult {
  const unit = roundingUnitMinor(currency);
  const left = refundableLine(line, earlier);
  if (req.quantity !== undefined) {
    if (!Number.isInteger(req.quantity) || req.quantity < 1) return { ok: false, code: 'VALIDATION_FAILED' };
    if (req.quantity > left.quantityRemaining) return { ok: false, code: 'REFUND_EXCEEDS' };
    if (req.quantity === left.quantityRemaining) {
      // The last units: whatever is left (net + tax = total for every stored refund line).
      const tax = Math.min(left.taxRemainingMinor, left.totalRemainingMinor);
      const net = Math.min(left.netRemainingMinor, left.totalRemainingMinor - tax);
      return { ok: true, quantity: req.quantity, netMinor: net, taxMinor: tax, totalMinor: net + tax };
    }
    const total = Math.min(unitSlice(line.totalMinor, line.quantity, left.quantityRefunded, req.quantity, unit), left.totalRemainingMinor);
    const { netMinor, taxMinor } = splitCredit(line, left, total, currency);
    return { ok: true, quantity: req.quantity, netMinor, taxMinor, totalMinor: total };
  }
  const amount = req.amountMinor;
  if (!Number.isSafeInteger(amount) || amount < 1 || amount % unit !== 0) return { ok: false, code: 'VALIDATION_FAILED' };
  if (amount > left.totalRemainingMinor) return { ok: false, code: 'REFUND_EXCEEDS' };
  const { netMinor, taxMinor } = splitCredit(line, left, amount, currency);
  return { ok: true, quantity: 0, netMinor, taxMinor, totalMinor: amount };
}

/** A payment row of the invoice for the refund tender proposal. */
export interface PaymentForRefund {
  id: string;
  kind: PaymentKind;
  method: PaymentMethod;
  otherMethodId: string | null;
  methodLabel: string;
  cardLast4: string | null;
  amountMinor: number;
  createdAt: string | Date;
}

export interface RefundableTender {
  paymentId: string;
  method: PaymentMethod;
  otherMethodId: string | null;
  methodLabel: string;
  cardLast4: string | null;
  /** Paid by this tender minus what earlier refunds already returned to its method (newest tenders first). */
  refundableMinor: number;
}

const methodKey = (p: { method: PaymentMethod; otherMethodId: string | null }) => `${p.method}:${p.otherMethodId ?? ''}`;
const timeOf = (d: string | Date) => (d instanceof Date ? d.getTime() : Date.parse(d));

/**
 * RF1.5 / E20: the invoice's original tenders, NEWEST FIRST, each with what can still go back to it. Earlier REFUND
 * payments are netted against tenders of the same method (and other-method id), newest tender first.
 */
export function refundableTenders(payments: readonly PaymentForRefund[]): RefundableTender[] {
  const order = (a: PaymentForRefund, b: PaymentForRefund) => timeOf(b.createdAt) - timeOf(a.createdAt) || (a.id < b.id ? 1 : -1);
  const sales = payments.filter((p) => p.kind === 'SALE' && p.amountMinor > 0).sort(order);
  const refunded = new Map<string, number>();
  for (const p of payments) if (p.kind === 'REFUND') refunded.set(methodKey(p), (refunded.get(methodKey(p)) ?? 0) - p.amountMinor);
  return sales.map((p) => {
    const k = methodKey(p);
    const taken = Math.min(p.amountMinor, refunded.get(k) ?? 0);
    refunded.set(k, (refunded.get(k) ?? 0) - taken);
    return { paymentId: p.id, method: p.method, otherMethodId: p.otherMethodId, methodLabel: p.methodLabel, cardLast4: p.cardLast4, refundableMinor: p.amountMinor - taken };
  });
}

export interface RefundSplit {
  /** Part of the credit that only reduces the invoice's balance due (E20; no money moves). */
  balanceReducedMinor: number;
  /** Money that goes back to the customer. */
  paidOutMinor: number;
  /** Proposed tenders (newest original first, card to card, cash to cash). */
  tenders: { method: PaymentMethod; otherMethodId: string | null; methodLabel: string; cardLast4: string | null; amountMinor: number }[];
  /** Paid out beyond what the original tenders can take (deposits applied, changed methods): proposed as cash. */
  unallocatedMinor: number;
}

/**
 * RF1.5 / E20: a credit first reduces the balance due; the rest is paid out, capped at the money received net of
 * earlier refunds (`netPaidMinor` = paidMinor − refundedMinor), proposed to the original tenders newest first; what the
 * tenders can't take (e.g. deposits applied) is proposed as cash.
 */
export function refundAllocation(creditMinor: number, balanceDueMinor: number, netPaidMinor: number, tenders: readonly RefundableTender[]): RefundSplit {
  const balanceReducedMinor = Math.min(creditMinor, Math.max(0, balanceDueMinor));
  const paidOutMinor = Math.min(creditMinor - balanceReducedMinor, Math.max(0, netPaidMinor));
  let left = paidOutMinor;
  const out: RefundSplit['tenders'] = [];
  for (const t of tenders) {
    if (left === 0) break;
    const take = Math.min(left, t.refundableMinor);
    if (take <= 0) continue;
    out.push({ method: t.method, otherMethodId: t.otherMethodId, methodLabel: t.methodLabel, cardLast4: t.cardLast4, amountMinor: take });
    left -= take;
  }
  if (left > 0) {
    const cash = out.find((t) => t.method === 'CASH');
    if (cash) cash.amountMinor += left;
    else out.push({ method: 'CASH', otherMethodId: null, methodLabel: 'Cash', cardLast4: null, amountMinor: left });
  }
  return { balanceReducedMinor, paidOutMinor, tenders: out, unallocatedMinor: left };
}

// ---------- Register: expected cash and the Z-report (§2, E11–E13) ----------

export const CashMovementKind = z.enum(['PAY_IN', 'PAY_OUT']);
export type CashMovementKind = z.infer<typeof CashMovementKind>;

/** A payment row for drawer arithmetic. Drawer effect of a CASH row = amountMinor + roundingMinor. */
export interface DrawerPayment {
  kind: PaymentKind;
  method: PaymentMethod;
  amountMinor: number;
  roundingMinor: number;
  /** A SALE payment of an invoice voided in the session: its cash was given back (VR1.3), so it nets to 0. */
  voided?: boolean;
}

/**
 * RG3.3: expected = opening float + cash taken (payments + rounding) − cash refunded + pay-ins − pay-outs. Voided sale
 * payments are left out (their cash went back to the customer).
 */
export function expectedCash(s: {
  openingFloatMinor: number;
  payments: readonly DrawerPayment[];
  cashMovements: readonly { kind: CashMovementKind; amountMinor: number }[];
}): number {
  let cash = s.openingFloatMinor;
  for (const p of s.payments) if (p.method === 'CASH' && !p.voided) cash += p.amountMinor + p.roundingMinor;
  for (const m of s.cashMovements) cash += m.kind === 'PAY_IN' ? m.amountMinor : -m.amountMinor;
  return cash;
}

export interface ZReportInput {
  openingFloatMinor: number;
  openingVarianceMinor: number | null;
  /** Invoices issued in the session (VOID ones included; their `voided` flag set). */
  invoices: readonly { totalMinor: number; lineDiscountMinor: number; orderDiscountMinor: number; balanceDueMinor: number; voided: boolean }[];
  /** Lines of NON-void invoices issued in the session (tax per rate). */
  invoiceLines: readonly { taxClass: TaxClass; taxRateName: string | null; rateMilliPct: number; netMinor: number; taxMinor: number }[];
  /** Refunds (credit notes and deposit refunds) recorded in the session. */
  refunds: readonly { kind: 'INVOICE' | 'DEPOSIT'; totalMinor: number }[];
  /** Lines of the session's invoice refunds (taxRateName null = exempt). */
  refundLines: readonly { taxRateName: string | null; rateMilliPct: number; netMinor: number; taxMinor: number }[];
  /** Every payment row recorded in the session. */
  payments: readonly (DrawerPayment & { otherMethodId: string | null; methodLabel: string })[];
  cashMovements: readonly { kind: CashMovementKind; amountMinor: number; reason: string }[];
  /** At close (null for a live X-report). */
  close: { countedCashMinor: number; cardTerminalTotalMinor: number | null; leftInDrawerMinor: number } | null;
}

export const ZReportTender = z.object({
  method: PaymentMethod,
  otherMethodId: z.string().nullable(),
  label: z.string(),
  takenMinor: z.number().int(),
  refundedMinor: z.number().int(),
  voidedMinor: z.number().int(),
  netMinor: z.number().int(),
});
export type ZReportTender = z.infer<typeof ZReportTender>;

const CountTotal = z.object({ count: z.number().int().min(0), totalMinor: z.number().int() });

/** RG4: the stored Z-report (session `zReport` jsonb, E13) and the live X-report. */
export const ZReportSummary = z.object({
  sales: z.object({
    invoices: CountTotal,
    voids: CountTotal,
    refunds: CountTotal,
    /** issued − voids − invoice refunds */
    netSalesMinor: z.number().int(),
    discountsMinor: z.number().int(),
    /** Σ invoice lines − Σ refund lines per (name, rate); exempt not listed. */
    taxRows: z.array(z.object({ name: z.string(), rateMilliPct: z.number().int(), netMinor: z.number().int(), taxMinor: z.number().int() })),
    depositsTakenMinor: z.number().int(),
    depositsReturnedMinor: z.number().int(),
  }),
  tenders: z.array(ZReportTender),
  card: z.object({ recordedMinor: z.number().int(), terminalTotalMinor: z.number().int().nullable(), differenceMinor: z.number().int().nullable() }),
  drawer: z.object({
    openingFloatMinor: z.number().int(),
    openingVarianceMinor: z.number().int().nullable(),
    cashSalesMinor: z.number().int(),
    cashDepositsMinor: z.number().int(),
    cashRefundsMinor: z.number().int(),
    cashVoidsMinor: z.number().int(),
    cashRoundingMinor: z.number().int(),
    payIns: z.array(z.object({ amountMinor: z.number().int(), reason: z.string() })),
    payOuts: z.array(z.object({ amountMinor: z.number().int(), reason: z.string() })),
    expectedMinor: z.number().int(),
    countedMinor: z.number().int().nullable(),
    overShortMinor: z.number().int().nullable(),
    leftInDrawerMinor: z.number().int().nullable(),
    removedMinor: z.number().int().nullable(),
  }),
  owed: CountTotal,
});
export type ZReportSummary = z.infer<typeof ZReportSummary>;

/**
 * RG4 (E13): the Z-report of a session from its own records only (X-report when `close` is null). Every block is a
 * plain sum, so the Z-report always equals the sum of the session's rows (DoD test).
 */
export function zReportSummary(z: ZReportInput): ZReportSummary {
  const live = z.invoices.filter((i) => !i.voided);
  const voids = z.invoices.filter((i) => i.voided);
  const invoiceRefunds = z.refunds.filter((r) => r.kind === 'INVOICE');
  const sum = <T>(xs: readonly T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
  const taxRows: TaxRow[] = [];
  const rowOf = (name: string, rate: number) => {
    let r = taxRows.find((t) => t.name === name && t.rateMilliPct === rate);
    if (!r) taxRows.push((r = { name, rateMilliPct: rate, netMinor: 0, taxMinor: 0 }));
    return r;
  };
  for (const l of z.invoiceLines) {
    if (l.taxClass === 'EXEMPT' || l.taxRateName === null) continue;
    const r = rowOf(l.taxRateName, l.rateMilliPct);
    r.netMinor += l.netMinor;
    r.taxMinor += l.taxMinor;
  }
  for (const l of z.refundLines) {
    if (l.taxRateName === null) continue;
    const r = rowOf(l.taxRateName, l.rateMilliPct);
    r.netMinor -= l.netMinor;
    r.taxMinor -= l.taxMinor;
  }
  taxRows.sort((a, b) => b.rateMilliPct - a.rateMilliPct || a.name.localeCompare(b.name));

  const tenderMap = new Map<string, ZReportTender>();
  for (const p of z.payments) {
    const k = methodKey(p);
    const t = tenderMap.get(k) ?? { method: p.method, otherMethodId: p.otherMethodId, label: p.methodLabel, takenMinor: 0, refundedMinor: 0, voidedMinor: 0, netMinor: 0 };
    if (p.amountMinor > 0) t.takenMinor += p.amountMinor;
    else t.refundedMinor += -p.amountMinor;
    if (p.voided && p.amountMinor > 0) t.voidedMinor += p.amountMinor;
    t.netMinor = t.takenMinor - t.refundedMinor - t.voidedMinor;
    tenderMap.set(k, t);
  }
  const methodOrder = { CASH: 0, CARD: 1, OTHER: 2 } as const;
  const tenders = [...tenderMap.values()].sort((a, b) => methodOrder[a.method] - methodOrder[b.method] || a.label.localeCompare(b.label));
  const cardRecorded = sum(tenders.filter((t) => t.method === 'CARD'), (t) => t.netMinor);
  const cash = z.payments.filter((p) => p.method === 'CASH');
  const expected = expectedCash(z);
  const terminal = z.close?.cardTerminalTotalMinor ?? null;
  return {
    sales: {
      invoices: { count: z.invoices.length, totalMinor: sum(z.invoices, (i) => i.totalMinor) },
      voids: { count: voids.length, totalMinor: sum(voids, (i) => i.totalMinor) },
      refunds: { count: invoiceRefunds.length, totalMinor: sum(invoiceRefunds, (r) => r.totalMinor) },
      netSalesMinor: sum(live, (i) => i.totalMinor) - sum(invoiceRefunds, (r) => r.totalMinor),
      discountsMinor: sum(live, (i) => i.lineDiscountMinor + i.orderDiscountMinor),
      taxRows,
      depositsTakenMinor: sum(z.payments.filter((p) => p.kind === 'DEPOSIT'), (p) => p.amountMinor),
      depositsReturnedMinor: -sum(z.payments.filter((p) => p.kind === 'DEPOSIT_RETURN'), (p) => p.amountMinor),
    },
    tenders,
    card: { recordedMinor: cardRecorded, terminalTotalMinor: terminal, differenceMinor: terminal === null ? null : terminal - cardRecorded },
    drawer: {
      openingFloatMinor: z.openingFloatMinor,
      openingVarianceMinor: z.openingVarianceMinor,
      cashSalesMinor: sum(cash.filter((p) => p.kind === 'SALE' && p.amountMinor > 0), (p) => p.amountMinor),
      cashDepositsMinor: sum(cash.filter((p) => p.kind === 'DEPOSIT'), (p) => p.amountMinor),
      cashRefundsMinor: -sum(cash.filter((p) => p.amountMinor < 0), (p) => p.amountMinor),
      cashVoidsMinor: sum(cash.filter((p) => p.voided && p.amountMinor > 0), (p) => p.amountMinor + p.roundingMinor),
      cashRoundingMinor: sum(cash.filter((p) => !p.voided), (p) => p.roundingMinor),
      payIns: z.cashMovements.filter((m) => m.kind === 'PAY_IN').map((m) => ({ amountMinor: m.amountMinor, reason: m.reason })),
      payOuts: z.cashMovements.filter((m) => m.kind === 'PAY_OUT').map((m) => ({ amountMinor: m.amountMinor, reason: m.reason })),
      expectedMinor: expected,
      countedMinor: z.close?.countedCashMinor ?? null,
      overShortMinor: z.close ? z.close.countedCashMinor - expected : null,
      leftInDrawerMinor: z.close?.leftInDrawerMinor ?? null,
      removedMinor: z.close ? z.close.countedCashMinor - z.close.leftInDrawerMinor : null,
    },
    owed: { count: live.filter((i) => i.balanceDueMinor > 0).length, totalMinor: sum(live, (i) => i.balanceDueMinor) },
  };
}

/** RG3.3: |over/short| above the shop threshold needs a note (400 CASH_VARIANCE_NOTE_REQUIRED). */
export function varianceNeedsNote(overShortMinor: number, thresholdMinor: number): boolean {
  return Math.abs(overShortMinor) > thresholdMinor;
}

/** RG3.4: default "leave in drawer" = min(counted, default float). */
export function defaultLeftInDrawer(countedCashMinor: number, defaultFloatMinor: number): number {
  return Math.max(0, Math.min(countedCashMinor, defaultFloatMinor));
}

/** RG1.2 / edge case: a session open longer than this shows a warning ("Open since yesterday 09:02"). */
export const SESSION_OPEN_WARNING_HOURS = 18;

// ---------- Warranty (§9, E34–E36) ----------

export const WarrantyStatus = z.enum(['ACTIVE', 'EXPIRED', 'NONE', 'REFUNDED']);
export type WarrantyStatus = z.infer<typeof WarrantyStatus>;
export const MAX_WARRANTY_DAYS = 730;

/** E34: the warranty's last covered day = business date + days ("YYYY-MM-DD"); null when there is no warranty. */
export function warrantyEndsOn(businessDateLocal: string, warrantyDays: number | null | undefined): string | null {
  if (!warrantyDays || warrantyDays <= 0) return null;
  if (!Number.isInteger(warrantyDays) || warrantyDays > MAX_WARRANTY_DAYS) throw new RangeError('Warranty days are 0–730');
  return addCalendarDays(businessDateLocal, warrantyDays);
}

/**
 * WA2.1: ACTIVE while today ≤ endsOn (the end date is still covered), EXPIRED after it, NONE without an end date,
 * REFUNDED when the line was refunded (RF2.3; wins over the dates). `daysLeft` counts today → endsOn (0 on the last day).
 */
export function warrantyStatus(endsOn: string | null, today: string, opts: { refunded?: boolean } = {}): { status: WarrantyStatus; daysLeft: number | null } {
  if (opts.refunded) return { status: 'REFUNDED', daysLeft: null };
  if (!endsOn) return { status: 'NONE', daysLeft: null };
  const days = Math.round((Date.parse(`${endsOn}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  return days >= 0 ? { status: 'ACTIVE', daysLeft: days } : { status: 'EXPIRED', daysLeft: null };
}

/** E35: the warranty days a part line snapshots: the product's value, else the shop default (0 = none). */
export function partWarrantyDays(productWarrantyDays: number | null | undefined, shopDefaultDays: number): number {
  return productWarrantyDays ?? shopDefaultDays;
}
