import { z } from 'zod';
import { IsoDateTime, LocalDate, RecordVersion } from './common';
import { addCalendarDays, localDateInZone, zonedTimeToUtc } from './due-dates';
import { CountryCode, CurrencyCode } from './markets';
import { DEFAULT_SMS_SEGMENTS_PLAN, DEFAULT_SMS_SEGMENTS_TRIAL, type MessageTrigger } from './messaging';

/**
 * Sprint 6 Part B — billing (docs/stories/sprint6-reports-billing-polish.md B0–B11, decisions F18–F35, rulings R1–R5).
 *
 * Billing is per shop (F28): one `shop_billing` row per shop (packages/db). The trial lives in RepairOS (F18): nothing
 * is created in Stripe until the owner subscribes. Access is computed on every request by the pure `billingAccess`
 * below (F20), so a trial ends on time without a job, and the API, the worker and the web all apply the same rule.
 */

// ---------- Plan, statuses, providers ----------

export const BillingPlan = z.enum(['STANDARD']);
export type BillingPlan = z.infer<typeof BillingPlan>;

/**
 * Stored status (`shop_billing.status`, text + CHECK). TRIAL_ENDED is derived (TRIALING after `trialEndsAt` without a
 * subscription), never stored.
 */
export const BillingStatus = z.enum(['TRIALING', 'ACTIVE', 'PAST_DUE', 'UNPAID', 'CANCELED', 'COMPLIMENTARY']);
export type BillingStatus = z.infer<typeof BillingStatus>;

/** What the shop is in right now: the stored status plus the derived states. */
export const EffectiveBillingStatus = z.enum([...BillingStatus.options, 'TRIAL_ENDED', 'COMPLIMENTARY_ENDED']);
export type EffectiveBillingStatus = z.infer<typeof EffectiveBillingStatus>;

export const BillingInterval = z.enum(['month', 'year']);
export type BillingInterval = z.infer<typeof BillingInterval>;

/** Which price column a shop pays (B0): decided by the shop's country at the first subscribe, then fixed. */
export const PriceRegion = z.enum(['US', 'GB', 'PK']);
export type PriceRegion = z.infer<typeof PriceRegion>;

/** `BILLING_PROVIDER` (F23, B9). */
export const BillingProviderName = z.enum(['stripe', 'fake', 'none']);
export type BillingProviderName = z.infer<typeof BillingProviderName>;

export const AccessMode = z.enum(['FULL', 'READ_ONLY']);
export type AccessMode = z.infer<typeof AccessMode>;

/**
 * Why a shop is read-only (B6). COMPLIMENTARY_ENDED is an addition to the story's table: a complimentary period with
 * an end date (support script, F35) that has passed and no subscription.
 */
export const ReadOnlyReason = z.enum(['TRIAL_ENDED', 'PAYMENT_FAILED', 'CANCELED', 'COMPLIMENTARY_ENDED']);
export type ReadOnlyReason = z.infer<typeof ReadOnlyReason>;

// ---------- Constants (F18, F29, F30, F31) ----------

export const TRIAL_DAYS = 14;
/** Banners from this many days left (B1.4). */
export const TRIAL_BANNER_DAYS = 4;
/** Trial reminder email this many days before the end (B1.5). */
export const TRIAL_REMINDER_DAYS_BEFORE = 3;
/** PAST_DUE keeps FULL access for this many days after `pastDueSince` (B6). */
export const PAST_DUE_GRACE_DAYS = 14;
/** Other members see the past-due banner from this day of the grace period (B6 table). */
export const PAST_DUE_MEMBER_BANNER_DAY = 7;
/** Users included in the plan (F29; Sprint 1 SEAT_LIMIT). */
export const INCLUDED_SEATS = 5;
export const MAX_EXTRA_SEATS = 20;
/** Stripe needs a trial end at least 48 hours ahead to carry the remaining trial into a subscription (F21). */
export const STRIPE_MIN_TRIAL_HOURS = 48;
/** Checkout Sessions expire after 30 minutes (B2.2). */
export const CHECKOUT_SESSION_TTL_MINUTES = 30;
export const SMS_BUNDLE_SEGMENTS = 1000;
/** Billing webhook events are purged after 30 days (daily job). */
export const BILLING_WEBHOOK_EVENT_RETENTION_DAYS = 30;
/** Daily reconciliation re-syncs shops whose `stripeSyncedAt` is older than this (B5.9). */
export const BILLING_RESYNC_AFTER_HOURS = 24;
/** Support scripts (B11): at most this many days per `billing:extend-trial` run. */
export const MAX_TRIAL_EXTENSION_DAYS = 30;

// ---------- Prices (B0, R1: working figures, NOT final; Stripe is the truth at checkout) ----------

/**
 * R1: the prices below are the working figures of the story (B0, Q1). The product owner confirms them before go-live;
 * nothing customer-facing ships with them until then. PK extra users are not in the story: 10 % of the PK plan (like
 * the US and UK ratio), $2 / $19.20, also unconfirmed.
 */
export const PRICES_CONFIRMED = false;

export interface RegionPrices {
  /** Billing currency (F26: PK is billed in USD). */
  currency: CurrencyCode;
  standard: Record<BillingInterval, number>;
  extraUser: Record<BillingInterval, number>;
  /** 1,000-segment SMS bundle, one-off; null = not offered (PK, F32). */
  smsBundle: { segments: number; amountMinor: number } | null;
  /**
   * Sprint 7 (screen spec §17 ask 2, P1): a display-only price in another currency (e.g. a PKR figure for Pakistan).
   * Billing still charges `currency` / `standard`. Unset until the product owner decides.
   */
  displayCurrency?: CurrencyCode;
  displayAmounts?: Record<BillingInterval, number>;
}

/** Display table (F24). Amounts in minor units, tax-exclusive (F34). */
export const PLAN_DISPLAY_PRICES: Record<PriceRegion, RegionPrices> = {
  US: { currency: 'USD', standard: { month: 5000, year: 48000 }, extraUser: { month: 500, year: 4800 }, smsBundle: { segments: SMS_BUNDLE_SEGMENTS, amountMinor: 1500 } },
  GB: { currency: 'GBP', standard: { month: 4000, year: 38400 }, extraUser: { month: 400, year: 3840 }, smsBundle: { segments: SMS_BUNDLE_SEGMENTS, amountMinor: 1200 } },
  PK: { currency: 'USD', standard: { month: 2000, year: 19200 }, extraUser: { month: 200, year: 1920 }, smsBundle: null },
};

const CURRENCY_SYMBOL: Record<CurrencyCode, string> = { USD: '$', GBP: '£', PKR: 'Rs ' };

/**
 * Sprint 7 (ask 2): the plan price as the site, home band and Billing page show it: "$50", "£384", "Rs 5,600". Uses the
 * display price when set, whole units when the amount is whole, else two decimals. No "/month" suffix (callers add it).
 */
export function formatPlanPrice(region: PriceRegion, interval: BillingInterval): string {
  const p = PLAN_DISPLAY_PRICES[region];
  const currency = p.displayCurrency ?? p.currency;
  const minor = p.displayAmounts?.[interval] ?? p.standard[interval];
  const major = currency === 'PKR' ? Math.round(minor / 100) : minor / 100;
  const text = Number.isInteger(major)
    ? major.toLocaleString('en-US')
    : major.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${CURRENCY_SYMBOL[currency]}${text}`;
}

export const PriceItem = z.enum(['standard', 'extra_user', 'sms_bundle']);
export type PriceItem = z.infer<typeof PriceItem>;

const LOOKUP_SUFFIX: Record<PriceRegion, string> = { US: 'usd', GB: 'gbp', PK: 'pk' };

/**
 * Stripe Price lookup key (F24): `standard_month_usd`, `standard_year_gbp`, `extra_user_month_pk`, `sms_1000_gbp`, …
 * Throws for an SMS bundle in PK (not offered).
 */
export function priceLookupKey(region: PriceRegion, item: PriceItem, interval: BillingInterval = 'month'): string {
  if (item === 'sms_bundle') {
    if (!PLAN_DISPLAY_PRICES[region].smsBundle) throw new Error(`SMS bundles are not offered in ${region}`);
    return `sms_${SMS_BUNDLE_SEGMENTS}_${LOOKUP_SUFFIX[region]}`;
  }
  return `${item}_${interval}_${LOOKUP_SUFFIX[region]}`;
}

/** Every lookup key the Stripe setup script creates and the API resolves at startup (F24). */
export const PRICE_LOOKUP_KEYS: readonly string[] = PriceRegion.options.flatMap((r) => [
  ...BillingInterval.options.flatMap((i) => [priceLookupKey(r, 'standard', i), priceLookupKey(r, 'extra_user', i)]),
  ...(PLAN_DISPLAY_PRICES[r].smsBundle ? [priceLookupKey(r, 'sms_bundle')] : []),
]);

/** The price region for a shop country (B0); kept on the billing row after the first subscribe. */
export function priceRegionFor(country: CountryCode): PriceRegion {
  return country;
}

/** Plan + extra users for one interval, minor units of the region's currency. */
export function subscriptionAmountMinor(region: PriceRegion, interval: BillingInterval, extraSeats: number): number {
  const p = PLAN_DISPLAY_PRICES[region];
  return p.standard[interval] + Math.max(0, extraSeats) * p.extraUser[interval];
}

// ---------- Trial end (F18) ----------

/** The last instant of a shop-local day: 23:59:59.999 in `timeZone` (DST-correct). */
export function endOfLocalDay(date: string, timeZone: string): Date {
  return new Date(zonedTimeToUtc(addCalendarDays(date, 1), '00:00', timeZone).getTime() - 1);
}

/**
 * F18: the trial ends at the end of the 14th shop-local day after `start` (created on 10 Dec → ends 24 Dec 23:59:59.999
 * shop time), so it never ends in the middle of a working day. The migration uses the same rule from the migration
 * time (F19); the SQL mirror is `app_trial_ends_at` (packages/db), kept equal by a test.
 */
export function trialEndsAtFor(start: Date, timeZone: string, days: number = TRIAL_DAYS): Date {
  return endOfLocalDay(addCalendarDays(localDateInZone(start, timeZone), days), timeZone);
}

/** Whole shop-local days from today to the trial's last day: 0 on the last day, negative once ended. */
export function trialDaysLeft(trialEndsAt: Date, now: Date, timeZone: string): number {
  const end = Date.parse(`${localDateInZone(trialEndsAt, timeZone)}T00:00:00Z`);
  const today = Date.parse(`${localDateInZone(now, timeZone)}T00:00:00Z`);
  return Math.round((end - today) / 86_400_000);
}

/**
 * F21: keep the remaining trial when subscribing (`subscription_data.trial_end = trialEndsAt`) only when the shop is
 * TRIALING and more than 48 hours remain; otherwise the first charge is immediate (null).
 */
export function checkoutTrialEnd(b: { status: BillingStatus; trialEndsAt: Date }, now: Date): Date | null {
  if (b.status !== 'TRIALING') return null;
  return b.trialEndsAt.getTime() - now.getTime() > STRIPE_MIN_TRIAL_HOURS * 3_600_000 ? b.trialEndsAt : null;
}

// ---------- Access state (F20, B6) ----------

/** What `billingAccess` needs from `shop_billing` (plus the shop timezone). */
export interface BillingSnapshot {
  status: BillingStatus;
  trialEndsAt: Date;
  /** `stripeSubscriptionId` is set (a real or fake subscription exists). */
  hasSubscription: boolean;
  hasPaymentMethod: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
  pastDueSince: Date | null;
  complimentaryUntil: Date | null;
  extraSeats: number;
  /** The shop's IANA timezone (trial days and grace dates are shop-local). */
  timezone: string;
}

export interface BillingAccessOptions {
  /** `none` = billing off: every shop is COMPLIMENTARY (F23; replaces BILLING_ASSUME_PAID=1). Default `fake`. */
  provider?: BillingProviderName;
  /** SMS_SEGMENTS_PLAN / SMS_SEGMENTS_TRIAL (B28). */
  smsSegmentsPlan?: number;
  smsSegmentsTrial?: number;
  /** `shop_messaging_settings.smsMonthlyAllowance` (support override). */
  smsOverride?: number | null;
}

/**
 * Banner kinds (B6 table, screen spec §7, G3, G10). The banner is DATA: the web owns the copy and the owner / member
 * variants, and formats dates in the shop's locale. Priority (the API picks one): read-only kinds win.
 */
export const BillingBannerKind = z.enum([
  'TRIAL_ENDING',
  'TRIAL_ENDS_TODAY',
  'TRIAL_ENDED',
  'CANCEL_SCHEDULED',
  'PAYMENT_FAILED_GRACE',
  /** Members, from day 7 of PAST_DUE: "Billing needs attention. Ask the owner." */
  'BILLING_NEEDS_ATTENTION',
  'PAYMENT_FAILED',
  'CANCELED',
  'COMPLIMENTARY_ENDING',
  'COMPLIMENTARY_ENDED',
]);
export type BillingBannerKind = z.infer<typeof BillingBannerKind>;

/** Complimentary-ending banner from this many days before `complimentaryUntil` (G10). */
export const COMPLIMENTARY_BANNER_DAYS = 14;

export const BillingBanner = z.object({
  kind: BillingBannerKind,
  /** info for heads-ups, warning for read-only and payment problems (D12: never error). */
  tone: z.enum(['info', 'warning']),
  /** Trial days left (TRIAL_ENDING). */
  daysLeft: z.number().int().min(0).nullable(),
  /** Shop-local date the banner talks about: trial end, cancel date, "update your card by", complimentary end. */
  date: LocalDate.nullable(),
  /** Whole days since the payment failed (PAST_DUE). */
  pastDueDays: z.number().int().min(0).nullable(),
  /**
   * How long a dismissal lasts (screen spec §7): `day` = rest of the shop-local day, `week` = 7 days, null = not
   * dismissible. Stored in the browser per user + shop.
   */
  dismiss: z.enum(['day', 'week']).nullable(),
});
export type BillingBanner = z.infer<typeof BillingBanner>;

const banner = (kind: BillingBannerKind, tone: BillingBanner['tone'], p: Partial<Omit<BillingBanner, 'kind' | 'tone'>> = {}): BillingBanner => ({
  kind,
  tone,
  daysLeft: p.daysLeft ?? null,
  date: p.date ?? null,
  pastDueDays: p.pastDueDays ?? null,
  dismiss: p.dismiss ?? null,
});

/**
 * Write actions still allowed in read-only mode (F20, B6.3), besides every GET/HEAD and every public route. The API
 * marks each allowed write route with `@AllowedWhenReadOnly(<action>)`; everything else answers 402 SHOP_READ_ONLY.
 * - `auth`: profile, preferences, shop switcher (Better Auth's own routes are outside the guard anyway);
 * - `billing`: everything under /api/billing (so the owner can pay);
 * - `read`: POST routes that only read or render (previews, label print data, passcode reveal);
 * - `print_log`: recording a print/reprint of an existing document;
 * - `customer_privacy`: GDPR export and erase;
 * - `register_close`: close an open register session (count attempts included);
 * - `clock_out`: clock out of an open time entry;
 * - `staff_deactivate`: deactivate a member;
 * - `support`: Contact support (Sprint 7, CS1.4).
 */
export const READ_ONLY_ALLOWED_ACTIONS = [
  'auth',
  'billing',
  'read',
  'print_log',
  'customer_privacy',
  'register_close',
  'clock_out',
  'staff_deactivate',
  // Sprint 7 (CS1.4): Contact support (a read-only shop must be able to ask for help).
  'support',
] as const;
export const ReadOnlyAllowedAction = z.enum(READ_ONLY_ALLOWED_ACTIONS);
export type ReadOnlyAllowedAction = z.infer<typeof ReadOnlyAllowedAction>;

export interface BillingAccess {
  mode: AccessMode;
  /** Set when READ_ONLY. */
  reason: ReadOnlyReason | null;
  effectiveStatus: EffectiveBillingStatus;
  /** Banner for users with `billing.manage` (owners) and for everyone else. */
  banner: { owner: BillingBanner | null; member: BillingBanner | null };
  /** Monthly SMS allowance (F30). */
  smsAllowance: number;
  /** Active members + pending invites allowed (F29). */
  seatLimit: number;
  /** Shop-local days left of a trial without a subscription; null otherwise. */
  trialDaysLeft: number | null;
  /** End of a trial without a subscription (also once ended); null otherwise. */
  trialEndsAt: Date | null;
  /** FULL access paid for (ACTIVE, PAST_DUE in grace, TRIALING with a subscription, COMPLIMENTARY): B8 shop-creation rule. */
  paid: boolean;
  /** End of the PAST_DUE grace period (shop-local end of day), when PAST_DUE. */
  graceEndsAt: Date | null;
  /** Write actions that stay allowed when READ_ONLY (all writes when FULL). */
  allowedWhenReadOnly: readonly ReadOnlyAllowedAction[];
}

const DAY_MS = 86_400_000;

/** End of the PAST_DUE grace: the end of the shop-local day 14 days after `pastDueSince` (same rule as the trial). */
export function pastDueGraceEndsAt(pastDueSince: Date, timeZone: string): Date {
  return trialEndsAtFor(pastDueSince, timeZone, PAST_DUE_GRACE_DAYS);
}

/**
 * The single access rule (F20, B6 table), pure. Computed per request from the billing row; `now` is the request time.
 *
 * | Stored status | Access | Notes |
 * |---|---|---|
 * | TRIALING, no subscription, now ≤ trialEndsAt | FULL | banners from 4 days left |
 * | TRIALING, no subscription, now > trialEndsAt | READ_ONLY `TRIAL_ENDED` | derived TRIAL_ENDED |
 * | TRIALING with a subscription (Stripe trial, F21) | FULL | Stripe ends that trial; owners: "Cancels on …" when cancelAtPeriodEnd |
 * | ACTIVE | FULL | owners: "Cancels on …" when cancelAtPeriodEnd |
 * | PAST_DUE, now ≤ grace end (14 days, end of day) | FULL | owners at once, others from day 7 |
 * | PAST_DUE after the grace, UNPAID | READ_ONLY `PAYMENT_FAILED` | |
 * | CANCELED | READ_ONLY `CANCELED` | |
 * | COMPLIMENTARY until `complimentaryUntil` (or forever) | FULL | after it: READ_ONLY `COMPLIMENTARY_ENDED` |
 *
 * `provider: 'none'` makes every shop COMPLIMENTARY. SMS (F30): override wins over the plan, but READ_ONLY is always 0
 * (no sending in read-only, B6.5); trial without a subscription 50; otherwise the plan's 300.
 */
export function billingAccess(b: BillingSnapshot, now: Date, opts: BillingAccessOptions = {}): BillingAccess {
  const plan = opts.smsSegmentsPlan ?? DEFAULT_SMS_SEGMENTS_PLAN;
  const trialSms = opts.smsSegmentsTrial ?? DEFAULT_SMS_SEGMENTS_TRIAL;
  const override = opts.smsOverride ?? null;
  const tz = b.timezone;
  const seatsWithExtras = INCLUDED_SEATS + Math.min(MAX_EXTRA_SEATS, Math.max(0, b.extraSeats));
  const none = { owner: null, member: null };

  const full = (effectiveStatus: EffectiveBillingStatus, extra: Partial<BillingAccess> = {}): BillingAccess => ({
    mode: 'FULL',
    reason: null,
    effectiveStatus,
    banner: none,
    smsAllowance: override ?? plan,
    seatLimit: seatsWithExtras,
    trialDaysLeft: null,
    trialEndsAt: null,
    paid: true,
    graceEndsAt: null,
    allowedWhenReadOnly: READ_ONLY_ALLOWED_ACTIONS,
    ...extra,
  });
  const readOnly = (reason: ReadOnlyReason, effectiveStatus: EffectiveBillingStatus, banner: BillingBanner, extra: Partial<BillingAccess> = {}): BillingAccess => ({
    mode: 'READ_ONLY',
    reason,
    effectiveStatus,
    banner: { owner: banner, member: banner },
    smsAllowance: 0,
    seatLimit: INCLUDED_SEATS,
    trialDaysLeft: null,
    trialEndsAt: null,
    paid: false,
    graceEndsAt: null,
    allowedWhenReadOnly: READ_ONLY_ALLOWED_ACTIONS,
    ...extra,
  });

  if (opts.provider === 'none') return full('COMPLIMENTARY');

  /** Owners' "ends on …" banner for a live subscription set to cancel at period end (ACTIVE, or TRIALING with one). */
  const cancelScheduled = (): BillingBanner | null => {
    if (!b.cancelAtPeriodEnd) return null;
    const end = b.currentPeriodEnd ?? (b.status === 'TRIALING' ? b.trialEndsAt : null);
    return end ? banner('CANCEL_SCHEDULED', 'info', { date: localDateInZone(end, tz), dismiss: 'week' }) : null;
  };

  switch (b.status) {
    case 'COMPLIMENTARY': {
      if (!b.complimentaryUntil) return full('COMPLIMENTARY');
      const endDate = localDateInZone(b.complimentaryUntil, tz);
      if (now.getTime() > b.complimentaryUntil.getTime()) {
        return readOnly('COMPLIMENTARY_ENDED', 'COMPLIMENTARY_ENDED', banner('COMPLIMENTARY_ENDED', 'warning', { date: endDate }));
      }
      const left = trialDaysLeft(b.complimentaryUntil, now, tz);
      const ending = left <= COMPLIMENTARY_BANNER_DAYS ? banner('COMPLIMENTARY_ENDING', 'info', { date: endDate, daysLeft: left, dismiss: 'day' }) : null;
      return full('COMPLIMENTARY', { banner: { owner: ending, member: ending } });
    }
    case 'TRIALING': {
      // BUG-S6-02: cancelling while the kept trial runs (F21) ends the subscription at the trial end; owners get the same
      // CANCEL_SCHEDULED banner as ACTIVE.
      if (b.hasSubscription) return full('TRIALING', { banner: { owner: cancelScheduled(), member: null } });
      const endDate = localDateInZone(b.trialEndsAt, tz);
      if (now.getTime() > b.trialEndsAt.getTime()) {
        return readOnly('TRIAL_ENDED', 'TRIAL_ENDED', banner('TRIAL_ENDED', 'warning', { date: endDate, daysLeft: 0 }), { trialDaysLeft: 0, trialEndsAt: b.trialEndsAt });
      }
      const left = Math.max(0, trialDaysLeft(b.trialEndsAt, now, tz));
      let trialBanner: BillingBanner | null = null;
      if (left === 0) trialBanner = banner('TRIAL_ENDS_TODAY', 'warning', { date: endDate, daysLeft: 0 });
      else if (left <= TRIAL_BANNER_DAYS) trialBanner = banner('TRIAL_ENDING', 'info', { date: endDate, daysLeft: left, dismiss: 'day' });
      return full('TRIALING', {
        banner: { owner: trialBanner, member: trialBanner },
        smsAllowance: override ?? trialSms,
        seatLimit: INCLUDED_SEATS,
        trialDaysLeft: left,
        trialEndsAt: b.trialEndsAt,
        paid: false,
      });
    }
    case 'ACTIVE':
      return full('ACTIVE', { banner: { owner: cancelScheduled(), member: null } });
    case 'PAST_DUE': {
      const since = b.pastDueSince ?? now;
      const graceEndsAt = pastDueGraceEndsAt(since, tz);
      const pastDueDays = Math.max(0, Math.floor((now.getTime() - since.getTime()) / DAY_MS));
      const byDate = localDateInZone(graceEndsAt, tz);
      if (now.getTime() > graceEndsAt.getTime()) {
        return readOnly('PAYMENT_FAILED', 'PAST_DUE', banner('PAYMENT_FAILED', 'warning', { date: byDate, pastDueDays }), { graceEndsAt });
      }
      const owner = banner('PAYMENT_FAILED_GRACE', 'warning', { date: byDate, pastDueDays });
      const member = pastDueDays >= PAST_DUE_MEMBER_BANNER_DAY ? banner('BILLING_NEEDS_ATTENTION', 'info', { date: byDate, pastDueDays, dismiss: 'day' }) : null;
      return full('PAST_DUE', { banner: { owner, member }, graceEndsAt });
    }
    case 'UNPAID':
      return readOnly('PAYMENT_FAILED', 'UNPAID', banner('PAYMENT_FAILED', 'warning'));
    case 'CANCELED':
      return readOnly('CANCELED', 'CANCELED', banner('CANCELED', 'warning'));
  }
}

/** Banner for one viewer: owners (billing.manage) get the owner copy, everyone else the member copy. */
export function bannerFor(access: Pick<BillingAccess, 'banner'>, canManageBilling: boolean): BillingBanner | null {
  return canManageBilling ? access.banner.owner : access.banner.member;
}

/** F30 on its own (the same rule `billingAccess` applies). */
export function smsAllowanceFor(b: BillingSnapshot, now: Date, opts: BillingAccessOptions = {}): number {
  return billingAccess(b, now, opts).smsAllowance;
}

/** F29 on its own: 5 + extra users while FULL with a subscription or complimentary; 5 in the trial and in read-only. */
export function seatLimitFor(b: BillingSnapshot, now: Date, opts: BillingAccessOptions = {}): number {
  return billingAccess(b, now, opts).seatLimit;
}

/** Message of 403 SEAT_LIMIT_REACHED from Sprint 6 (B4.2): owners are pointed at Billing, managers at the owner. */
export function seatLimitMessage(limit: number, canManageBilling: boolean, isTrial = false): string {
  if (isTrial && canManageBilling) return `Your trial includes ${limit} users. Extra users are available after you subscribe.`;
  return canManageBilling ? `Your plan includes ${limit} users. Add users in Settings → Billing.` : `Your plan includes ${limit} users. Ask the owner to add users.`;
}

/** `details` of 403 SEAT_LIMIT_REACHED (screen spec §12.1); the web picks the copy per viewer. */
export const SeatLimitReachedDetails = z.object({
  limit: z.number().int().min(0),
  /** The viewer can add extra users now (`billing.manage` and a live subscription, not in the trial). */
  canAddSeats: z.boolean(),
  isTrial: z.boolean(),
});
export type SeatLimitReachedDetails = z.infer<typeof SeatLimitReachedDetails>;

/** Why a new shop cannot be created (B8, BL10): an owned shop is unpaid, the 10-shop cap, or the hourly rate limit. */
export const ShopCreationBlockReason = z.enum(['UNPAID_SHOP', 'CAP', 'RATE']);
export type ShopCreationBlockReason = z.infer<typeof ShopCreationBlockReason>;

/** `details` of 403 SHOP_LIMIT_REACHED, and `MeResponse.shopCreation` (screen spec §12.2). */
export const ShopLimitReachedDetails = z.object({
  reason: ShopCreationBlockReason,
  /** UNPAID_SHOP: the owned shop to subscribe first. */
  blockingShop: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type ShopLimitReachedDetails = z.infer<typeof ShopLimitReachedDetails>;

export const ShopCreation = z.object({
  allowed: z.boolean(),
  reason: ShopCreationBlockReason.nullable(),
  blockingShop: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type ShopCreation = z.infer<typeof ShopCreation>;

export type SeatChange =
  | { ok: true; direction: 'up' | 'down' | 'none'; prorationBehavior: 'always_invoice' | 'create_prorations' | null; newLimit: number }
  | { ok: false; code: 'SEATS_IN_USE'; used: number; newLimit: number; mustRemove: number }
  | { ok: false; code: 'VALIDATION_FAILED' };

/**
 * F29 / BL5: changing extra users. More → charged now (`always_invoice`); fewer → only if active members + pending
 * invites fit (`SEATS_IN_USE` "You have 7 users. Deactivate 1 before removing a seat.") and credited on the next invoice
 * (`create_prorations`).
 */
export function extraSeatsChange(current: number, next: number, used: number): SeatChange {
  if (!Number.isInteger(next) || next < 0 || next > MAX_EXTRA_SEATS) return { ok: false, code: 'VALIDATION_FAILED' };
  const newLimit = INCLUDED_SEATS + next;
  if (next === current) return { ok: true, direction: 'none', prorationBehavior: null, newLimit };
  if (next > current) return { ok: true, direction: 'up', prorationBehavior: 'always_invoice', newLimit };
  if (used > newLimit) return { ok: false, code: 'SEATS_IN_USE', used, newLimit, mustRemove: used - newLimit };
  return { ok: true, direction: 'down', prorationBehavior: 'create_prorations', newLimit };
}

/** "You have 7 users. Deactivate 1 before removing a seat." */
export function seatsInUseMessage(used: number, mustRemove: number): string {
  return `You have ${used} users. Deactivate ${mustRemove} before removing a seat.`;
}

// ---------- Stripe → RepairOS status (B5.7) ----------

export const StripeSubscriptionStatus = z.enum(['trialing', 'active', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete', 'incomplete_expired']);
export type StripeSubscriptionStatus = z.infer<typeof StripeSubscriptionStatus>;

/**
 * B5.7 status map: trialing → TRIALING, active → ACTIVE, past_due → PAST_DUE, unpaid / paused → UNPAID, canceled →
 * CANCELED; incomplete and incomplete_expired keep the previous status (payment in progress / never started).
 */
export function mapStripeStatus(stripe: StripeSubscriptionStatus, previous: BillingStatus): BillingStatus {
  switch (stripe) {
    case 'trialing':
      return 'TRIALING';
    case 'active':
      return 'ACTIVE';
    case 'past_due':
      return 'PAST_DUE';
    case 'unpaid':
    case 'paused':
      return 'UNPAID';
    case 'canceled':
      return 'CANCELED';
    case 'incomplete':
    case 'incomplete_expired':
      return previous;
  }
}

/**
 * The subscription state `applySubscription` stores (B5.7), from Stripe or the fake provider. Both providers produce
 * this shape, so the state machine is the same code.
 */
export const AppliedSubscription = z.object({
  stripeSubscriptionId: z.string().min(1),
  stripeCustomerId: z.string().min(1),
  stripeStatus: StripeSubscriptionStatus,
  /** Unix seconds (`created`): the newer live subscription wins (two-tab race, F22). */
  createdUnix: z.number().int(),
  interval: BillingInterval,
  currentPeriodEnd: IsoDateTime.nullable(),
  cancelAtPeriodEnd: z.boolean(),
  /** Stripe trial end while a Stripe trial runs (F21). */
  trialEnd: IsoDateTime.nullable(),
  /** Quantity of the extra-user item (0 when absent). */
  extraSeats: z.number().int().min(0).max(MAX_EXTRA_SEATS),
  hasPaymentMethod: z.boolean(),
  /** `metadata.shopId` (cross-checked against the stored customer, B5.5). */
  shopId: z.string().nullable(),
  priceRegion: PriceRegion.nullable(),
  /**
   * Stripe `pending_update` is set: a plan/seat change waits for its invoice to be paid (payment_behavior
   * pending_if_incomplete). The other fields are the subscription as it still is; the API reports the change as not
   * made (BILLING_PAYMENT_FAILED) instead of granting it.
   */
  pendingUpdate: z.boolean().optional(),
});
export type AppliedSubscription = z.infer<typeof AppliedSubscription>;

/** Events the webhook handles (B5.6); everything else is acknowledged and ignored. */
export const STRIPE_HANDLED_EVENTS = [
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.paused',
  'customer.subscription.resumed',
  'invoice.paid',
  'invoice.payment_failed',
] as const;
export type StripeHandledEvent = (typeof STRIPE_HANDLED_EVENTS)[number];

/** `metadata.kind` of an SMS bundle Checkout Session (B7). */
export const SMS_BUNDLE_METADATA_KIND = 'sms_bundle';

/** A subscription that blocks a new Checkout (B2.6: 409 SUBSCRIPTION_EXISTS). */
export function hasLiveSubscription(b: { hasSubscription: boolean; stripeStatus: StripeSubscriptionStatus | null }): boolean {
  return b.hasSubscription && b.stripeStatus !== 'canceled' && b.stripeStatus !== 'incomplete_expired';
}

// ---------- SMS credits (F31, B7.3) ----------

export interface SmsUsageWithCredits {
  used: number;
  overflowUsed: number;
  allowance: number;
  overflowAllowance: number;
  /** `shop_sms_credits.balance`. */
  credits: number;
}

export type SmsChargeWithCredits =
  | { ok: true; fromAllowance: number; fromCredits: number; fromOverflow: number; overQuota: boolean }
  | { ok: false; code: 'SMS_QUOTA_EXCEEDED' };

/**
 * F31 order of use: monthly allowance → bundle credits → the manual-only overflow. Automatic and manual SMS both use
 * credits; keyword replies are free. A message may be split across the three (allowance first). Extends the Sprint 3
 * `chargeSmsSegments` (identical when `credits` is 0).
 */
export function chargeSmsWithCredits(u: SmsUsageWithCredits, segments: number, trigger: MessageTrigger): SmsChargeWithCredits {
  if (trigger === 'KEYWORD_REPLY') return { ok: true, fromAllowance: 0, fromCredits: 0, fromOverflow: 0, overQuota: false };
  const remaining = Math.max(0, u.allowance - u.used);
  const fromAllowance = Math.min(segments, remaining);
  const fromCredits = Math.min(segments - fromAllowance, Math.max(0, u.credits));
  const rest = segments - fromAllowance - fromCredits;
  if (rest === 0) return { ok: true, fromAllowance, fromCredits, fromOverflow: 0, overQuota: false };
  if (trigger !== 'MANUAL') return { ok: false, code: 'SMS_QUOTA_EXCEEDED' };
  if (rest > Math.max(0, u.overflowAllowance - u.overflowUsed)) return { ok: false, code: 'SMS_QUOTA_EXCEEDED' };
  return { ok: true, fromAllowance, fromCredits, fromOverflow: rest, overQuota: true };
}

export const SmsCreditSource = z.enum(['BUNDLE', 'SUPPORT']);
export type SmsCreditSource = z.infer<typeof SmsCreditSource>;

// ---------- Environment (B9) ----------

export interface BillingEnvResult {
  provider: BillingProviderName;
  automaticTax: boolean;
  warnings: string[];
}

/**
 * Parses BILLING_PROVIDER (F23, B9.2) from an env record. Pure (no process access), shared by the API and the worker.
 * - default: `fake` in development/test and on staging; production (NODE_ENV not development/test and no
 *   REPAIROS_ENV=staging) must say `stripe`;
 * - `fake` / `none` need development/test or staging;
 * - BF6 (Sprint 7): the removed BILLING_ASSUME_PAID has no effect (warning); production refuses to start while it is set.
 *   The returned `provider` is the ONLY source of truth.
 * Stripe keys are checked by the API (the worker never calls Stripe): `assertStripeEnv`.
 */
export function parseBillingEnv(
  env: Record<string, string | undefined>,
  opts: {
    /**
     * Production without BILLING_PROVIDER: throw (true, F23 — the API once the Stripe provider ships) or default to
     * `stripe` (false: the worker, which never calls Stripe, and the API until the billing module lands).
     */
    requireExplicitInProduction?: boolean;
  } = {},
): BillingEnvResult {
  const nodeEnv = env.NODE_ENV?.trim() ?? '';
  const dev = nodeEnv === 'development' || nodeEnv === 'test';
  const staging = env.REPAIROS_ENV?.trim().toLowerCase() === 'staging';
  const warnings: string[] = [];
  const raw = env.BILLING_PROVIDER?.trim().toLowerCase() || '';
  // BF6: BILLING_ASSUME_PAID has no effect anywhere; production still refuses to start while it is set (a leftover there
  // would otherwise hide a misconfiguration), elsewhere it only warns.
  const assumePaidSet = env.BILLING_ASSUME_PAID !== undefined && env.BILLING_ASSUME_PAID.trim() !== '';
  if (assumePaidSet && !dev && !staging) {
    throw new Error('BILLING_ASSUME_PAID is removed and not allowed in production: delete it (BILLING_PROVIDER decides billing)');
  }
  if (assumePaidSet) warnings.push('BILLING_ASSUME_PAID is removed and has no effect: delete it (BILLING_PROVIDER=none turns billing off)');
  let provider: BillingProviderName;
  if (raw) {
    const parsed = BillingProviderName.safeParse(raw);
    if (!parsed.success) throw new Error(`BILLING_PROVIDER must be stripe, fake or none (got "${raw}")`);
    provider = parsed.data;
  } else if (dev || staging) {
    provider = 'fake';
  } else if (opts.requireExplicitInProduction === false) {
    provider = 'stripe';
  } else {
    throw new Error('BILLING_PROVIDER=stripe is required in production (fake and none are for development, test and staging)');
  }
  if (provider !== 'stripe' && !dev && !staging) {
    throw new Error(`BILLING_PROVIDER=${provider} is only allowed in development/test or with REPAIROS_ENV=staging`);
  }
  return { provider, automaticTax: env.STRIPE_AUTOMATIC_TAX?.trim() === '1', warnings };
}

/** B9.2 for `stripe`: both keys present; staging refuses live keys (test mode only). */
export function assertStripeEnv(env: Record<string, string | undefined>): { secretKey: string; webhookSecret: string } {
  const secretKey = env.STRIPE_SECRET_KEY?.trim() ?? '';
  const webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() ?? '';
  if (!secretKey) throw new Error('Missing required environment variable STRIPE_SECRET_KEY (BILLING_PROVIDER=stripe)');
  if (!webhookSecret) throw new Error('Missing required environment variable STRIPE_WEBHOOK_SECRET (BILLING_PROVIDER=stripe)');
  if (env.REPAIROS_ENV?.trim().toLowerCase() === 'staging' && /^(sk|rk)_live_/.test(secretKey)) {
    throw new Error('Staging must use a Stripe test-mode key (sk_test_… / rk_test_…), not a live key');
  }
  // Sprint 7 (PB8.3): production (not development/test, not staging) refuses a test-mode key.
  const nodeEnv = env.NODE_ENV?.trim() ?? '';
  const prod = nodeEnv !== '' && nodeEnv !== 'development' && nodeEnv !== 'test' && env.REPAIROS_ENV?.trim().toLowerCase() !== 'staging';
  if (prod && /^(sk|rk)_test_/.test(secretKey)) {
    throw new Error('Production must use a live Stripe key (sk_live_… / rk_live_…), not a test-mode key');
  }
  return { secretKey, webhookSecret };
}

// ---------- API DTOs (B2–B7, screen spec §9–§11, contract asks 1, 5–8) ----------

const Count = z.number().int().min(0);

/** Seat counts (F29): used = active members + pending invites; limit = included + extra (5 in the trial). */
export const BillingSeats = z.object({ used: Count, included: Count, extra: Count, limit: Count });
export type BillingSeats = z.infer<typeof BillingSeats>;

/**
 * GET /api/billing/status · any member → 200 `BillingStatusResponse` (contract ask 6). Counts only, no amounts, so the
 * manager view (§9.7) and the Staff page can show limits without seeing prices.
 */
export const BillingStatusResponse = z.object({
  mode: AccessMode,
  reason: ReadOnlyReason.nullable(),
  effectiveStatus: EffectiveBillingStatus,
  /** The banner for THIS viewer (`bannerFor`). */
  banner: BillingBanner.nullable(),
  trialDaysLeft: z.number().int().nullable(),
  trialEndsAt: IsoDateTime.nullable(),
  /** The viewer has `billing.manage` (shows Subscribe instead of "Ask the owner to subscribe"). */
  canManage: z.boolean(),
  seats: BillingSeats,
  sms: z.object({ used: Count, allowance: Count, credits: Count }),
});
export type BillingStatusResponse = z.infer<typeof BillingStatusResponse>;

/** Display prices for a region (from `PLAN_DISPLAY_PRICES`; R1: `confirmed` false until the product owner signs off). */
export const BillingPrices = z.object({
  currency: CurrencyCode,
  standard: z.object({ month: z.number().int(), year: z.number().int() }),
  extraUser: z.object({ month: z.number().int(), year: z.number().int() }),
  smsBundle: z.object({ segments: z.number().int(), amountMinor: z.number().int() }).nullable(),
  confirmed: z.boolean(),
});
export type BillingPrices = z.infer<typeof BillingPrices>;

/** The `prices` block for a region. */
export function billingPricesFor(region: PriceRegion): BillingPrices {
  const p = PLAN_DISPLAY_PRICES[region];
  return {
    currency: p.currency,
    standard: { ...p.standard },
    extraUser: { ...p.extraUser },
    smsBundle: p.smsBundle ? { ...p.smsBundle } : null,
    confirmed: PRICES_CONFIRMED,
  };
}

/** GET /api/billing · `billing.manage` → 200 `BillingDetails` (contract ask 5). */
export const BillingDetails = BillingStatusResponse.extend({
  provider: BillingProviderName,
  plan: BillingPlan,
  status: BillingStatus,
  interval: BillingInterval.nullable(),
  /** The region whose prices apply: stored after the first subscribe, else from the shop's country. */
  priceRegion: PriceRegion,
  prices: BillingPrices,
  /** A Stripe (or fake) customer exists: the portal can open. */
  hasStripeCustomer: z.boolean(),
  hasSubscription: z.boolean(),
  hasPaymentMethod: z.boolean(),
  currentPeriodEnd: IsoDateTime.nullable(),
  /** Next charge: plan + extra users at the current interval; null without a live subscription or when cancelling. */
  nextPayment: z.object({ date: LocalDate, amountMinor: z.number().int(), currency: CurrencyCode }).nullable(),
  cancelAtPeriodEnd: z.boolean(),
  /** Shop-local date the subscription ends when cancelling. */
  cancelAt: LocalDate.nullable(),
  pastDueSince: IsoDateTime.nullable(),
  graceEndsAt: IsoDateTime.nullable(),
  /** When the shop became read-only (trial end, grace end, cancellation, complimentary end). */
  readOnlySince: IsoDateTime.nullable(),
  trial: z.object({ endsAt: IsoDateTime, daysLeft: Count, daysUsed: Count }).nullable(),
  complimentaryUntil: IsoDateTime.nullable(),
  /** Sprint 7 (ask 4): the pilot code the shop was created with ("Pilot" badge); absent otherwise. */
  pilotCode: z.string().optional(),
  maxExtraSeats: z.number().int(),
  /** SMS block with the bundle offer (BL8–BL9). */
  smsBundle: z.object({ available: z.boolean(), segments: z.number().int(), amountMinor: z.number().int().nullable() }),
  /** Optimistic concurrency for PUT /api/billing/seats. */
  version: RecordVersion,
  /** Allowed actions right now (the page shows only these; the fake Test controls read `test`). */
  actions: z.object({
    subscribe: z.boolean(),
    managePortal: z.boolean(),
    switchToAnnual: z.boolean(),
    changeSeats: z.boolean(),
    resume: z.boolean(),
    buySmsBundle: z.boolean(),
  }),
  /** Fake provider only (contract ask 8): which test actions apply to the current state. null otherwise. */
  test: z.lazy(() => z.record(FakeBillingAction, z.boolean())).nullable(),
});
export type BillingDetails = z.infer<typeof BillingDetails>;

/**
 * Optional previews (G11, G12, contract ask 7): GET /api/billing/plan/preview?interval=year and
 * GET /api/billing/seats/preview?extraSeats=N · `billing.manage` → 200 `BillingChangePreview`. The UI copy works
 * without them ("charged now for the rest of this billing period").
 */
export const BillingPlanPreviewQuery = z.object({ interval: z.literal('year') });
export const BillingSeatsPreviewQuery = z.object({ extraSeats: z.coerce.number().int().min(0).max(MAX_EXTRA_SEATS) });
export const BillingChangePreview = z.object({
  /** Charged today (prorated), after any credit for the unused part. */
  amountDueNowMinor: z.number().int(),
  creditMinor: z.number().int().min(0),
  /** The recurring amount after the change. */
  nextAmountMinor: z.number().int(),
  nextPaymentDate: LocalDate.nullable(),
  currency: CurrencyCode,
});
export type BillingChangePreview = z.infer<typeof BillingChangePreview>;

/** POST /api/billing/checkout (Idempotency-Key) · `billing.manage` → 200 `{ url }`. 409 SUBSCRIPTION_EXISTS. */
export const BillingCheckoutInput = z.object({ interval: BillingInterval });
export type BillingCheckoutInput = z.infer<typeof BillingCheckoutInput>;

/** Every route that sends the browser to a hosted page (Checkout, Portal, the fake pages). */
export const BillingRedirectResponse = z.object({ url: z.string().url() });
export type BillingRedirectResponse = z.infer<typeof BillingRedirectResponse>;

/** POST /api/billing/sync · `billing.manage` → 200 `BillingStatusResponse` (B2.3). */
export const BillingSyncInput = z.object({ sessionId: z.string().min(1).max(255) });
export type BillingSyncInput = z.infer<typeof BillingSyncInput>;

/** POST /api/billing/plan (Idempotency-Key) · monthly → annual only (409 PLAN_CHANGE_NOT_ALLOWED otherwise). */
export const BillingPlanChangeInput = z.object({ interval: z.literal('year') });
export type BillingPlanChangeInput = z.infer<typeof BillingPlanChangeInput>;

/** PUT /api/billing/seats (Idempotency-Key) · `billing.manage`. 409 SEATS_IN_USE / STALE_RECORD / SUBSCRIPTION_REQUIRED. */
export const BillingSeatsInput = z.object({ extraSeats: z.number().int().min(0).max(MAX_EXTRA_SEATS), version: RecordVersion });
export type BillingSeatsInput = z.infer<typeof BillingSeatsInput>;

/**
 * Return/query params on `/settings/billing` after a hosted page (B2.2, G28): subscription Checkout
 * `?checkout=success&session_id=…` / `?checkout=cancelled`; SMS bundle `?bundle=success&session_id=…` /
 * `?bundle=cancelled`.
 */
export const BillingCheckoutReturn = z.object({
  checkout: z.enum(['success', 'cancelled']).optional(),
  bundle: z.enum(['success', 'cancelled']).optional(),
  session_id: z.string().max(255).optional(),
});
export type BillingCheckoutReturn = z.infer<typeof BillingCheckoutReturn>;

/** Return URLs the API gives the provider (relative to WEB_ORIGIN; `{CHECKOUT_SESSION_ID}` is Stripe's placeholder). */
export const BILLING_RETURN_PATHS = {
  checkoutSuccess: '/settings/billing?checkout=success&session_id={CHECKOUT_SESSION_ID}',
  checkoutCancel: '/settings/billing?checkout=cancelled',
  bundleSuccess: '/settings/billing?bundle=success&session_id={CHECKOUT_SESSION_ID}',
  bundleCancel: '/settings/billing?bundle=cancelled',
  portalReturn: '/settings/billing',
  fakeCheckout: '/settings/billing/test-checkout',
  fakePortal: '/settings/billing/test-portal',
} as const;

/** POST /api/billing/sms-bundles/checkout (Idempotency-Key) · `billing.manage` → 200 `{ url }`. 409 SMS_BUNDLE_UNAVAILABLE. */
export const SmsBundleCheckoutInput = z.object({ quantity: z.literal(1).default(1) });
export type SmsBundleCheckoutInput = z.infer<typeof SmsBundleCheckoutInput>;

/** API paths (endpoints are built by the billing agent). */
export const BILLING_PATHS = {
  details: '/api/billing',
  status: '/api/billing/status',
  checkout: '/api/billing/checkout',
  sync: '/api/billing/sync',
  portal: '/api/billing/portal',
  plan: '/api/billing/plan',
  planPreview: '/api/billing/plan/preview',
  seats: '/api/billing/seats',
  seatsPreview: '/api/billing/seats/preview',
  resume: '/api/billing/resume',
  smsBundleCheckout: '/api/billing/sms-bundles/checkout',
  test: (action: string) => `/api/billing/test/${action}`,
  testCheckout: '/api/billing/test/checkout',
  /** Stripe webhook endpoint (B5.1); `/api/webhooks/stripe` is served too (the raw-body webhook prefix). */
  webhook: '/api/billing/webhooks/stripe',
} as const;

/**
 * POST /api/billing/test/:action · `billing.manage`, 404 unless BILLING_PROVIDER=fake (B9.1, R2). `end_trial_now` and
 * `skip_past_due_14_days` additionally need staging or development/test.
 */
export const FakeBillingAction = z.enum([
  'checkout_pay',
  'checkout_fail',
  'cancel_at_period_end',
  'resume',
  'make_next_payment_fail',
  'pay_failed_payment',
  'end_period_now',
  'end_trial_now',
  'skip_past_due_14_days',
  'sms_bundle_pay',
  /** Staging test controls (R2, G8, G10): end a complimentary period now (→ READ_ONLY COMPLIMENTARY_ENDED). */
  'end_complimentary',
  /** Staging test controls: add support SMS credits (body `segments`, default 1,000). */
  'grant_credits',
]);
export type FakeBillingAction = z.infer<typeof FakeBillingAction>;

/**
 * Body of POST /api/billing/test/:action. `sessionId` is required by the checkout actions (`checkout_pay`,
 * `checkout_fail`, `sms_bundle_pay`); `segments` by `grant_credits` (default 1,000).
 */
export const FakeBillingActionInput = z.object({
  sessionId: z.string().min(1).max(512).optional(),
  segments: z.number().int().min(1).max(100_000).optional(),
});
export type FakeBillingActionInput = z.infer<typeof FakeBillingActionInput>;

/**
 * GET /api/billing/test/checkout?session=… · `billing.manage`, 404 unless fake → 200 `FakeCheckoutSession` (screen
 * spec §11.1): what the fake checkout page shows. `expired` = older than 30 minutes or replaced by a newer checkout.
 */
export const FakeCheckoutSession = z.object({
  sessionId: z.string(),
  kind: z.enum(['subscription', 'sms_bundle']),
  shopName: z.string(),
  interval: BillingInterval.nullable(),
  priceRegion: PriceRegion,
  currency: CurrencyCode,
  amountMinor: z.number().int(),
  /** Subscription only: the first charge date when the remaining trial is kept (F21); null = charged today. */
  firstChargeAt: IsoDateTime.nullable(),
  segments: z.number().int().nullable(),
  expiresAt: IsoDateTime,
  expired: z.boolean(),
  successUrl: z.string(),
  cancelUrl: z.string(),
});
export type FakeCheckoutSession = z.infer<typeof FakeCheckoutSession>;

/** Query of GET /api/billing/test/checkout. */
export const FakeCheckoutQuery = z.object({ session: z.string().min(1).max(512) });
export type FakeCheckoutQuery = z.infer<typeof FakeCheckoutQuery>;

/** POST /api/billing/test/:action → 200 `FakeBillingActionResult` (the redirect for checkout actions). */
export const FakeBillingActionResult = z.object({
  ok: z.boolean(),
  /** checkout_pay / sms_bundle_pay: the success URL to go to (same as Stripe's redirect). */
  redirectUrl: z.string().nullable(),
  /** checkout_fail: "Test card declined. Nothing changed." */
  declined: z.boolean(),
  status: z.lazy(() => BillingStatusResponse),
});
export type FakeBillingActionResult = z.infer<typeof FakeBillingActionResult>;

/**
 * `MeResponse.billing` (B6.4, contract ask 1): what `useCanWrite()` and the frame banner need on every page.
 * `allowedWhenReadOnly` mirrors the API allow-list (G9) so the web disables the right controls.
 */
export const MeBilling = z.object({
  mode: AccessMode,
  reason: ReadOnlyReason.nullable(),
  /** The banner for this viewer, as data (G3). */
  banner: BillingBanner.nullable(),
  status: EffectiveBillingStatus,
  trialEndsAt: IsoDateTime.nullable(),
  trialDaysLeft: z.number().int().nullable(),
  /** The viewer has `billing.manage` for the active shop. */
  isOwnerBilling: z.boolean(),
  allowedWhenReadOnly: z.array(z.lazy(() => ReadOnlyAllowedAction)),
});
export type MeBilling = z.infer<typeof MeBilling>;

/** Body `details` of 402 SHOP_READ_ONLY. */
export const ShopReadOnlyDetails = z.object({ reason: ReadOnlyReason });
export type ShopReadOnlyDetails = z.infer<typeof ShopReadOnlyDetails>;

/** 402 SHOP_READ_ONLY message per reason (B6.4). */
export const SHOP_READ_ONLY_MESSAGES: Record<ReadOnlyReason, string> = {
  TRIAL_ENDED: 'This shop is read-only because the trial has ended. The owner can subscribe in Settings → Billing.',
  PAYMENT_FAILED: 'This shop is read-only because a payment failed. The owner can update the card in Settings → Billing.',
  CANCELED: 'This shop is read-only because the subscription has ended. The owner can subscribe in Settings → Billing.',
  COMPLIMENTARY_ENDED: 'This shop is read-only because its complimentary period has ended. The owner can subscribe in Settings → Billing.',
};
