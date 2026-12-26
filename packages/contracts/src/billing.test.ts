import { describe, expect, it } from 'vitest';
import {
  BillingDetails,
  BillingStatusResponse,
  MeBilling,
  PLAN_DISPLAY_PRICES,
  PRICE_LOOKUP_KEYS,
  READ_ONLY_ALLOWED_ACTIONS,
  assertStripeEnv,
  bannerFor,
  billingAccess,
  billingPricesFor,
  chargeSmsWithCredits,
  checkoutTrialEnd,
  endOfLocalDay,
  extraSeatsChange,
  mapStripeStatus,
  parseBillingEnv,
  pastDueGraceEndsAt,
  priceLookupKey,
  seatLimitFor,
  seatLimitMessage,
  smsAllowanceFor,
  subscriptionAmountMinor,
  trialDaysLeft,
  trialEndsAtFor,
  type BillingSnapshot,
} from './billing';
import { MeResponse } from './shops';

const NY = 'America/New_York';
const LDN = 'Europe/London';
const KHI = 'Asia/Karachi';

const snap = (p: Partial<BillingSnapshot> = {}): BillingSnapshot => ({
  status: 'TRIALING',
  trialEndsAt: trialEndsAtFor(new Date('2026-12-10T15:00:00Z'), NY),
  hasSubscription: false,
  hasPaymentMethod: false,
  cancelAtPeriodEnd: false,
  currentPeriodEnd: null,
  pastDueSince: null,
  complimentaryUntil: null,
  extraSeats: 0,
  timezone: NY,
  ...p,
});

describe('trial end (F18)', () => {
  it('ends at the end of the 14th shop-local day, in each market', () => {
    // 10 Dec 10:00 New York → 24 Dec 23:59:59.999 New York (EST, UTC-5).
    expect(trialEndsAtFor(new Date('2026-12-10T15:00:00Z'), NY).toISOString()).toBe('2026-12-25T04:59:59.999Z');
    // 10 Dec 23:30 London (GMT) → 24 Dec.
    expect(trialEndsAtFor(new Date('2026-12-10T23:30:00Z'), LDN).toISOString()).toBe('2026-12-24T23:59:59.999Z');
    // 10 Dec 20:00 UTC is already 11 Dec in Karachi (UTC+5) → 25 Dec 23:59:59.999 Karachi.
    expect(trialEndsAtFor(new Date('2026-12-10T20:00:00Z'), KHI).toISOString()).toBe('2026-12-25T18:59:59.999Z');
  });
  it('is DST-correct (London trial over the March change)', () => {
    expect(trialEndsAtFor(new Date('2027-03-20T12:00:00Z'), LDN).toISOString()).toBe('2027-04-03T22:59:59.999Z');
    expect(endOfLocalDay('2027-03-28', LDN).toISOString()).toBe('2027-03-28T22:59:59.999Z');
  });
  it('days left counts shop-local days (0 on the last day)', () => {
    const end = trialEndsAtFor(new Date('2026-12-10T15:00:00Z'), NY);
    expect(trialDaysLeft(end, new Date('2026-12-20T15:00:00Z'), NY)).toBe(4);
    expect(trialDaysLeft(end, new Date('2026-12-25T04:00:00Z'), NY)).toBe(0); // 23:00 on the 24th in NY
    expect(trialDaysLeft(end, new Date('2026-12-25T06:00:00Z'), NY)).toBe(-1);
  });
  it('checkout keeps the trial only with more than 48 hours left (F21)', () => {
    const end = new Date('2026-12-25T04:59:59.999Z');
    expect(checkoutTrialEnd({ status: 'TRIALING', trialEndsAt: end }, new Date('2026-12-20T00:00:00Z'))).toEqual(end);
    expect(checkoutTrialEnd({ status: 'TRIALING', trialEndsAt: end }, new Date('2026-12-23T06:00:00Z'))).toBeNull();
    expect(checkoutTrialEnd({ status: 'CANCELED', trialEndsAt: end }, new Date('2026-12-20T00:00:00Z'))).toBeNull();
  });
});

describe('billingAccess (F20, B6 table)', () => {
  it('trial: FULL until the last instant, READ_ONLY TRIAL_ENDED one ms later', () => {
    const b = snap();
    const last = billingAccess(b, b.trialEndsAt);
    expect(last.mode).toBe('FULL');
    expect(last.banner.owner?.kind).toBe('TRIAL_ENDS_TODAY');
    const after = billingAccess(b, new Date(b.trialEndsAt.getTime() + 1));
    expect(after).toMatchObject({ mode: 'READ_ONLY', reason: 'TRIAL_ENDED', effectiveStatus: 'TRIAL_ENDED', smsAllowance: 0, seatLimit: 5, paid: false });
    expect(after.banner.owner).toMatchObject({ kind: 'TRIAL_ENDED', tone: 'warning', date: '2026-12-24', dismiss: null });
  });
  it('trial banners from 4 days left, dismissible for the day; none before', () => {
    const b = snap();
    expect(billingAccess(b, new Date('2026-12-19T15:00:00Z')).banner.owner).toBeNull(); // 5 days left
    const four = billingAccess(b, new Date('2026-12-20T15:00:00Z'));
    expect(four.banner.owner).toEqual({ kind: 'TRIAL_ENDING', tone: 'info', daysLeft: 4, date: '2026-12-24', pastDueDays: null, dismiss: 'day' });
    expect(four.banner.member).toEqual(four.banner.owner);
    expect(four.trialDaysLeft).toBe(4);
    expect(four.smsAllowance).toBe(50);
    expect(four.seatLimit).toBe(5);
  });
  it('trial with a subscription (Stripe trial) is FULL and paid, plan SMS and extra seats', () => {
    const a = billingAccess(snap({ hasSubscription: true, extraSeats: 2, trialEndsAt: new Date('2026-01-01T00:00:00Z') }), new Date('2026-12-20T00:00:00Z'));
    expect(a).toMatchObject({ mode: 'FULL', paid: true, smsAllowance: 300, seatLimit: 7 });
  });
  it('trial with a subscription set to cancel: owner CANCEL_SCHEDULED at the period end (trial end fallback), members none (BUG-S6-02)', () => {
    const now = new Date('2026-12-20T15:00:00Z');
    expect(billingAccess(snap({ hasSubscription: true }), now).banner).toEqual({ owner: null, member: null });
    const withEnd = billingAccess(snap({ hasSubscription: true, cancelAtPeriodEnd: true, currentPeriodEnd: new Date('2027-01-07T04:59:59Z') }), now);
    expect(withEnd).toMatchObject({ mode: 'FULL', effectiveStatus: 'TRIALING' });
    expect(withEnd.banner.owner).toMatchObject({ kind: 'CANCEL_SCHEDULED', tone: 'info', date: '2027-01-06', dismiss: 'week' });
    expect(withEnd.banner.member).toBeNull();
    const fallback = billingAccess(snap({ hasSubscription: true, cancelAtPeriodEnd: true }), now);
    expect(fallback.banner.owner).toMatchObject({ kind: 'CANCEL_SCHEDULED', date: '2026-12-24' });
  });
  it('ACTIVE: owner banner only when cancelling', () => {
    expect(billingAccess(snap({ status: 'ACTIVE', hasSubscription: true }), new Date()).banner).toEqual({ owner: null, member: null });
    const c = billingAccess(snap({ status: 'ACTIVE', hasSubscription: true, cancelAtPeriodEnd: true, currentPeriodEnd: new Date('2027-01-24T15:00:00Z') }), new Date());
    expect(c.banner.owner).toMatchObject({ kind: 'CANCEL_SCHEDULED', date: '2027-01-24', dismiss: 'week' });
    expect(c.banner.member).toBeNull();
  });
  it('PAST_DUE: FULL for 14 days (end of local day), owner banner at once, members from day 7', () => {
    const since = new Date('2026-12-24T15:00:00Z');
    const b = snap({ status: 'PAST_DUE', hasSubscription: true, pastDueSince: since });
    const grace = pastDueGraceEndsAt(since, NY);
    expect(grace.toISOString()).toBe('2027-01-08T04:59:59.999Z');
    const d1 = billingAccess(b, new Date('2026-12-25T15:00:00Z'));
    expect(d1.mode).toBe('FULL');
    expect(d1.banner.owner).toMatchObject({ kind: 'PAYMENT_FAILED_GRACE', date: '2027-01-07', pastDueDays: 1, dismiss: null });
    expect(d1.banner.member).toBeNull();
    const d7 = billingAccess(b, new Date('2026-12-31T15:00:00Z'));
    expect(d7.banner.member).toMatchObject({ kind: 'BILLING_NEEDS_ATTENTION', tone: 'info', dismiss: 'day' });
    expect(billingAccess(b, grace).mode).toBe('FULL');
    // BF7 / O6: members see it from exactly 7 whole days (≥ 7 × 24 h), not one ms earlier.
    const seven = new Date(since.getTime() + 7 * 86_400_000);
    expect(billingAccess(b, new Date(seven.getTime() - 1)).banner.member).toBeNull();
    expect(billingAccess(b, seven).banner.member).toMatchObject({ kind: 'BILLING_NEEDS_ATTENTION', pastDueDays: 7 });
    const ro = billingAccess(b, new Date(grace.getTime() + 1));
    expect(ro).toMatchObject({ mode: 'READ_ONLY', reason: 'PAYMENT_FAILED', smsAllowance: 0 });
  });
  it('UNPAID and CANCELED are read-only', () => {
    expect(billingAccess(snap({ status: 'UNPAID' }), new Date())).toMatchObject({ mode: 'READ_ONLY', reason: 'PAYMENT_FAILED' });
    const c = billingAccess(snap({ status: 'CANCELED' }), new Date());
    expect(c).toMatchObject({ mode: 'READ_ONLY', reason: 'CANCELED' });
    expect(c.banner.owner?.kind).toBe('CANCELED');
  });
  it('COMPLIMENTARY: FULL forever or until a date; banner from 14 days before; then COMPLIMENTARY_ENDED (G10)', () => {
    expect(billingAccess(snap({ status: 'COMPLIMENTARY' }), new Date())).toMatchObject({ mode: 'FULL', paid: true, smsAllowance: 300, banner: { owner: null } });
    const until = endOfLocalDay('2027-06-30', NY);
    const b = snap({ status: 'COMPLIMENTARY', complimentaryUntil: until });
    expect(billingAccess(b, new Date('2027-06-01T15:00:00Z')).banner.owner).toBeNull();
    expect(billingAccess(b, new Date('2027-06-20T15:00:00Z')).banner.owner).toMatchObject({ kind: 'COMPLIMENTARY_ENDING', date: '2027-06-30', daysLeft: 10 });
    expect(billingAccess(b, new Date(until.getTime() + 1))).toMatchObject({ mode: 'READ_ONLY', reason: 'COMPLIMENTARY_ENDED' });
  });
  it('provider none makes every shop complimentary (BILLING_ASSUME_PAID compatibility)', () => {
    expect(billingAccess(snap({ status: 'CANCELED' }), new Date(), { provider: 'none' })).toMatchObject({ mode: 'FULL', effectiveStatus: 'COMPLIMENTARY', smsAllowance: 300 });
  });
  it('SMS allowance (F30): override wins while FULL, read-only is always 0', () => {
    const b = snap();
    const now = new Date('2026-12-15T00:00:00Z');
    expect(smsAllowanceFor(b, now)).toBe(50);
    expect(smsAllowanceFor(b, now, { smsOverride: 7 })).toBe(7);
    expect(smsAllowanceFor(snap({ status: 'ACTIVE' }), now, { smsSegmentsPlan: 400 })).toBe(400);
    expect(smsAllowanceFor(snap({ status: 'CANCELED' }), now, { smsOverride: 7 })).toBe(0);
  });
  it('seat limit (F29): 5 in the trial and read-only, 5 + extras otherwise, extras capped at 20', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    expect(seatLimitFor(snap({ extraSeats: 3 }), now)).toBe(5);
    expect(seatLimitFor(snap({ status: 'ACTIVE', extraSeats: 3 }), now)).toBe(8);
    expect(seatLimitFor(snap({ status: 'ACTIVE', extraSeats: 99 }), now)).toBe(25);
    expect(seatLimitFor(snap({ status: 'CANCELED', extraSeats: 3 }), now)).toBe(5);
  });
  it('bannerFor picks owner or member variant', () => {
    const a = billingAccess(snap({ status: 'ACTIVE', cancelAtPeriodEnd: true, currentPeriodEnd: new Date('2027-01-24T15:00:00Z') }), new Date());
    expect(bannerFor(a, true)?.kind).toBe('CANCEL_SCHEDULED');
    expect(bannerFor(a, false)).toBeNull();
  });
  it('exports the read-only allow-list (G9)', () => {
    expect(READ_ONLY_ALLOWED_ACTIONS).toEqual(['auth', 'billing', 'read', 'print_log', 'customer_privacy', 'register_close', 'clock_out', 'staff_deactivate', 'support']);
  });
});

describe('prices (R1, F24)', () => {
  it('lookup keys cover every region and interval; PK has no SMS bundle', () => {
    expect(priceLookupKey('US', 'standard', 'year')).toBe('standard_year_usd');
    expect(priceLookupKey('GB', 'sms_bundle')).toBe('sms_1000_gbp');
    expect(() => priceLookupKey('PK', 'sms_bundle')).toThrow();
    expect(PRICE_LOOKUP_KEYS).toHaveLength(14);
    expect(new Set(PRICE_LOOKUP_KEYS).size).toBe(14);
  });
  it('amounts: plan + extra users; PK billed in USD', () => {
    expect(subscriptionAmountMinor('US', 'month', 2)).toBe(6000);
    expect(subscriptionAmountMinor('GB', 'year', 1)).toBe(42240);
    expect(PLAN_DISPLAY_PRICES.PK.currency).toBe('USD');
    expect(billingPricesFor('PK')).toMatchObject({ currency: 'USD', smsBundle: null, confirmed: false });
  });
});

describe('seats (BL5)', () => {
  it('adding charges now, removing needs room', () => {
    expect(extraSeatsChange(0, 2, 5)).toEqual({ ok: true, direction: 'up', prorationBehavior: 'always_invoice', newLimit: 7 });
    expect(extraSeatsChange(2, 1, 7)).toEqual({ ok: false, code: 'SEATS_IN_USE', used: 7, newLimit: 6, mustRemove: 1 });
    expect(extraSeatsChange(2, 1, 6)).toMatchObject({ ok: true, direction: 'down', prorationBehavior: 'create_prorations' });
    expect(extraSeatsChange(0, 21, 1)).toEqual({ ok: false, code: 'VALIDATION_FAILED' });
  });
  it('seat-limit copy per viewer', () => {
    expect(seatLimitMessage(5, true, true)).toBe('Your trial includes 5 users. Extra users are available after you subscribe.');
    expect(seatLimitMessage(7, false)).toBe('Your plan includes 7 users. Ask the owner to add users.');
  });
});

describe('Stripe status map (B5.7)', () => {
  it('maps and keeps the previous status for incomplete', () => {
    expect(mapStripeStatus('past_due', 'ACTIVE')).toBe('PAST_DUE');
    expect(mapStripeStatus('paused', 'ACTIVE')).toBe('UNPAID');
    expect(mapStripeStatus('incomplete', 'TRIALING')).toBe('TRIALING');
  });
});

describe('SMS credits (F31)', () => {
  const u = { used: 298, overflowUsed: 0, allowance: 300, overflowAllowance: 20, credits: 5 };
  it('allowance → credits → manual overflow', () => {
    expect(chargeSmsWithCredits(u, 4, 'STATUS')).toEqual({ ok: true, fromAllowance: 2, fromCredits: 2, fromOverflow: 0, overQuota: false });
    expect(chargeSmsWithCredits(u, 9, 'STATUS')).toEqual({ ok: false, code: 'SMS_QUOTA_EXCEEDED' });
    expect(chargeSmsWithCredits(u, 9, 'MANUAL')).toEqual({ ok: true, fromAllowance: 2, fromCredits: 5, fromOverflow: 2, overQuota: true });
    expect(chargeSmsWithCredits(u, 3, 'KEYWORD_REPLY')).toMatchObject({ fromAllowance: 0, fromCredits: 0 });
  });
});

describe('environment (F23, B9.2)', () => {
  it('defaults to fake in dev/test/staging, requires stripe in production', () => {
    expect(parseBillingEnv({ NODE_ENV: 'test' }).provider).toBe('fake');
    expect(parseBillingEnv({ NODE_ENV: 'production', REPAIROS_ENV: 'staging' }).provider).toBe('fake');
    expect(() => parseBillingEnv({ NODE_ENV: 'production' })).toThrow(/BILLING_PROVIDER=stripe/);
    expect(parseBillingEnv({ NODE_ENV: 'production' }, { requireExplicitInProduction: false }).provider).toBe('stripe');
    expect(() => parseBillingEnv({ NODE_ENV: 'production', BILLING_PROVIDER: 'fake' })).toThrow();
    expect(parseBillingEnv({ NODE_ENV: 'production', BILLING_PROVIDER: 'stripe' }).provider).toBe('stripe');
    expect(() => parseBillingEnv({ NODE_ENV: 'test', BILLING_PROVIDER: 'paypal' })).toThrow();
  });
  it('BF6: BILLING_ASSUME_PAID has no effect (warning) and production refuses to start with it', () => {
    const r = parseBillingEnv({ NODE_ENV: 'test', BILLING_ASSUME_PAID: '1' });
    expect(r.provider).toBe('fake');
    expect(r.warnings[0]).toMatch(/no effect/);
    const staging = parseBillingEnv({ NODE_ENV: 'production', REPAIROS_ENV: 'staging', BILLING_PROVIDER: 'stripe', BILLING_ASSUME_PAID: '1' });
    expect(staging.provider).toBe('stripe');
    expect(parseBillingEnv({ NODE_ENV: 'test', BILLING_PROVIDER: 'fake', BILLING_ASSUME_PAID: '1' }).provider).toBe('fake');
    expect(() => parseBillingEnv({ NODE_ENV: 'production', BILLING_PROVIDER: 'stripe', BILLING_ASSUME_PAID: '1' })).toThrow(/not allowed in production/);
    expect(() =>
      parseBillingEnv({ NODE_ENV: 'production', BILLING_PROVIDER: 'stripe', BILLING_ASSUME_PAID: '1' }, { requireExplicitInProduction: false }),
    ).toThrow(/not allowed in production/);
  });
  it('PB8.3: production refuses a Stripe test-mode key', () => {
    expect(() => assertStripeEnv({ NODE_ENV: 'production', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' })).toThrow(/live Stripe key/);
    expect(assertStripeEnv({ NODE_ENV: 'production', STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }).secretKey).toBe('sk_live_x');
    expect(assertStripeEnv({ NODE_ENV: 'test', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }).secretKey).toBe('sk_test_x');
  });
  it('stripe keys: both required, staging refuses live keys', () => {
    expect(() => assertStripeEnv({ STRIPE_SECRET_KEY: 'sk_test_x' })).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(() => assertStripeEnv({ STRIPE_SECRET_KEY: 'sk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', REPAIROS_ENV: 'staging' })).toThrow(/test-mode/);
    // Review fix 6: restricted live keys too.
    expect(() => assertStripeEnv({ STRIPE_SECRET_KEY: 'rk_live_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', REPAIROS_ENV: 'staging' })).toThrow(/test-mode/);
    expect(assertStripeEnv({ STRIPE_SECRET_KEY: 'rk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', REPAIROS_ENV: 'staging' }).secretKey).toBe('rk_test_x');
    expect(assertStripeEnv({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }).secretKey).toBe('sk_test_x');
  });
});

describe('DTOs', () => {
  it('MeResponse still parses without billing (older API), and with it', () => {
    const banner = { kind: 'TRIAL_ENDING', tone: 'info', daysLeft: 3, date: '2026-12-27', pastDueDays: null, dismiss: 'day' } as const;
    const billing = { mode: 'FULL', reason: null, banner, status: 'TRIALING', trialEndsAt: '2026-12-28T04:59:59.999Z', trialDaysLeft: 3, isOwnerBilling: true, allowedWhenReadOnly: [...READ_ONLY_ALLOWED_ACTIONS] };
    expect(MeBilling.parse(billing).banner?.kind).toBe('TRIAL_ENDING');
    expect(MeResponse.shape.billing.safeParse(undefined).success).toBe(true);
  });
  it('status and details schemas accept a minimal owner payload', () => {
    const status = {
      mode: 'FULL',
      reason: null,
      effectiveStatus: 'ACTIVE',
      banner: null,
      trialDaysLeft: null,
      trialEndsAt: null,
      canManage: true,
      seats: { used: 4, included: 5, extra: 2, limit: 7 },
      sms: { used: 10, allowance: 300, credits: 0 },
    };
    expect(BillingStatusResponse.parse(status).seats.limit).toBe(7);
    const details = BillingDetails.parse({
      ...status,
      provider: 'fake',
      plan: 'STANDARD',
      status: 'ACTIVE',
      interval: 'month',
      priceRegion: 'US',
      prices: billingPricesFor('US'),
      hasStripeCustomer: true,
      hasSubscription: true,
      hasPaymentMethod: true,
      currentPeriodEnd: '2027-01-24T15:00:00.000Z',
      nextPayment: { date: '2027-01-24', amountMinor: 6000, currency: 'USD' },
      cancelAtPeriodEnd: false,
      cancelAt: null,
      pastDueSince: null,
      graceEndsAt: null,
      readOnlySince: null,
      trial: null,
      complimentaryUntil: null,
      maxExtraSeats: 20,
      smsBundle: { available: true, segments: 1000, amountMinor: 1500 },
      version: 3,
      actions: { subscribe: false, managePortal: true, switchToAnnual: true, changeSeats: true, resume: false, buySmsBundle: true },
      test: null,
    });
    expect(details.prices.standard.month).toBe(5000);
  });
});
