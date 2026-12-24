import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type AppliedSubscription,
  BILLING_RETURN_PATHS,
  type BillingInterval,
  CHECKOUT_SESSION_TTL_MINUTES,
  PLAN_DISPLAY_PRICES,
  type PriceRegion,
  SMS_BUNDLE_SEGMENTS,
  type StripeSubscriptionStatus,
  subscriptionAmountMinor,
} from '@repairos/contracts';
import {
  type BillingProvider,
  BillingNotConfiguredError,
  type CheckoutInput,
  type CheckoutSessionInfo,
  type SubscriptionUpdateInput,
  type WebhookEventInfo,
} from './provider';

/**
 * `BILLING_PROVIDER=fake` (F23, R2, G8): billing without Stripe, for staging and development. No network calls.
 *
 * - **Checkout sessions are signed tokens** (`fcs_<payload>.<hmac>`, HMAC-SHA256 with a key derived from
 *   BETTER_AUTH_SECRET): stateless, so they work on serverless instances, can't be forged for another shop, and expire
 *   after 30 minutes. A subscription session is only payable while it is the shop's `pendingCheckoutSessionId` (a newer
 *   checkout "expires" it, F22).
 * - **The fake "Stripe" keeps its state in the billing row itself** (`stripeSubscriptionId` = `fsub_<shopId>_<created>`,
 *   `stripeStatus`, `interval`, `currentPeriodEnd`, …). `retrieveSubscription` rebuilds the subscription from it and
 *   lets time pass like Stripe would (a trial or period that ended renews; a period that ended with
 *   cancel-at-period-end cancels). Every change, from the fake pages or the test controls, goes through the same
 *   `applySubscription` as Stripe (R2: the state machine is tested the same way).
 */

/** What the fake provider reads back from the billing row (the store is implemented by BillingCore). */
export interface FakeStoredBilling {
  shopId: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  stripeStatus: string | null;
  interval: string | null;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  trialEndsAt: Date;
  extraSeats: number;
  hasPaymentMethod: boolean;
  priceRegion: string | null;
  pendingCheckoutSessionId: string | null;
}

export interface FakeStateStore {
  load(shopId: string): Promise<FakeStoredBilling | null>;
  /** An SMS credit grant exists for this Checkout Session (the bundle was paid). */
  bundleGranted(shopId: string, sessionId: string): Promise<boolean>;
}

export interface FakeSessionPayload {
  /** shopId */
  s: string;
  k: 'sub' | 'sms';
  /** interval (subscription) */
  i?: BillingInterval;
  /** trial end, ms (subscription keeping the remaining trial, F21) */
  t?: number;
  r: PriceRegion;
  /** created, ms */
  c: number;
  /** expires, ms */
  e: number;
  n: string;
  /** requestKey (hash of the Idempotency-Key) */
  q?: string;
}

const SESSION_PREFIX = 'fcs_';
const SUB_PREFIX = 'fsub_';

export function fakeCustomerId(shopId: string): string {
  return `fcus_${shopId}`;
}

export function fakeSubscriptionId(shopId: string, createdUnix: number): string {
  return `${SUB_PREFIX}${shopId}_${createdUnix}`;
}

/** `fsub_<shopId>_<created>` → parts (shop ids may contain `_`: the created part is after the last one). */
export function parseFakeSubscriptionId(
  id: string,
): { shopId: string; createdUnix: number } | null {
  if (!id.startsWith(SUB_PREFIX)) return null;
  const rest = id.slice(SUB_PREFIX.length);
  const at = rest.lastIndexOf('_');
  if (at <= 0) return null;
  const createdUnix = Number(rest.slice(at + 1));
  return Number.isInteger(createdUnix) ? { shopId: rest.slice(0, at), createdUnix } : null;
}

/** Calendar-month / year add in UTC (period ends), clamped to the month's last day. */
export function addInterval(d: Date, interval: BillingInterval, n = 1): Date {
  const out = new Date(d.getTime());
  const day = out.getUTCDate();
  out.setUTCDate(1);
  if (interval === 'year') out.setUTCFullYear(out.getUTCFullYear() + n);
  else out.setUTCMonth(out.getUTCMonth() + n);
  const last = new Date(Date.UTC(out.getUTCFullYear(), out.getUTCMonth() + 1, 0)).getUTCDate();
  out.setUTCDate(Math.min(day, last));
  return out;
}

/**
 * Lets time pass on a fake subscription (what Stripe does on its own): a Stripe trial that ended becomes active
 * (first charge), a period that ended renews, or cancels when cancel-at-period-end was set. Past-due and unpaid
 * subscriptions stay (Stripe's retries are not simulated; the 14-day grace is RepairOS's own rule).
 */
export function evolveFakeSubscription(s: AppliedSubscription, now: Date): AppliedSubscription {
  const out = { ...s };
  if (
    out.stripeStatus === 'trialing' &&
    out.trialEnd &&
    Date.parse(out.trialEnd) <= now.getTime()
  ) {
    out.stripeStatus = out.cancelAtPeriodEnd ? 'canceled' : 'active';
    out.trialEnd = null;
    out.currentPeriodEnd =
      out.stripeStatus === 'canceled'
        ? out.currentPeriodEnd
        : addInterval(new Date(Date.parse(s.trialEnd!)), out.interval).toISOString();
    if (out.stripeStatus === 'canceled') out.cancelAtPeriodEnd = false;
  }
  if (
    out.stripeStatus === 'active' &&
    out.currentPeriodEnd &&
    Date.parse(out.currentPeriodEnd) <= now.getTime()
  ) {
    if (out.cancelAtPeriodEnd) {
      out.stripeStatus = 'canceled';
      out.cancelAtPeriodEnd = false;
    } else {
      let end = new Date(Date.parse(out.currentPeriodEnd));
      while (end.getTime() <= now.getTime()) end = addInterval(end, out.interval);
      out.currentPeriodEnd = end.toISOString();
    }
  }
  return out;
}

export class FakeBillingProvider implements BillingProvider {
  readonly name = 'fake' as const;
  private readonly key: Buffer;

  constructor(
    secret: string,
    private readonly appUrl: string,
    private readonly store: FakeStateStore,
  ) {
    this.key = createHmac('sha256', secret).update('repairos-fake-billing-session-v1').digest();
  }

  // ---------- signed sessions ----------

  private mac(payload: string): string {
    // 128 bits are plenty for a test-mode session; keeps the id under Stripe's 255-character session ids.
    return createHmac('sha256', this.key).update(payload).digest('base64url').slice(0, 22);
  }

  signSession(p: FakeSessionPayload): string {
    const payload = Buffer.from(JSON.stringify(p)).toString('base64url');
    return `${SESSION_PREFIX}${payload}.${this.mac(payload)}`;
  }

  /** The payload of a session id this server signed (any expiry); null when forged or malformed. */
  verifySession(id: string): FakeSessionPayload | null {
    if (!id.startsWith(SESSION_PREFIX)) return null;
    const [payload, mac] = id.slice(SESSION_PREFIX.length).split('.');
    if (!payload || !mac) return null;
    const want = Buffer.from(this.mac(payload));
    const got = Buffer.from(mac);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const p = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as FakeSessionPayload;
      return p &&
        typeof p.s === 'string' &&
        typeof p.e === 'number' &&
        (p.k === 'sub' || p.k === 'sms')
        ? p
        : null;
    } catch {
      return null;
    }
  }

  checkoutUrl(sessionId: string): string {
    return `${this.appUrl}${BILLING_RETURN_PATHS.fakeCheckout}?session=${encodeURIComponent(sessionId)}`;
  }

  private newSession(
    i: CheckoutInput,
    k: 'sub' | 'sms',
    extra: Partial<FakeSessionPayload>,
  ): { id: string; url: string } {
    const now = Date.now();
    const id = this.signSession({
      s: i.shopId,
      k,
      r: i.region,
      c: now,
      e: Math.min(i.expiresAt.getTime(), now + CHECKOUT_SESSION_TTL_MINUTES * 60_000),
      n: randomBytes(6).toString('base64url'),
      q: i.requestKey,
      ...extra,
    });
    return { id, url: this.checkoutUrl(id) };
  }

  // ---------- BillingProvider ----------

  async createCustomer(i: { shopId: string }): Promise<string> {
    return fakeCustomerId(i.shopId);
  }

  async createSubscriptionCheckout(
    i: CheckoutInput & { interval: BillingInterval; trialEnd: Date | null },
  ): Promise<{ id: string; url: string }> {
    return this.newSession(i, 'sub', {
      i: i.interval,
      ...(i.trialEnd ? { t: i.trialEnd.getTime() } : {}),
    });
  }

  async createBundleCheckout(i: CheckoutInput): Promise<{ id: string; url: string }> {
    if (!PLAN_DISPLAY_PRICES[i.region].smsBundle)
      throw new Error(`SMS bundles are not offered in ${i.region}`);
    return this.newSession(i, 'sms', {});
  }

  /** Nothing to do: a subscription session is payable only while it is the shop's pending one. */
  async expireCheckoutSession(): Promise<void> {}

  async retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionInfo | null> {
    const p = this.verifySession(sessionId);
    if (!p) return null;
    const stored = await this.store.load(p.s);
    if (!stored) return null;
    const prices = PLAN_DISPLAY_PRICES[p.r];
    const base = {
      id: sessionId,
      requestKey: p.q ?? null,
      shopId: p.s,
      customerId: stored.stripeCustomerId ?? fakeCustomerId(p.s),
      currency: prices.currency,
    };
    if (p.k === 'sms') {
      const paid = await this.store.bundleGranted(p.s, sessionId);
      return {
        ...base,
        mode: 'payment',
        status: paid ? 'complete' : p.e < Date.now() ? 'expired' : 'open',
        paymentStatus: paid ? 'paid' : 'unpaid',
        subscriptionId: null,
        kind: 'sms_bundle',
        segments: SMS_BUNDLE_SEGMENTS,
        amountTotal: prices.smsBundle?.amountMinor ?? null,
        url: paid || p.e < Date.now() ? null : this.checkoutUrl(sessionId),
      };
    }
    const sub = stored.stripeSubscriptionId
      ? parseFakeSubscriptionId(stored.stripeSubscriptionId)
      : null;
    const complete = !!sub && sub.createdUnix * 1000 >= Math.floor(p.c / 1000) * 1000;
    return {
      ...base,
      mode: 'subscription',
      status: complete ? 'complete' : p.e < Date.now() ? 'expired' : 'open',
      paymentStatus: complete ? (p.t ? 'no_payment_required' : 'paid') : 'unpaid',
      subscriptionId: complete ? stored.stripeSubscriptionId : null,
      kind: 'subscription',
      segments: null,
      amountTotal: subscriptionAmountMinor(p.r, p.i ?? 'month', 0),
      url: complete || p.e < Date.now() ? null : this.checkoutUrl(sessionId),
    };
  }

  async retrieveSubscription(
    subscriptionId: string,
    now: Date = new Date(),
  ): Promise<AppliedSubscription | null> {
    const parsed = parseFakeSubscriptionId(subscriptionId);
    if (!parsed) return null;
    const stored = await this.store.load(parsed.shopId);
    if (!stored || stored.stripeSubscriptionId !== subscriptionId) return null;
    return evolveFakeSubscription(fakeSubscriptionFromStored(stored, parsed.createdUnix), now);
  }

  async createPortalSession(): Promise<string> {
    return `${this.appUrl}${BILLING_RETURN_PATHS.fakePortal}`;
  }

  private async current(subscriptionId: string): Promise<AppliedSubscription> {
    const s = await this.retrieveSubscription(subscriptionId);
    if (!s) throw new BillingNotConfiguredError('Unknown test subscription');
    return s;
  }

  async updateSubscription(i: SubscriptionUpdateInput): Promise<AppliedSubscription> {
    const s = await this.current(i.subscriptionId);
    const now = new Date();
    const out = { ...s, extraSeats: i.extraSeats };
    if (i.interval !== s.interval) {
      out.interval = i.interval;
      // always_invoice: the new interval starts now (a running Stripe trial keeps its end).
      if (s.stripeStatus !== 'trialing')
        out.currentPeriodEnd = addInterval(now, i.interval).toISOString();
    }
    return out;
  }

  async previewUpdate(
    i: SubscriptionUpdateInput,
  ): Promise<{ amountDueNowMinor: number; creditMinor: number }> {
    const s = await this.current(i.subscriptionId);
    return fakeProrationPreview(s, i, new Date());
  }

  async resume(i: { subscriptionId: string }): Promise<AppliedSubscription> {
    return { ...(await this.current(i.subscriptionId)), cancelAtPeriodEnd: false };
  }

  parseWebhook(): WebhookEventInfo {
    throw new BillingNotConfiguredError('The fake billing provider has no webhooks');
  }
}

export function fakeSubscriptionFromStored(
  stored: FakeStoredBilling,
  createdUnix: number,
): AppliedSubscription {
  const status = (stored.stripeStatus ?? 'active') as StripeSubscriptionStatus;
  return {
    stripeSubscriptionId: stored.stripeSubscriptionId!,
    stripeCustomerId: stored.stripeCustomerId ?? fakeCustomerId(stored.shopId),
    stripeStatus: status,
    createdUnix,
    interval: stored.interval === 'year' ? 'year' : 'month',
    currentPeriodEnd: stored.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: stored.cancelAtPeriodEnd,
    trialEnd: status === 'trialing' ? stored.trialEndsAt.toISOString() : null,
    extraSeats: stored.extraSeats,
    hasPaymentMethod: stored.hasPaymentMethod,
    shopId: stored.shopId,
    priceRegion: (stored.priceRegion as PriceRegion | null) ?? null,
  };
}

/**
 * A prorated estimate like Stripe's (G11, G12): the unused part of the current period is credited at the old price and
 * the new price is charged for the new period (interval change, `always_invoice`) or the rest of the period (more
 * seats). Fewer seats: nothing due now, a credit on the next invoice.
 */
export function fakeProrationPreview(
  s: AppliedSubscription,
  i: SubscriptionUpdateInput,
  now: Date,
): { amountDueNowMinor: number; creditMinor: number } {
  const region = s.priceRegion ?? i.region;
  const end = s.currentPeriodEnd ? Date.parse(s.currentPeriodEnd) : now.getTime();
  const start = addInterval(new Date(end), s.interval, -1).getTime();
  const fraction = end > now.getTime() && end > start ? (end - now.getTime()) / (end - start) : 0;
  const trialing = s.stripeStatus === 'trialing';
  if (i.interval !== s.interval) {
    const credit = trialing
      ? 0
      : Math.round(subscriptionAmountMinor(region, s.interval, s.extraSeats) * fraction);
    const due = trialing ? 0 : subscriptionAmountMinor(region, i.interval, i.extraSeats);
    return { amountDueNowMinor: Math.max(0, due - credit), creditMinor: credit };
  }
  const perSeat = PLAN_DISPLAY_PRICES[region].extraUser[s.interval];
  const diff = Math.round((i.extraSeats - s.extraSeats) * perSeat * (trialing ? 0 : fraction));
  return diff >= 0
    ? { amountDueNowMinor: diff, creditMinor: 0 }
    : { amountDueNowMinor: 0, creditMinor: -diff };
}
