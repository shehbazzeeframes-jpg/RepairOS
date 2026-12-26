/**
 * Sprint 5 money-write plumbing shared by checkout, deposits, payments, voids and refunds (story §3–§6):
 * the required Idempotency-Key (R1, E29), the open register session (E8), tender resolution (PY1, PY2, E7, E15) and
 * small formatting helpers. Lock order: packages/db/README.md "Sprint 5 lock order".
 */
import {
  type CurrencyCode,
  computeChange,
  formatDocumentNumber,
  looksLikeCardNumber,
  MAX_CASH_OVER_TENDER_MINOR,
  PAYMENT_METHOD_LABELS,
  type PaymentMethod,
  roundingUnitMinor,
  type SalesIdempotencyScope,
  businessDate,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { apiError, validationFailed } from '../common/errors';
import type { PrismaService } from '../prisma/prisma.service';
import { requireSalesKey, runIdempotent } from '../registers/idempotency';
import { firstName } from '../registers/session-read';
import { lockRegisterSession } from '../repair/locks';

export { firstName, requireSalesKey, runIdempotent };

// ---------- Idempotency (R1): the shared registers helpers ----------

export interface MoneyResult<T> {
  status: number;
  body: T;
  resultId?: string | null;
  /** Actor-neutral facts kept with the key for a replay (see `IdempotentWork.stored`). */
  stored?: Record<string, unknown>;
}

/**
 * One money transaction with its key: `requireSalesKey` + `runIdempotent` (claim first, replay, 422 on mismatch,
 * complete in-tx) from registers/idempotency.ts. Retried as a whole on deadlock / TxRetryError (the claim rolls back
 * too). `request` is what is hashed: route params plus the parsed body. `replay` re-renders a completed key's response
 * for the current actor from its result id (in the same transaction).
 */
export async function moneyTx<T>(
  prisma: PrismaService,
  actor: Actor,
  scope: SalesIdempotencyScope,
  header: string | undefined,
  request: unknown,
  fn: (tx: ScopedTx) => Promise<MoneyResult<T>>,
  replay: (tx: ScopedTx, resultId: string, stored: Record<string, unknown>) => Promise<T>,
): Promise<MoneyResult<T>> {
  const key = requireSalesKey(header);
  return prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx((tx) =>
    runIdempotent<T>(tx, { shopId: actor.shopId, userId: actor.userId, scope, key, request }, () => fn(tx), (resultId, stored) => {
      if (!resultId) throw new Error(`Idempotency key of ${scope} has no result id`);
      return replay(tx, resultId, stored);
    }),
  );
}

/** Reads an actor-neutral fact stored with a key (`fallback` when an older key lacks it). */
export function storedValue<V>(stored: Record<string, unknown>, field: string, fallback: V): V {
  return field in stored ? (stored[field] as V) : fallback;
}

// ---------- Register session (E8) ----------

export interface OpenSession {
  id: string;
  registerId: string;
  number: number;
  registerName: string;
}

/**
 * Level 1d FOR SHARE on the session money is recorded in: not found → 409 REGISTER_SESSION_REQUIRED, closed → 409
 * REGISTER_SESSION_CLOSED. Holding FOR SHARE keeps a close from committing until this transaction ends.
 */
export async function requireOpenSession(tx: ScopedTx, sessionId: string | null | undefined): Promise<OpenSession> {
  if (!sessionId) throw apiError('REGISTER_SESSION_REQUIRED');
  const locked = await lockRegisterSession(tx, sessionId, 'share');
  if (!locked) throw apiError('REGISTER_SESSION_REQUIRED');
  const s = await tx.registerSession.findFirst({ where: { id: sessionId }, select: { id: true, registerId: true, number: true } });
  const reg = await tx.register.findFirst({ where: { id: locked.registerId }, select: { name: true } });
  if (locked.status !== 'OPEN') throw apiError('REGISTER_SESSION_CLOSED', { register: reg?.name ?? 'The register' });
  return { id: s!.id, registerId: s!.registerId, number: s!.number, registerName: reg?.name ?? '' };
}

// ---------- Sales settings ----------

export interface SalesSettingsRow {
  invoicePrefix: string;
  creditNotePrefix: string;
  /** `systemKey` marks system methods (Sprint 7: PAID_BEFORE_REPAIROS). */
  otherPaymentMethods: { id: string; label: string; active: boolean; systemKey?: string }[];
  cashRoundingUnitMinor: number | null;
  afterCheckoutPrint: 'NONE' | 'THERMAL_80' | 'FULL_PAGE';
  defaultProductWarrantyDays: number;
}

export async function salesSettings(tx: ScopedTx): Promise<SalesSettingsRow> {
  const s = await tx.shopSalesSettings.findFirst();
  const methods = Array.isArray(s?.otherPaymentMethods) ? (s!.otherPaymentMethods as SalesSettingsRow['otherPaymentMethods']) : [];
  return {
    invoicePrefix: s?.invoicePrefix ?? 'INV-',
    creditNotePrefix: s?.creditNotePrefix ?? 'CN-',
    otherPaymentMethods: methods,
    cashRoundingUnitMinor: s?.cashRoundingUnitMinor ?? null,
    afterCheckoutPrint: (s?.afterCheckoutPrint ?? 'THERMAL_80') as SalesSettingsRow['afterCheckoutPrint'],
    defaultProductWarrantyDays: s?.defaultProductWarrantyDays ?? 90,
  };
}

// ---------- Tenders (PY1, PY2, E15) ----------

export type TenderIn =
  | { method: 'CASH'; amountMinor: number; tenderedMinor: number }
  | { method: 'CARD'; amountMinor: number; cardLast4?: string | null; reference?: string | null }
  | { method: 'OTHER'; otherMethodId: string; amountMinor: number; reference?: string | null };

export type GiveBackIn =
  | { method: 'CASH'; amountMinor: number }
  | { method: 'CARD'; amountMinor: number; cardLast4?: string | null; reference?: string | null }
  | { method: 'OTHER'; otherMethodId: string; amountMinor: number; reference?: string | null };

/** A payment row to insert (amount signed by the caller's kind). */
export interface TenderRow {
  method: PaymentMethod;
  otherMethodId: string | null;
  methodLabel: string;
  amountMinor: number;
  tenderedMinor: number | null;
  changeMinor: number | null;
  roundingMinor: number;
  cardLast4: string | null;
  reference: string | null;
}

export interface MoneyFormat {
  currency: CurrencyCode;
  locale: string;
}

export function fmtMoney(minor: number, m: MoneyFormat): string {
  try {
    return new Intl.NumberFormat(m.locale, { style: 'currency', currency: m.currency }).format(minor / 100);
  } catch {
    return `${m.currency} ${(minor / 100).toFixed(2)}`;
  }
}

function methodOf(
  t: { method: PaymentMethod; otherMethodId?: string },
  settings: SalesSettingsRow,
  path: (string | number)[],
): { otherMethodId: string | null; methodLabel: string } {
  if (t.method !== 'OTHER') return { otherMethodId: null, methodLabel: PAYMENT_METHOD_LABELS[t.method] };
  const m = settings.otherPaymentMethods.find((x) => x.id === t.otherMethodId);
  if (!m || !m.active) throw apiError('PAYMENT_METHOD_UNKNOWN', { label: m?.label ?? 'This method' }, undefined, { path });
  return { otherMethodId: m.id, methodLabel: m.label.slice(0, 30) };
}

function cardFields(t: { method: PaymentMethod; cardLast4?: string | null; reference?: string | null }) {
  const reference = t.reference ? t.reference.trim() || null : null;
  // E15: a full card number is never stored (12+ digits in a row, spaces/dashes allowed).
  if (looksLikeCardNumber(reference)) throw apiError('CARD_NUMBER_NOT_ALLOWED');
  return { cardLast4: t.method === 'CARD' ? (t.cardLast4 ?? null) : null, reference };
}

function wholeAmount(amountMinor: number, currency: CurrencyCode, path: (string | number)[]) {
  if (amountMinor % roundingUnitMinor(currency) !== 0) throw validationFailed([{ path, message: 'Use a whole amount' }]);
}

/**
 * Money in (sale, deposit, later payment). Tenders apply in order against `dueMinor`: card/other can't exceed what is
 * still due (409 PAYMENT_EXCEEDS_BALANCE); cash settles with rounding (only when it pays the whole rest and
 * `roundingUnitMinor` is set) and change. Returns the rows and Σ amounts / change / rounding.
 */
export function resolveTenders(
  tenders: readonly TenderIn[],
  dueMinor: number,
  settings: SalesSettingsRow,
  money: MoneyFormat,
  opts: { rounding: boolean },
): { rows: TenderRow[]; paidMinor: number; changeMinor: number; roundingMinor: number } {
  const rows: TenderRow[] = [];
  let paid = 0;
  let change = 0;
  let rounding = 0;
  tenders.forEach((t, i) => {
    const path = ['tenders', i];
    wholeAmount(t.amountMinor, money.currency, [...path, 'amountMinor']);
    const remaining = Math.max(0, dueMinor - paid);
    const { otherMethodId, methodLabel } = methodOf(t, settings, path);
    if (t.amountMinor > remaining) {
      throw apiError('PAYMENT_EXCEEDS_BALANCE', { balance: fmtMoney(remaining, money) }, undefined, { balanceDueMinor: remaining });
    }
    if (t.method === 'CASH') {
      if (t.tenderedMinor > t.amountMinor + MAX_CASH_OVER_TENDER_MINOR) {
        throw validationFailed([{ path: [...path, 'tenderedMinor'], message: 'Check the cash received' }]);
      }
      const r = computeChange({
        amountMinor: t.amountMinor,
        tenderedMinor: t.tenderedMinor,
        remainingMinor: remaining,
        cashRoundingUnitMinor: opts.rounding ? settings.cashRoundingUnitMinor : null,
      });
      if (!r.ok) {
        if (r.code === 'PAYMENT_EXCEEDS_BALANCE') throw apiError(r.code, { balance: fmtMoney(remaining, money) }, undefined, { balanceDueMinor: remaining });
        if (r.code === 'TENDER_INSUFFICIENT') throw apiError(r.code);
        throw validationFailed([{ path, message: 'Check the cash amounts' }]);
      }
      rows.push({
        method: 'CASH',
        otherMethodId,
        methodLabel,
        amountMinor: r.amountMinor,
        tenderedMinor: r.tenderedMinor,
        changeMinor: r.changeMinor,
        roundingMinor: r.roundingMinor,
        cardLast4: null,
        reference: null,
      });
      change += r.changeMinor;
      rounding += r.roundingMinor;
    } else {
      rows.push({ method: t.method, otherMethodId, methodLabel, amountMinor: t.amountMinor, tenderedMinor: null, changeMinor: null, roundingMinor: 0, ...cardFields(t) });
    }
    paid += t.amountMinor;
  });
  return { rows, paidMinor: paid, changeMinor: change, roundingMinor: rounding };
}

/** Money out (deposit return, refund): positive amounts in, rows with NEGATIVE amounts out. */
export function resolveGiveBack(tenders: readonly GiveBackIn[], settings: SalesSettingsRow, money: MoneyFormat, field = 'tenders'): { rows: TenderRow[]; totalMinor: number } {
  const rows = tenders.map((t, i): TenderRow => {
    const path = [field, i];
    wholeAmount(t.amountMinor, money.currency, [...path, 'amountMinor']);
    const { otherMethodId, methodLabel } = methodOf(t, settings, path);
    const card = t.method === 'CASH' ? { cardLast4: null, reference: null } : cardFields(t);
    return { method: t.method, otherMethodId, methodLabel, amountMinor: -t.amountMinor, tenderedMinor: null, changeMinor: null, roundingMinor: 0, ...card };
  });
  return { rows, totalMinor: -rows.reduce((s, r) => s + r.amountMinor, 0) };
}

/** "Card …4242", "Cash", "JazzCash" (timeline `methods`). */
export function methodText(r: { methodLabel: string; cardLast4: string | null }): string {
  return r.cardLast4 ? `${r.methodLabel} …${r.cardLast4}` : r.methodLabel;
}

// ---------- Dates and names ----------

/** Shop-local business date (E33) as a `@db.Date` value and its "YYYY-MM-DD" string. */
export function businessDay(now: Date, timezone: string): { date: Date; local: string } {
  const local = businessDate(now, timezone);
  return { date: new Date(`${local}T00:00:00.000Z`), local };
}

export const localDateOf = (d: Date): string => d.toISOString().slice(0, 10);


export const documentNumber = (prefix: string, n: number) => formatDocumentNumber(prefix, n);

// ---------- Receipt emails (E31) ----------

/**
 * The address a receipt goes to when `email.send` is ticked: the typed one, else the customer's. Checked BEFORE any
 * money row is written (400 EMAIL_REQUIRED), so the receipt is queued in the same transaction and can't fail later.
 */
export function receiptAddress(email: { send: boolean; to?: string | null } | undefined, customerEmail: string | null | undefined): string | null {
  if (!email?.send) return null;
  const to = email.to?.trim() || customerEmail?.trim() || '';
  if (!to) throw apiError('EMAIL_REQUIRED');
  return to;
}
