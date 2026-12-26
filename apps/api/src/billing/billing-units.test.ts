/**
 * Sprint 6 billing units without a database: BILLING_PROVIDER parsing (F23, B9.2), the Stripe mapping from recorded
 * fixtures (2026-12 API shapes), the fake provider's signed sessions and clock, the proration estimate, the Stripe
 * setup plan (F24) and the trial email date.
 */
import { PRICE_LOOKUP_KEYS } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { fixture } from '../../test/stripe-mock';
import { loadBillingConfig, loadConfig } from '../config';
import { loadNotifyConfig } from '@repairos/notifications';
import { trialDateText } from './billing-jobs.service';
import {
  addInterval,
  evolveFakeSubscription,
  FakeBillingProvider,
  fakeProrationPreview,
  parseFakeSubscriptionId,
  fakeSubscriptionId,
} from './fake.provider';
import { regionFromLookupKey } from './provider';
import { desiredPrices, planStripePrices } from './stripe-setup';
import {
  toAppliedSubscription,
  toCheckoutSessionInfo,
  toWebhookEventInfo,
} from './stripe.provider';

describe('loadBillingConfig (F23, B9.2)', () => {
  it('development/test and staging default to fake without Stripe keys; none is allowed there', () => {
    expect(loadBillingConfig({ NODE_ENV: 'test' })).toMatchObject({
      provider: 'fake',
      stripe: null,
    });
    expect(loadBillingConfig({ NODE_ENV: 'production', REPAIROS_ENV: 'staging' })).toMatchObject({
      provider: 'fake',
      stripe: null,
    });
    expect(
      loadBillingConfig({
        NODE_ENV: 'production',
        REPAIROS_ENV: 'staging',
        BILLING_PROVIDER: 'none',
      }).provider,
    ).toBe('none');
  });

  it('production requires BILLING_PROVIDER=stripe and both keys; staging refuses live keys', () => {
    expect(() => loadBillingConfig({ NODE_ENV: 'production' })).toThrow(
      /BILLING_PROVIDER=stripe is required/,
    );
    expect(() => loadBillingConfig({ NODE_ENV: 'production', BILLING_PROVIDER: 'fake' })).toThrow(
      /only allowed/,
    );
    expect(() => loadBillingConfig({ NODE_ENV: 'production', BILLING_PROVIDER: 'stripe' })).toThrow(
      /STRIPE_SECRET_KEY/,
    );
    expect(() =>
      loadBillingConfig({
        NODE_ENV: 'production',
        BILLING_PROVIDER: 'stripe',
        STRIPE_SECRET_KEY: 'sk_test_x',
      }),
    ).toThrow(/STRIPE_WEBHOOK_SECRET/);
    expect(
      loadBillingConfig({
        NODE_ENV: 'production',
        BILLING_PROVIDER: 'stripe',
        STRIPE_SECRET_KEY: 'sk_live_x',
        STRIPE_WEBHOOK_SECRET: 'whsec_x',
      }),
    ).toMatchObject({
      provider: 'stripe',
      stripe: { secretKey: 'sk_live_x', webhookSecret: 'whsec_x' },
    });
    // Sprint 7 (PB8.3): production refuses a Stripe test-mode key.
    expect(() =>
      loadBillingConfig({ NODE_ENV: 'production', BILLING_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' }),
    ).toThrow(/live Stripe key/);
    expect(() =>
      loadBillingConfig({
        NODE_ENV: 'production',
        REPAIROS_ENV: 'staging',
        BILLING_PROVIDER: 'stripe',
        STRIPE_SECRET_KEY: 'sk_live_x',
        STRIPE_WEBHOOK_SECRET: 'whsec_x',
      }),
    ).toThrow(/test-mode key/);
    // BF6: BILLING_ASSUME_PAID has no effect (the default provider stays), only a warning.
    expect(loadBillingConfig({ NODE_ENV: 'test', BILLING_ASSUME_PAID: '1' })).toMatchObject({
      provider: 'fake',
    });
    expect(loadBillingConfig({ NODE_ENV: 'test', BILLING_ASSUME_PAID: '1' }).warnings[0]).toMatch(
      /has no effect/,
    );
  });
});

describe('review fix 1: BILLING_ASSUME_PAID never overrides BILLING_PROVIDER', () => {
  const base = {
    NODE_ENV: 'test',
    APP_DATABASE_URL: 'postgresql://repairos_app:x@localhost:5432/x',
    BETTER_AUTH_SECRET: 'test-secret',
    BILLING_PROVIDER: 'stripe',
    STRIPE_SECRET_KEY: 'sk_test_x',
    STRIPE_WEBHOOK_SECRET: 'whsec_x',
    BILLING_ASSUME_PAID: '1',
  };
  it('stripe + BILLING_ASSUME_PAID=1 → stripe in the billing config AND the notification engine config', () => {
    const c = loadConfig(base);
    expect(c.billing.provider).toBe('stripe');
    expect(c.notify.billingProvider).toBe('stripe');
    expect(c.billing.warnings.join(' ')).toMatch(/has no effect/);
    expect(loadNotifyConfig(base).billingProvider).toBe('stripe');
  });
  it('production refuses to start with BILLING_ASSUME_PAID set (API and worker)', () => {
    const prod = { ...base, NODE_ENV: 'production' };
    expect(() => loadBillingConfig(prod)).toThrow(/BILLING_ASSUME_PAID/);
    expect(() => loadNotifyConfig({ ...prod, PUBLIC_WEBHOOK_BASE_URL: 'https://api.x', FIELD_ENCRYPTION_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i * 7 + 1)).toString('base64') })).toThrow(
      /BILLING_ASSUME_PAID/,
    );
  });
});

describe('Stripe mapping (recorded fixtures)', () => {
  it('subscription: items carry the period end; plan interval, extra-user quantity, trial, region, payment method', () => {
    const s = toAppliedSubscription(fixture('subscription', 'shop_1'));
    expect(s).toEqual({
      stripeSubscriptionId: 'sub_1QfixtureA',
      stripeCustomerId: 'cus_Rfixture01',
      stripeStatus: 'trialing',
      createdUnix: 1796947200,
      interval: 'month',
      currentPeriodEnd: new Date(1798156800 * 1000).toISOString(),
      cancelAtPeriodEnd: false,
      trialEnd: new Date(1798156800 * 1000).toISOString(),
      extraSeats: 2,
      hasPaymentMethod: true,
      shopId: 'shop_1',
      priceRegion: 'US',
    });
    const active = toAppliedSubscription({
      ...fixture<Record<string, unknown>>('subscription'),
      status: 'active',
    } as never);
    expect(active.trialEnd).toBeNull();
    expect(() =>
      toAppliedSubscription({
        ...fixture<Record<string, unknown>>('subscription'),
        status: 'weird',
      } as never),
    ).toThrow();
  });

  it('checkout sessions and webhook events point at the right objects', () => {
    expect(toCheckoutSessionInfo(fixture('checkout-session-bundle', 'shop_2'))).toMatchObject({
      kind: 'sms_bundle',
      mode: 'payment',
      paymentStatus: 'paid',
      shopId: 'shop_2',
      segments: 1000,
      amountTotal: 1500,
      currency: 'USD',
      subscriptionId: null,
    });
    expect(toCheckoutSessionInfo(fixture('checkout-session-subscription', 'shop_2'))).toMatchObject(
      {
        kind: 'subscription',
        subscriptionId: 'sub_1QfixtureA',
        paymentStatus: 'no_payment_required',
      },
    );
    const ev = (type: string, object: unknown) => ({ id: 'evt_1', type, data: { object } });
    expect(
      toWebhookEventInfo(ev('invoice.payment_failed', fixture('invoice-payment-failed'))),
    ).toMatchObject({ subscriptionId: 'sub_1QfixtureA', customerId: 'cus_Rfixture01' });
    // Older invoice shape (invoice.subscription).
    expect(
      toWebhookEventInfo(
        ev('invoice.paid', { object: 'invoice', subscription: 'sub_old', customer: 'cus_1' }),
      ),
    ).toMatchObject({ subscriptionId: 'sub_old' });
    expect(
      toWebhookEventInfo(
        ev('checkout.session.completed', fixture('checkout-session-subscription')),
      ),
    ).toMatchObject({ checkoutSessionId: 'cs_test_fixtureSub', subscriptionId: 'sub_1QfixtureA' });
    expect(
      toWebhookEventInfo(ev('customer.subscription.updated', fixture('subscription'))),
    ).toMatchObject({ subscriptionId: 'sub_1QfixtureA' });
    expect(regionFromLookupKey('standard_year_gbp')).toBe('GB');
    expect(regionFromLookupKey('extra_user_month_pk')).toBe('PK');
  });
});

describe('fake provider', () => {
  const store = { load: async () => null, bundleGranted: async () => false };
  const fake = new FakeBillingProvider('a'.repeat(40), 'http://app.test', store);
  const other = new FakeBillingProvider('b'.repeat(40), 'http://app.test', store);

  it('sessions are signed: tampering or another secret is refused; ids fit 255 characters', async () => {
    const { id, url } = await fake.createSubscriptionCheckout({
      shopId: 'c'.repeat(25),
      customerId: 'fcus_x',
      region: 'US',
      interval: 'month',
      trialEnd: new Date('2027-01-10T04:59:59.999Z'),
      idempotencyKey: 'k',
      requestKey: 'r'.repeat(16),
      successUrl: '',
      cancelUrl: '',
      expiresAt: new Date(Date.now() + 1800_000),
    });
    expect(id.length).toBeLessThanOrEqual(255);
    expect(url).toBe(
      `http://app.test/settings/billing/test-checkout?session=${encodeURIComponent(id)}`,
    );
    expect(fake.verifySession(id)).toMatchObject({
      k: 'sub',
      i: 'month',
      r: 'US',
      t: Date.parse('2027-01-10T04:59:59.999Z'),
    });
    expect(other.verifySession(id)).toBeNull();
    const [payload, mac] = id.slice(4).split('.');
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload!, 'base64url').toString()),
        s: 'someone_else',
      }),
    ).toString('base64url');
    expect(fake.verifySession(`fcs_${forged}.${mac}`)).toBeNull();
    expect(fake.verifySession('cs_test_123')).toBeNull();
  });

  it('subscription ids round-trip; time passes like Stripe (trial → active, renew, cancel at period end)', () => {
    const id = fakeSubscriptionId('shop_with_underscores', 1796947200);
    expect(parseFakeSubscriptionId(id)).toEqual({
      shopId: 'shop_with_underscores',
      createdUnix: 1796947200,
    });
    const base = {
      stripeSubscriptionId: id,
      stripeCustomerId: 'fcus',
      stripeStatus: 'trialing' as const,
      createdUnix: 1796947200,
      interval: 'month' as const,
      currentPeriodEnd: '2027-01-10T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      trialEnd: '2027-01-10T00:00:00.000Z',
      extraSeats: 0,
      hasPaymentMethod: true,
      shopId: 'shop',
      priceRegion: 'US' as const,
    };
    const active = evolveFakeSubscription(base, new Date('2027-01-11T00:00:00Z'));
    expect(active).toMatchObject({
      stripeStatus: 'active',
      trialEnd: null,
      currentPeriodEnd: '2027-02-10T00:00:00.000Z',
    });
    const renewed = evolveFakeSubscription({ ...active }, new Date('2027-03-15T00:00:00Z'));
    expect(renewed.currentPeriodEnd).toBe('2027-04-10T00:00:00.000Z');
    const cancelled = evolveFakeSubscription(
      { ...active, cancelAtPeriodEnd: true },
      new Date('2027-02-11T00:00:00Z'),
    );
    expect(cancelled).toMatchObject({ stripeStatus: 'canceled', cancelAtPeriodEnd: false });
    expect(
      evolveFakeSubscription(
        { ...active, stripeStatus: 'past_due' },
        new Date('2027-09-01T00:00:00Z'),
      ).stripeStatus,
    ).toBe('past_due');
    expect(addInterval(new Date('2027-01-31T00:00:00Z'), 'month').toISOString()).toBe(
      '2027-02-28T00:00:00.000Z',
    );
  });

  it('proration estimate: annual switch credits the unused month; fewer seats credit, more seats charge now', () => {
    const now = new Date('2027-01-16T00:00:00Z');
    const sub = {
      stripeSubscriptionId: 's',
      stripeCustomerId: 'c',
      stripeStatus: 'active' as const,
      createdUnix: 0,
      interval: 'month' as const,
      currentPeriodEnd: '2027-02-01T00:00:00.000Z',
      cancelAtPeriodEnd: false,
      trialEnd: null,
      extraSeats: 2,
      hasPaymentMethod: true,
      shopId: null,
      priceRegion: 'US' as const,
    };
    const input = {
      subscriptionId: 's',
      customerId: 'c',
      region: 'US' as const,
      interval: 'year' as const,
      extraSeats: 2,
      prorationBehavior: 'always_invoice' as const,
    };
    const year = fakeProrationPreview(sub, input, now);
    expect(year.creditMinor).toBe(Math.round(6000 * (16 / 31)));
    expect(year.amountDueNowMinor).toBe(48000 + 2 * 4800 - year.creditMinor);
    expect(fakeProrationPreview(sub, { ...input, interval: 'month', extraSeats: 4 }, now)).toEqual({
      amountDueNowMinor: Math.round(2 * 500 * (16 / 31)),
      creditMinor: 0,
    });
    expect(fakeProrationPreview(sub, { ...input, interval: 'month', extraSeats: 0 }, now)).toEqual({
      amountDueNowMinor: 0,
      creditMinor: Math.round(2 * 500 * (16 / 31)),
    });
    expect(fakeProrationPreview({ ...sub, stripeStatus: 'trialing' }, input, now)).toEqual({
      amountDueNowMinor: 0,
      creditMinor: 0,
    });
  });
});

describe('Stripe setup plan (F24)', () => {
  it('creates every lookup key once; keeps matching prices; replaces changed ones (transfer + archive)', () => {
    const desired = desiredPrices();
    expect(desired.map((d) => d.lookupKey).sort()).toEqual([...PRICE_LOOKUP_KEYS].sort());
    expect(desired.find((d) => d.lookupKey === 'standard_month_pk')).toMatchObject({
      currency: 'usd',
      unitAmount: 2000,
      interval: 'month',
    });
    expect(desired.find((d) => d.lookupKey === 'sms_1000_gbp')).toMatchObject({
      currency: 'gbp',
      unitAmount: 1200,
      interval: null,
      product: 'sms_bundle',
    });
    const fresh = planStripePrices([]);
    expect(fresh.create).toHaveLength(desired.length);
    const existing = desired.map((d, i) => ({
      id: `price_${i}`,
      lookupKey: d.lookupKey,
      product: `repairos_${d.product}`,
      currency: d.currency,
      unitAmount: d.lookupKey === 'standard_month_usd' ? 4900 : d.unitAmount,
      interval: d.interval,
      active: true,
    }));
    const plan = planStripePrices(existing);
    expect(plan.create.map((d) => d.lookupKey)).toEqual(['standard_month_usd']);
    expect(plan.archive).toEqual([existing.find((e) => e.lookupKey === 'standard_month_usd')!.id]);
    expect(plan.keep).toHaveLength(desired.length - 1);
  });
});

describe('trial email date', () => {
  it('"27 Dec" in the UK and Pakistan, "Dec 27" in the US, in the shop timezone', () => {
    const at = new Date('2026-12-28T04:59:59.999Z');
    expect(trialDateText(at, 'US', 'America/New_York')).toBe('Dec 27');
    expect(trialDateText(at, 'GB', 'Europe/London')).toBe('28 Dec');
    expect(trialDateText(at, 'PK', 'Asia/Karachi')).toBe('28 Dec');
  });
});
