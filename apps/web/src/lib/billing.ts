'use client';

/*
 * Billing state on every page (spec sprint6 §0.3, §7, §8): the frame banner, `useCanWrite()` for every write control,
 * and the copy for both. Data comes from `GET /api/me` (`me.billing`); the copy lives here (G3: the banner is data).
 */

import {
  READ_ONLY_ALLOWED_ACTIONS,
  type BillingBanner,
  type EffectiveBillingStatus,
  type MeBilling,
  type ReadOnlyAllowedAction,
  type ReadOnlyReason,
} from '@repairos/contracts';
import { useSyncExternalStore } from 'react';
import { isApiRequestError } from './api';
import { useOnline } from './online';
import { useSession } from './shop-context';

/** Mirrors the API allow-list (G9) so reviewers can compare it with `@AllowedWhenReadOnly`. */
export { READ_ONLY_ALLOWED_ACTIONS };

/** The one read-only toast (D14): a write shortcut with no button to explain itself. */
export const READ_ONLY_TOAST = 'This shop is read-only. Nothing new can be added.';

/** §8.3 title of the banner inside a dialog whose save got 402 SHOP_READ_ONLY. */
export const READ_ONLY_DIALOG_TITLE = 'Not saved: this shop is now read-only';

export function useBilling(): MeBilling | null {
  const { me } = useSession();
  return me.billing ?? null;
}

export interface CanWrite {
  canWrite: boolean;
  reason?: ReadOnlyReason | 'OFFLINE';
  /** Tooltip for the disabled control ("" when it can write). */
  tooltip: string;
}

/** §8.1 tooltip copy. */
export function readOnlyTooltip(reason: ReadOnlyReason, isOwner: boolean): string {
  if (!isOwner) return 'Read-only: ask the owner to subscribe';
  return reason === 'PAYMENT_FAILED'
    ? 'Read-only: update the card in Settings → Billing to make changes'
    : 'Read-only: subscribe in Settings → Billing to make changes';
}

/** Pure core of `useCanWrite` (unit-tested). `action`: an allow-listed write (Close register, Clock out, …). */
export function canWriteFor(billing: Pick<MeBilling, 'mode' | 'reason' | 'isOwnerBilling' | 'allowedWhenReadOnly'> | null, online: boolean, action?: ReadOnlyAllowedAction): CanWrite {
  if (!online) return { canWrite: false, reason: 'OFFLINE', tooltip: "You're offline" };
  if (!billing || billing.mode === 'FULL') return { canWrite: true, tooltip: '' };
  const allowed: readonly string[] = billing.allowedWhenReadOnly.length ? billing.allowedWhenReadOnly : READ_ONLY_ALLOWED_ACTIONS;
  if (action && allowed.includes(action)) return { canWrite: true, tooltip: '' };
  const reason = billing.reason ?? 'TRIAL_ENDED';
  return { canWrite: false, reason, tooltip: readOnlyTooltip(reason, billing.isOwnerBilling) };
}

/** `{ canWrite, reason, tooltip }` for a write control (§8.1). Offline also blocks writes (§15.3). */
export function useCanWrite(action?: ReadOnlyAllowedAction): CanWrite {
  const billing = useBilling();
  const online = useOnline();
  return canWriteFor(billing, online, action);
}

export function isReadOnlyError(err: unknown): boolean {
  return isApiRequestError(err) && (err.status === 402 || err.body.code === 'SHOP_READ_ONLY');
}

// ---------- Dates ----------

/** "27 Dec" (GB/PK) / "Dec 27" (US) for a shop-local "YYYY-MM-DD"; with the year: "24 Jan 2027". */
export function billingDate(date: string, locale: string, withYear = false): string {
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) }).format(new Date(`${date.slice(0, 10)}T12:00:00Z`));
}

// ---------- Banner copy (§7) ----------

export interface BannerCopy {
  status: 'info' | 'warning';
  title: string;
  description: string;
  action: { label: string; href: string; kind: 'subscribe' | 'resume' | 'portal' } | null;
}

const READ_ONLY_SENTENCE = 'RepairOS is read-only: you can see, print and export everything, but nothing new can be added or changed.';

/** The copy of a billing banner for this viewer (owner = `billing.manage`). */
export function bannerCopy(b: BillingBanner, isOwner: boolean, locale: string): BannerCopy {
  const d = (withYear = false) => (b.date ? billingDate(b.date, locale, withYear) : '');
  const subscribe = isOwner ? { label: 'Subscribe', href: '/settings/billing', kind: 'subscribe' as const } : null;
  const portal = isOwner ? { label: 'Update card', href: '/settings/billing', kind: 'portal' as const } : null;
  switch (b.kind) {
    case 'TRIAL_ENDING': {
      const n = b.daysLeft ?? 0;
      return {
        status: b.tone,
        title: n === 1 ? 'Your trial ends tomorrow' : `Your trial ends in ${n} days`,
        description: isOwner
          ? `Subscribe to keep using RepairOS after ${d()}. Your data stays exactly as it is.`
          : `Ask the owner to subscribe so the shop keeps working after ${d()}.`,
        action: subscribe,
      };
    }
    case 'TRIAL_ENDS_TODAY':
      return {
        status: b.tone,
        title: 'Your trial ends today',
        description: isOwner
          ? 'At midnight RepairOS becomes read-only. Subscribe now to keep working tomorrow.'
          : 'At midnight RepairOS becomes read-only. Ask the owner to subscribe.',
        action: subscribe,
      };
    case 'TRIAL_ENDED':
      return {
        status: b.tone,
        title: 'Your trial has ended. Subscribe to keep working.',
        description: isOwner ? READ_ONLY_SENTENCE : `${READ_ONLY_SENTENCE} Ask the owner to subscribe.`,
        action: subscribe,
      };
    case 'CANCEL_SCHEDULED':
      return {
        status: b.tone,
        title: `Your subscription ends on ${d(true)}`,
        description: 'Everything works until then.',
        action: isOwner ? { label: 'Resume subscription', href: '/settings/billing#plan', kind: 'resume' } : null,
      };
    case 'PAYMENT_FAILED_GRACE':
      return {
        status: b.tone,
        title: `Payment failed. Update your card by ${d()} to avoid read-only mode.`,
        description: 'Stripe will try again. Your shop keeps working until then.',
        action: portal,
      };
    case 'BILLING_NEEDS_ATTENTION':
      return { status: b.tone, title: 'Billing needs attention. Ask the owner.', description: '', action: null };
    case 'PAYMENT_FAILED':
      return {
        status: b.tone,
        title: 'Payment failed. Update the card to unlock.',
        description: isOwner
          ? 'RepairOS is read-only until the payment goes through. Nothing has been deleted.'
          : 'RepairOS is read-only until the payment goes through. Nothing has been deleted. Ask the owner to update the card.',
        action: portal,
      };
    case 'CANCELED':
      return {
        status: b.tone,
        title: 'Your subscription has ended. Subscribe to keep working.',
        description: isOwner ? READ_ONLY_SENTENCE : `${READ_ONLY_SENTENCE} Ask the owner to subscribe.`,
        action: subscribe,
      };
    case 'COMPLIMENTARY_ENDING':
      return {
        status: b.tone,
        title: `Your complimentary period ends on ${d()}`,
        description: isOwner ? 'Subscribe to keep working after that.' : 'Ask the owner to subscribe.',
        action: subscribe,
      };
    case 'COMPLIMENTARY_ENDED':
      return {
        status: b.tone,
        title: 'Your complimentary period has ended. Subscribe to keep working.',
        description: isOwner ? READ_ONLY_SENTENCE : `${READ_ONLY_SENTENCE} Ask the owner to subscribe.`,
        action: subscribe,
      };
  }
}

// ---------- Dismissal (per user + shop, §7) ----------

const DISMISS_PREFIX = 'repairos.billingBanner';
const listeners = new Set<() => void>();

export function bannerDismissKey(userId: string, shopId: string, kind: string): string {
  return `${DISMISS_PREFIX}:${userId}:${shopId}:${kind}`;
}

/** Until when (shop-local date "YYYY-MM-DD", inclusive) the banner stays hidden. */
export function dismissUntil(dismiss: 'day' | 'week', todayLocal: string): string {
  if (dismiss === 'day') return todayLocal;
  const t = Date.parse(`${todayLocal}T00:00:00Z`) + 6 * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

export function isBannerDismissed(key: string, todayLocal: string): boolean {
  try {
    const until = window.localStorage.getItem(key);
    return !!until && until >= todayLocal;
  } catch {
    return false;
  }
}

export function dismissBanner(key: string, until: string): void {
  try {
    window.localStorage.setItem(key, until);
  } catch {
    // storage full or blocked: the banner just comes back
  }
  listeners.forEach((l) => l());
}

export function useBannerDismissed(key: string, todayLocal: string): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => isBannerDismissed(key, todayLocal),
    () => false,
  );
}

// ---------- Status text (§0.3) ----------

export type StatusDotVariant = 'accent' | 'success' | 'warning' | 'error' | 'neutral';

export interface StatusInput {
  status: EffectiveBillingStatus;
  trialDaysLeft: number | null;
  trialEndsAt?: string | null;
  /** Billing details only. */
  hasSubscription?: boolean;
  interval?: 'month' | 'year' | null;
  cancelAt?: string | null;
  graceEndsAt?: string | null;
  readOnlySince?: string | null;
  complimentaryUntil?: string | null;
  nextPaymentDate?: string | null;
}

/** `BillingStatusText` content: dot variant + words. */
export function billingStatusText(s: StatusInput, locale: string): { variant: StatusDotVariant; text: string } {
  const date = (iso: string | null | undefined, withYear = false) => (iso ? billingDate(iso, locale, withYear) : '');
  switch (s.status) {
    case 'TRIALING':
      if (s.hasSubscription && s.cancelAt) return { variant: 'warning', text: `Subscribed · cancels on ${date(s.cancelAt, true)}` };
      if (s.hasSubscription) return { variant: 'success', text: `Subscribed${s.nextPaymentDate ? ` · first payment ${date(s.nextPaymentDate)}` : ''}` };
      if (s.trialDaysLeft === 0) return { variant: 'accent', text: 'Trial · ends today' };
      return { variant: 'accent', text: `Trial · ${s.trialDaysLeft ?? 0} ${s.trialDaysLeft === 1 ? 'day' : 'days'} left` };
    case 'ACTIVE':
      if (s.cancelAt) return { variant: 'warning', text: `Cancels on ${date(s.cancelAt, true)}` };
      return { variant: 'success', text: s.interval === 'year' ? 'Active · Annual' : s.interval === 'month' ? 'Active · Monthly' : 'Active' };
    case 'PAST_DUE':
      if (s.readOnlySince) return { variant: 'error', text: 'Read-only · payment failed' };
      return { variant: 'warning', text: `Payment failed${s.graceEndsAt ? ` · update your card by ${date(s.graceEndsAt)}` : ''}` };
    case 'UNPAID':
      return { variant: 'error', text: 'Read-only · payment failed' };
    case 'TRIAL_ENDED':
      return { variant: 'error', text: `Read-only · trial ended${s.trialEndsAt ? ` ${date(s.trialEndsAt)}` : ''}` };
    case 'CANCELED':
      return { variant: 'error', text: `Read-only · subscription ended${s.readOnlySince ? ` ${date(s.readOnlySince)}` : ''}` };
    case 'COMPLIMENTARY':
      return { variant: 'success', text: s.complimentaryUntil ? `Complimentary until ${date(s.complimentaryUntil, true)}` : 'Complimentary' };
    case 'COMPLIMENTARY_ENDED':
      return { variant: 'error', text: 'Read-only · complimentary period ended' };
  }
}

/** The short user-menu badge (§0.3), or null when the state has none for this viewer. */
export function billingBadge(b: Pick<MeBilling, 'mode' | 'status' | 'trialDaysLeft' | 'banner' | 'isOwnerBilling'>, locale: string): { variant: 'info' | 'warning' | 'error'; label: string } | null {
  if (b.mode === 'READ_ONLY') return { variant: 'error', label: 'Read-only' };
  if (b.status === 'TRIALING' && b.trialDaysLeft !== null) {
    return { variant: 'info', label: b.trialDaysLeft === 0 ? 'Trial · ends today' : `Trial · ${b.trialDaysLeft} ${b.trialDaysLeft === 1 ? 'day' : 'days'} left` };
  }
  if (b.isOwnerBilling && b.banner?.kind === 'CANCEL_SCHEDULED' && b.banner.date) return { variant: 'warning', label: `Cancels ${billingDate(b.banner.date, locale)}` };
  if (b.isOwnerBilling && b.status === 'PAST_DUE') return { variant: 'warning', label: 'Payment failed' };
  return null;
}

/**
 * §8.2 for menu items (MoreMenu / DropdownMenu options): a write item stays visible but disabled in read-only (or
 * offline), with the reason as its description, like `WriteButton`'s tooltip.
 */
export function gateWriteItem<T extends object>(w: CanWrite, item: T): T & { isDisabled?: boolean; description?: string } {
  return w.canWrite ? item : { ...item, isDisabled: true, description: w.tooltip };
}
