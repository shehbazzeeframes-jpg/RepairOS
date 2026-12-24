/**
 * Sprint 5 display helpers (spec sprint5 §0.2, §0.3, §4). Pure; unit-tested. Money out and negatives use U+2212.
 */
import {
  INVOICE_STATUS_LABELS,
  TICKET_PAYMENT_STATE_LABELS,
  type InvoiceStatus,
  type RegisterSessionRef,
  type TicketPaymentState,
  type WarrantyStatus,
} from '@repairos/contracts';
import { formatLocalDate, formatShortDate, formatTime, todayInZone, utcToZonedLocal, type ShopClock } from './timezone';

export const MINUS = '\u2212';
export type Money = (minor: number) => string;

/** "−$20.00" for money out. */
export const negMoney = (minor: number, money: Money) => `${MINUS}${money(Math.abs(minor))}`;

export function overShortText(minor: number, money: Money): string {
  if (minor === 0) return 'Matches';
  return minor < 0 ? `${MINUS}${money(-minor)} short` : `+${money(minor)} over`;
}

/** "Open since 09:02 · Sara" / "Open since yesterday 09:02" (> 18 h, `isStale`) / "Closed". */
export function sessionStatusText(s: Pick<RegisterSessionRef, 'openedAt' | 'openedByName' | 'isStale'> | null, shop: ShopClock, now = Date.now()): string {
  if (!s) return 'Closed';
  const time = formatTime(s.openedAt, shop);
  const day = utcToZonedLocal(s.openedAt, shop.timezone).slice(0, 10);
  const today = todayInZone(shop.timezone, now);
  if (s.isStale || day !== today) {
    const yesterday = new Date(`${today}T12:00:00Z`);
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const when = day === yesterday.toISOString().slice(0, 10) ? `yesterday ${time}` : `${formatShortDate(s.openedAt, shop)} ${time}`;
    return `Open since ${when}`;
  }
  return `Open since ${time} · ${s.openedByName}`;
}

/** "j•••@gmail.com" (the API also sends masked addresses; this is for typed ones). */
export function maskEmail(email: string): string {
  const [user = '', domain = ''] = email.split('@');
  if (!domain) return email;
  return `${user.slice(0, 1)}•••@${domain}`;
}

export const INVOICE_STATUS_VARIANT: Record<InvoiceStatus, 'success' | 'warning' | 'info' | 'neutral' | 'error'> = {
  PAID: 'success',
  PARTIALLY_PAID: 'warning',
  UNPAID: 'warning',
  PARTIALLY_REFUNDED: 'info',
  REFUNDED: 'neutral',
  VOID: 'error',
};

export function invoiceStatusLabel(status: InvoiceStatus, totalMinor?: number): string {
  if (status === 'PAID' && totalMinor === 0) return 'No charge';
  return INVOICE_STATUS_LABELS[status];
}

/** §0.3: "Deposit $50.00" / "Paid" / "To pay $40.00" / "Refunded"; null for NONE. */
export function paymentStateLabel(state: TicketPaymentState, amounts: { depositMinor?: number | null; balanceDueMinor?: number | null }, money: Money): string | null {
  switch (state) {
    case 'NONE':
      return null;
    case 'DEPOSIT':
      return amounts.depositMinor ? `Deposit ${money(amounts.depositMinor)}` : TICKET_PAYMENT_STATE_LABELS.DEPOSIT;
    case 'BALANCE_DUE':
      return amounts.balanceDueMinor ? `To pay ${money(amounts.balanceDueMinor)}` : TICKET_PAYMENT_STATE_LABELS.BALANCE_DUE;
    default:
      return TICKET_PAYMENT_STATE_LABELS[state];
  }
}

export const WARRANTY_BADGE: Record<Exclude<WarrantyStatus, 'NONE'>, { variant: 'success' | 'neutral'; label: string }> = {
  ACTIVE: { variant: 'success', label: 'Under warranty' },
  EXPIRED: { variant: 'neutral', label: 'Warranty ended' },
  REFUNDED: { variant: 'neutral', label: 'Refunded' },
};

/** "Under warranty until 12 Mar 2027 · 41 days left" / "Warranty ended 3 Jan 2027" / "Refunded" / "No warranty". */
export function warrantyText(w: { status: WarrantyStatus; endsOn: string | null; daysLeft: number | null }, locale: string, short = false): string {
  const date = w.endsOn ? formatLocalDate(w.endsOn, locale).replace(/^\w+,?\s/, '') : null;
  switch (w.status) {
    case 'ACTIVE':
      if (short) return date ? `Warranty until ${date}` : 'Under warranty';
      return `Under warranty${date ? ` until ${date}` : ''}${w.daysLeft !== null ? ` · ${w.daysLeft} ${w.daysLeft === 1 ? 'day' : 'days'} left` : ''}`;
    case 'EXPIRED':
      return `Warranty ended${date ? ` ${date}` : ''}`;
    case 'REFUNDED':
      return 'Refunded';
    default:
      return 'No warranty';
  }
}

/** "9 h 2 min". */
export function durationText(fromIso: string, toIso: string | null, now = Date.now()): string {
  const ms = (toIso ? Date.parse(toIso) : now) - Date.parse(fromIso);
  const mins = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

/** Minutes left of the FD void window ("Available for 6 more minutes"); null when passed or none. */
export function voidMinutesLeft(until: string | null, now = Date.now()): number | null {
  if (!until) return null;
  const left = Math.ceil((Date.parse(until) - now) / 60_000);
  return left > 0 ? left : null;
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
