/**
 * Tender drafts for the payment dialog, deposits, balance payments and give-backs (spec sprint5 §6.2–§6.3). Pure and
 * unit-tested. Display previews use the contract helpers (`computeChange`, `cashRound`, `looksLikeCardNumber`); the
 * server stays the truth for the amounts it stores.
 */
import {
  cashRound,
  computeChange,
  looksLikeCardNumber,
  type GiveBackTenderInput,
  type TenderInput,
} from '@repairos/contracts';

export type TenderDraft =
  | { method: 'CASH'; amountMinor: number; tenderedMinor: number; roundingMinor: number; changeMinor: number }
  | { method: 'CARD'; amountMinor: number; cardLast4: string | null; reference: string | null }
  | { method: 'OTHER'; otherMethodId: string; label: string; amountMinor: number; reference: string | null };

export const paidOf = (tenders: readonly TenderDraft[]): number => tenders.reduce((s, t) => s + t.amountMinor, 0);
export const remainingOf = (dueMinor: number, tenders: readonly TenderDraft[]): number => Math.max(0, dueMinor - paidOf(tenders));
export const changeOf = (tenders: readonly TenderDraft[]): number =>
  tenders.reduce((s, t) => s + (t.method === 'CASH' ? t.changeMinor : 0), 0);
export const roundingOf = (tenders: readonly TenderDraft[]): number =>
  tenders.reduce((s, t) => s + (t.method === 'CASH' ? t.roundingMinor : 0), 0);

/** What cash settles the rest ("Due in cash $24.95 (rounded −$0.02)"); `roundingMinor` 0 = no rounding. */
export function cashDue(remainingMinor: number, unitMinor: number | null): { dueMinor: number; roundingMinor: number } {
  if (remainingMinor <= 0) return { dueMinor: 0, roundingMinor: 0 };
  const r = cashRound(remainingMinor, unitMinor);
  return { dueMinor: r.roundedMinor, roundingMinor: r.roundingMinor };
}

export type CashResult = { ok: true; tender: Extract<TenderDraft, { method: 'CASH' }> } | { ok: false; message: string };

/**
 * A cash tender from what the customer hands over: settles the rest when it covers the (rounded) cash due, otherwise
 * it's a part payment of exactly what was handed over (never rounded). `allowChange` false (deposits capped below the
 * rest are still fine: change is given back).
 */
export function cashTender(tenderedMinor: number, remainingMinor: number, unitMinor: number | null, money: (n: number) => string): CashResult {
  if (!Number.isSafeInteger(tenderedMinor) || tenderedMinor <= 0) return { ok: false, message: 'Enter the cash received' };
  if (remainingMinor <= 0) return { ok: false, message: 'Nothing left to pay' };
  const due = cashDue(remainingMinor, unitMinor);
  const settles = tenderedMinor >= due.dueMinor;
  if (!settles && tenderedMinor >= remainingMinor) return { ok: false, message: `Due in cash ${money(due.dueMinor)}` };
  const amountMinor = settles ? remainingMinor : tenderedMinor;
  const r = computeChange({ amountMinor, tenderedMinor, remainingMinor, cashRoundingUnitMinor: unitMinor });
  if (!r.ok) return { ok: false, message: r.code === 'TENDER_INSUFFICIENT' ? 'Cash received is less than the cash amount.' : 'Check the amount' };
  return { ok: true, tender: { method: 'CASH', amountMinor: r.amountMinor, tenderedMinor: r.tenderedMinor, roundingMinor: r.roundingMinor, changeMinor: r.changeMinor } };
}

/** "Enter exactly 4 digits" for a non-empty last-4 that isn't 4 digits. */
export function last4Error(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  return /^\d{4}$/.test(s) ? null : 'Enter exactly 4 digits';
}

/** E15: a reference with a card-number-like run is refused and cleared by the field. */
export function referenceError(v: string): string | null {
  if (looksLikeCardNumber(v)) return "Don't enter the full card number";
  return v.trim().length > 40 ? 'Use 40 characters or fewer' : null;
}

/** Amount check for card/other tenders: > 0 and ≤ the rest (PAYMENT_EXCEEDS_BALANCE copy). */
export function amountError(amountMinor: number | null | undefined, maxMinor: number, money: (n: number) => string): string | null {
  if (amountMinor === null || amountMinor === undefined) return 'Enter an amount';
  if (amountMinor <= 0) return 'Enter an amount';
  if (amountMinor > maxMinor) return `Can't be more than ${money(maxMinor)}`;
  return null;
}

export function toTenderInput(t: TenderDraft): TenderInput {
  if (t.method === 'CASH') return { method: 'CASH', amountMinor: t.amountMinor, tenderedMinor: t.tenderedMinor };
  if (t.method === 'CARD') return { method: 'CARD', amountMinor: t.amountMinor, cardLast4: t.cardLast4, reference: t.reference };
  return { method: 'OTHER', otherMethodId: t.otherMethodId, amountMinor: t.amountMinor, reference: t.reference };
}

export function toGiveBackInput(t: TenderDraft): GiveBackTenderInput {
  if (t.method === 'CASH') return { method: 'CASH', amountMinor: t.amountMinor };
  if (t.method === 'CARD') return { method: 'CARD', amountMinor: t.amountMinor, cardLast4: t.cardLast4, reference: t.reference };
  return { method: 'OTHER', otherMethodId: t.otherMethodId, amountMinor: t.amountMinor, reference: t.reference };
}

export function methodText(t: Pick<TenderDraft, 'method'> & { cardLast4?: string | null; label?: string }): string {
  if (t.method === 'CASH') return 'Cash';
  if (t.method === 'CARD') return t.cardLast4 ? `Card …${t.cardLast4}` : 'Card';
  return t.label ?? 'Other';
}

/** "Cash · $100.00 · tendered $120.00" / "Card …4242 · $49.00 · ref 0391". */
export function tenderText(t: TenderDraft, money: (n: number) => string): string {
  const parts = [methodText(t), money(t.amountMinor)];
  if (t.method === 'CASH' && t.tenderedMinor !== t.amountMinor + t.roundingMinor) parts.push(`tendered ${money(t.tenderedMinor)}`);
  if (t.method === 'CASH' && t.roundingMinor) parts.push(`rounding ${signedMoney(t.roundingMinor, money)}`);
  if (t.method !== 'CASH' && t.reference) parts.push(`ref ${t.reference}`);
  return parts.join(' · ');
}

/** "+$0.02" / "−$0.02" (U+2212, never colour alone). */
export function signedMoney(minor: number, money: (n: number) => string): string {
  if (minor === 0) return money(0);
  return `${minor > 0 ? '+' : '−'}${money(Math.abs(minor))}`;
}

/** A give-back line ("Give back $30.00 cash" / "Refund $20.00 on your terminal (…4242)"). */
export function giveBackText(t: Pick<TenderDraft, 'method' | 'amountMinor'> & { cardLast4?: string | null; label?: string }, money: (n: number) => string): string {
  if (t.method === 'CASH') return `Give back ${money(t.amountMinor)} cash`;
  if (t.method === 'CARD') return `Refund ${money(t.amountMinor)} on your terminal${t.cardLast4 ? ` (…${t.cardLast4})` : ''}`;
  return `Give back ${money(t.amountMinor)} by ${t.label ?? 'other method'}`;
}
