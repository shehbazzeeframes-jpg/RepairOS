import {
  type AppliedSubscription,
  type BillingInterval,
  CHECKOUT_SESSION_TTL_MINUTES,
  type CurrencyCode,
  MAX_EXTRA_SEATS,
  PLAN_DISPLAY_PRICES,
  PRICE_LOOKUP_KEYS,
  priceLookupKey,
  type PriceRegion,
  SMS_BUNDLE_METADATA_KIND,
  SMS_BUNDLE_SEGMENTS,
  StripeSubscriptionStatus,
} from '@repairos/contracts';
import Stripe from 'stripe';
import {
  type BillingProvider,
  BillingProviderError,
  type CheckoutInput,
  type CheckoutSessionInfo,
  regionFromLookupKey,
  type SubscriptionUpdateInput,
  type WebhookEventInfo,
  WebhookSignatureError,
} from './provider';

/**
 * The real Stripe provider (B2–B5, F21–F27). Only this file imports the Stripe SDK. Every call that creates or
 * changes something carries an idempotency key derived from the request's Idempotency-Key (B5.8); webhooks are
 * verified over the raw body with a 5-minute tolerance by the Stripe library (constant-time compare, B5.2).
 *
 * Shapes follow the Stripe API version the SDK pins (2026-12-16): `current_period_end` lives on subscription items,
 * an invoice's subscription on `parent.subscription_details.subscription` (older payloads: `invoice.subscription`,
 * `subscription.current_period_end`, both still read).
 */

/** The parts of the SDK client this provider uses (tests pass a mock with the same shape; no network in tests). */
export type StripeClient = Pick<
  Stripe,
  'customers' | 'checkout' | 'subscriptions' | 'billingPortal' | 'invoices' | 'prices' | 'webhooks'
>;

/** B5.2: signatures older than 5 minutes are refused. */
export const STRIPE_WEBHOOK_TOLERANCE_SECONDS = 300;

export interface StripeProviderOptions {
  webhookSecret: string;
  /** STRIPE_AUTOMATIC_TAX=1 (F34, R3: off). */
  automaticTax: boolean;
  /** lookup key → price id, resolved at startup (`resolveStripePrices`). */
  prices: ReadonlyMap<string, string>;
}

export function createStripeClient(secretKey: string): StripeClient {
  return new Stripe(secretKey, {
    maxNetworkRetries: 2,
    timeout: 20_000,
    appInfo: { name: 'RepairOS' },
  });
}

/** Unix seconds. */
const unix = (d: Date) => Math.floor(d.getTime() / 1000);
const iso = (s: number | null | undefined) =>
  typeof s === 'number' && s > 0 ? new Date(s * 1000).toISOString() : null;
const idOf = (v: unknown): string | null =>
  typeof v === 'string'
    ? v
    : v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string'
      ? (v as { id: string }).id
      : null;

/** Wraps a Stripe call: Stripe and network errors become BillingProviderError (message without request data). */
async function call<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const e = err as { code?: string; type?: string; message?: string };
    throw new BillingProviderError(
      `Stripe ${what} failed: ${e.type ?? 'error'}${e.code ? ` ${e.code}` : ''}`,
      e.code ?? e.type ?? null,
    );
  }
}

/**
 * F24: resolves every lookup key to its active price id (startup). A missing key fails startup naming it. In
 * non-production a Stripe amount that differs from `PLAN_DISPLAY_PRICES` is reported as a warning (Stripe is the
 * truth at checkout).
 */
export async function resolveStripePrices(
  client: StripeClient,
  opts: { warn?: (msg: string) => void } = {},
): Promise<Map<string, string>> {
  const found = new Map<string, { id: string; amount: number | null; currency: string }>();
  for (let i = 0; i < PRICE_LOOKUP_KEYS.length; i += 10) {
    const keys = PRICE_LOOKUP_KEYS.slice(i, i + 10);
    const page = await call('prices.list', () =>
      client.prices.list({ lookup_keys: [...keys], active: true, limit: 100 }),
    );
    for (const p of page.data)
      if (p.lookup_key)
        found.set(p.lookup_key, { id: p.id, amount: p.unit_amount, currency: p.currency });
  }
  const missing = PRICE_LOOKUP_KEYS.filter((k) => !found.has(k));
  if (missing.length)
    throw new Error(
      `Stripe prices missing for lookup keys: ${missing.join(', ')} (run pnpm billing:stripe-setup)`,
    );
  for (const region of Object.keys(PLAN_DISPLAY_PRICES) as PriceRegion[]) {
    const display = PLAN_DISPLAY_PRICES[region];
    const expect: [string, number][] = [
      [priceLookupKey(region, 'standard', 'month'), display.standard.month],
      [priceLookupKey(region, 'standard', 'year'), display.standard.year],
      [priceLookupKey(region, 'extra_user', 'month'), display.extraUser.month],
      [priceLookupKey(region, 'extra_user', 'year'), display.extraUser.year],
      ...(display.smsBundle
        ? ([[priceLookupKey(region, 'sms_bundle'), display.smsBundle.amountMinor]] as [
            string,
            number,
          ][])
        : []),
    ];
    for (const [key, amount] of expect) {
      const p = found.get(key)!;
      if (p.amount !== amount || p.currency.toUpperCase() !== display.currency) {
        opts.warn?.(
          `Stripe price ${key} is ${p.amount} ${p.currency.toUpperCase()}, the display table says ${amount} ${display.currency}`,
        );
      }
    }
  }
  return new Map([...found].map(([k, v]) => [k, v.id]));
}

interface ItemLike {
  id: string;
  quantity?: number | null;
  current_period_end?: number | null;
  price: {
    id: string;
    lookup_key?: string | null;
    /** Product id (string) or the expanded product; `repairos_standard` / `repairos_extra_user` (stripe-setup). */
    product?: unknown;
    recurring?: { interval?: string } | null;
  };
}

interface SubscriptionLike {
  id: string;
  customer: unknown;
  status: string;
  created: number;
  cancel_at_period_end: boolean;
  trial_end?: number | null;
  current_period_end?: number | null;
  default_payment_method?: unknown;
  metadata?: Record<string, string> | null;
  items: { data: ItemLike[] };
  /** Set while an update made with `payment_behavior: pending_if_incomplete` waits for its invoice to be paid. */
  pending_update?: unknown;
}

/** stripe-setup's product ids (SETUP_PRODUCTS): a price keeps its product when its lookup key moves to a new price. */
const STANDARD_PRODUCT = 'repairos_standard';
const EXTRA_USER_PRODUCT = 'repairos_extra_user';
// Review fix 4: a grandfathered price (lookup key transferred to a newer price) has no lookup key any more, so the
// item is recognised by its product first, the lookup key second.
const isPlanItem = (i: ItemLike) =>
  idOf(i.price.product) === STANDARD_PRODUCT || (i.price.lookup_key ?? '').startsWith('standard_');
const isExtraItem = (i: ItemLike) =>
  idOf(i.price.product) === EXTRA_USER_PRODUCT ||
  (i.price.lookup_key ?? '').startsWith('extra_user_');

/** Stripe subscription → the shape `applySubscription` stores (B5.7). Exported for the fixture tests. */
export function toAppliedSubscription(sub: SubscriptionLike): AppliedSubscription {
  const status = StripeSubscriptionStatus.safeParse(sub.status);
  if (!status.success)
    throw new BillingProviderError(`Unknown Stripe subscription status ${sub.status}`);
  const plan = sub.items.data.find(isPlanItem) ?? sub.items.data[0];
  const extra = sub.items.data.find(isExtraItem);
  const interval: BillingInterval = plan?.price.recurring?.interval === 'year' ? 'year' : 'month';
  const customerId = idOf(sub.customer);
  if (!customerId) throw new BillingProviderError('Stripe subscription without a customer');
  return {
    stripeSubscriptionId: sub.id,
    stripeCustomerId: customerId,
    stripeStatus: status.data,
    createdUnix: sub.created,
    interval,
    currentPeriodEnd: iso(plan?.current_period_end ?? sub.current_period_end),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    trialEnd: status.data === 'trialing' ? iso(sub.trial_end) : null,
    extraSeats: Math.min(MAX_EXTRA_SEATS, Math.max(0, extra?.quantity ?? 0)),
    hasPaymentMethod: sub.default_payment_method != null,
    shopId: sub.metadata?.shopId ?? null,
    priceRegion: regionFromLookupKey(plan?.price.lookup_key),
    // Review fix 3: the items above are still the old ones until the pending update's invoice is paid.
    ...(sub.pending_update ? { pendingUpdate: true } : {}),
  };
}

interface SessionLike {
  id: string;
  mode: string;
  status: string | null;
  payment_status: string;
  client_reference_id?: string | null;
  customer?: unknown;
  subscription?: unknown;
  metadata?: Record<string, string> | null;
  amount_total?: number | null;
  currency?: string | null;
  url?: string | null;
}

export function toCheckoutSessionInfo(s: SessionLike): CheckoutSessionInfo {
  const kind =
    s.metadata?.kind === SMS_BUNDLE_METADATA_KIND
      ? 'sms_bundle'
      : s.mode === 'subscription'
        ? 'subscription'
        : null;
  const currency = s.currency ? (s.currency.toUpperCase() as CurrencyCode) : null;
  return {
    id: s.id,
    mode: s.mode === 'payment' ? 'payment' : 'subscription',
    status: s.status === 'complete' ? 'complete' : s.status === 'expired' ? 'expired' : 'open',
    paymentStatus:
      s.payment_status === 'paid'
        ? 'paid'
        : s.payment_status === 'no_payment_required'
          ? 'no_payment_required'
          : 'unpaid',
    shopId: s.client_reference_id ?? s.metadata?.shopId ?? null,
    customerId: idOf(s.customer),
    subscriptionId: idOf(s.subscription),
    kind,
    segments: s.metadata?.segments ? Number(s.metadata.segments) || null : null,
    amountTotal: s.amount_total ?? null,
    currency: currency === 'USD' || currency === 'GBP' || currency === 'PKR' ? currency : null,
    requestKey: s.metadata?.requestKey ?? null,
    url: s.status === 'open' ? (s.url ?? null) : null,
  };
}

/** What a verified event points at (B5.4/B5.6). Exported for the fixture tests. */
export function toWebhookEventInfo(event: {
  id: string;
  type: string;
  data: { object: unknown };
}): WebhookEventInfo {
  const o = (event.data.object ?? {}) as Record<string, unknown> & { object?: string };
  const out: WebhookEventInfo = {
    id: event.id,
    type: event.type,
    subscriptionId: null,
    checkoutSessionId: null,
    customerId: idOf(o.customer),
  };
  if (o.object === 'subscription') out.subscriptionId = idOf(o.id);
  else if (o.object === 'checkout.session') {
    out.checkoutSessionId = idOf(o.id);
    out.subscriptionId = idOf(o.subscription);
  } else if (o.object === 'invoice') {
    const parent = o.parent as
      { subscription_details?: { subscription?: unknown } | null } | null | undefined;
    out.subscriptionId = idOf(parent?.subscription_details?.subscription) ?? idOf(o.subscription);
  }
  return out;
}

export class StripeBillingProvider implements BillingProvider {
  readonly name = 'stripe' as const;

  constructor(
    private readonly client: StripeClient,
    private readonly opts: StripeProviderOptions,
  ) {}

  private price(
    region: PriceRegion,
    item: 'standard' | 'extra_user' | 'sms_bundle',
    interval: BillingInterval = 'month',
  ): string {
    const key = priceLookupKey(region, item, interval);
    const id = this.opts.prices.get(key);
    if (!id) throw new BillingProviderError(`No Stripe price for lookup key ${key}`);
    return id;
  }

  async createCustomer(i: {
    shopId: string;
    shopName: string;
    email: string;
    idempotencyKey: string;
  }): Promise<string> {
    const c = await call('customers.create', () =>
      this.client.customers.create(
        { name: i.shopName, email: i.email, metadata: { shopId: i.shopId } },
        { idempotencyKey: i.idempotencyKey },
      ),
    );
    return c.id;
  }

  private common(i: CheckoutInput) {
    // Stripe accepts expires_at from 30 minutes after creation: one extra minute absorbs clock skew.
    const expiresAt = Math.max(
      unix(i.expiresAt),
      Math.floor(Date.now() / 1000) + CHECKOUT_SESSION_TTL_MINUTES * 60 + 60,
    );
    return {
      customer: i.customerId,
      client_reference_id: i.shopId,
      billing_address_collection: 'required' as const,
      tax_id_collection: { enabled: true },
      customer_update: { address: 'auto' as const, name: 'auto' as const },
      automatic_tax: { enabled: this.opts.automaticTax },
      success_url: i.successUrl,
      cancel_url: i.cancelUrl,
      expires_at: expiresAt,
    };
  }

  async createSubscriptionCheckout(
    i: CheckoutInput & { interval: BillingInterval; trialEnd: Date | null },
  ): Promise<{ id: string; url: string }> {
    const s = await call('checkout.sessions.create', () =>
      this.client.checkout.sessions.create(
        {
          ...this.common(i),
          mode: 'subscription',
          line_items: [{ price: this.price(i.region, 'standard', i.interval), quantity: 1 }],
          allow_promotion_codes: true,
          metadata: { shopId: i.shopId, kind: 'subscription', requestKey: i.requestKey },
          subscription_data: {
            metadata: { shopId: i.shopId },
            ...(i.trialEnd ? { trial_end: unix(i.trialEnd) } : {}),
          },
        },
        { idempotencyKey: i.idempotencyKey },
      ),
    );
    if (!s.url) throw new BillingProviderError('Stripe returned a Checkout Session without a URL');
    return { id: s.id, url: s.url };
  }

  async createBundleCheckout(i: CheckoutInput): Promise<{ id: string; url: string }> {
    const metadata = {
      shopId: i.shopId,
      kind: SMS_BUNDLE_METADATA_KIND,
      segments: String(SMS_BUNDLE_SEGMENTS),
      requestKey: i.requestKey,
    };
    const s = await call('checkout.sessions.create', () =>
      this.client.checkout.sessions.create(
        {
          ...this.common(i),
          mode: 'payment',
          line_items: [{ price: this.price(i.region, 'sms_bundle'), quantity: 1 }],
          metadata,
          payment_intent_data: { metadata },
          invoice_creation: { enabled: true },
        },
        { idempotencyKey: i.idempotencyKey },
      ),
    );
    if (!s.url) throw new BillingProviderError('Stripe returned a Checkout Session without a URL');
    return { id: s.id, url: s.url };
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    try {
      await this.client.checkout.sessions.expire(sessionId);
    } catch {
      // Already expired, completed or unknown: nothing to do (the newer session is what counts).
    }
  }

  async retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionInfo | null> {
    try {
      return toCheckoutSessionInfo(
        (await this.client.checkout.sessions.retrieve(sessionId)) as unknown as SessionLike,
      );
    } catch (err) {
      if ((err as { code?: string }).code === 'resource_missing') return null;
      throw new BillingProviderError(
        `Stripe checkout.sessions.retrieve failed`,
        (err as { code?: string }).code ?? null,
      );
    }
  }

  async retrieveSubscription(subscriptionId: string): Promise<AppliedSubscription | null> {
    try {
      const sub = await this.client.subscriptions.retrieve(subscriptionId);
      return toAppliedSubscription(sub as unknown as SubscriptionLike);
    } catch (err) {
      if (err instanceof BillingProviderError) throw err;
      if ((err as { code?: string }).code === 'resource_missing') return null;
      throw new BillingProviderError(
        'Stripe subscriptions.retrieve failed',
        (err as { code?: string }).code ?? null,
      );
    }
  }

  async createPortalSession(i: { customerId: string; returnUrl: string }): Promise<string> {
    const s = await call('billingPortal.sessions.create', () =>
      this.client.billingPortal.sessions.create({
        customer: i.customerId,
        return_url: i.returnUrl,
      }),
    );
    return s.url;
  }

  /**
   * The `items` of a plan or seat change (review fix 4: never reprice a grandfathered subscriber).
   * - interval change (monthly → annual): the plan item, and the extra-user item if any, move to the current price of
   *   the new interval (the plan change is a new price anyway);
   * - seats only: the plan item is left alone; the existing extra-user item changes its quantity only (keeps its
   *   price); a new extra-user item gets the price of the plan item's own interval and region (from the plan price,
   *   not the requested input).
   * `pending`: the update is sent with `pending_if_incomplete`, which accepts no item deletion: 0 seats on an
   * interval change is quantity 0 instead.
   */
  private async items(i: SubscriptionUpdateInput, pending: boolean) {
    const sub = (await call('subscriptions.retrieve', () =>
      this.client.subscriptions.retrieve(i.subscriptionId),
    )) as unknown as SubscriptionLike;
    const plan = sub.items.data.find(isPlanItem) ?? sub.items.data[0];
    if (!plan) throw new BillingProviderError('Stripe subscription has no plan item');
    const extra = sub.items.data.find((it) => it !== plan && isExtraItem(it));
    const planInterval: BillingInterval = plan.price.recurring?.interval === 'year' ? 'year' : 'month';
    const region = regionFromLookupKey(plan.price.lookup_key) ?? i.region;
    const items: { id?: string; price?: string; quantity?: number; deleted?: boolean }[] = [];
    if (i.interval !== planInterval) {
      items.push({ id: plan.id, price: this.price(region, 'standard', i.interval) });
      if (extra)
        items.push(
          i.extraSeats > 0 || pending
            ? { id: extra.id, price: this.price(region, 'extra_user', i.interval), quantity: i.extraSeats }
            : { id: extra.id, deleted: true },
        );
      else if (i.extraSeats > 0)
        items.push({ price: this.price(region, 'extra_user', i.interval), quantity: i.extraSeats });
      return items;
    }
    if (extra)
      items.push(
        i.extraSeats > 0 || pending
          ? { id: extra.id, quantity: i.extraSeats }
          : { id: extra.id, deleted: true },
      );
    else if (i.extraSeats > 0)
      items.push({ price: this.price(region, 'extra_user', planInterval), quantity: i.extraSeats });
    return items;
  }

  async updateSubscription(
    i: SubscriptionUpdateInput & { idempotencyKey: string },
  ): Promise<AppliedSubscription> {
    // Review fix 3: a change charged now (always_invoice) applies only once that invoice is paid. A declined card
    // leaves the subscription as it was (Stripe keeps `pending_update` for 23 h; paying the invoice applies it and the
    // webhook syncs). Pending updates accept items / proration only, so automatic_tax (already set on the
    // subscription by Checkout) is not sent with them.
    const pending = i.prorationBehavior === 'always_invoice';
    const items = await this.items(i, pending);
    const sub = await call('subscriptions.update', () =>
      this.client.subscriptions.update(
        i.subscriptionId,
        {
          items,
          proration_behavior: i.prorationBehavior,
          ...(pending
            ? { payment_behavior: 'pending_if_incomplete' as const }
            : this.opts.automaticTax
              ? { automatic_tax: { enabled: true } }
              : {}),
        },
        { idempotencyKey: i.idempotencyKey },
      ),
    );
    return toAppliedSubscription(sub as unknown as SubscriptionLike);
  }

  async previewUpdate(
    i: SubscriptionUpdateInput,
  ): Promise<{ amountDueNowMinor: number; creditMinor: number }> {
    const items = await this.items(i, false);
    const inv = await call('invoices.createPreview', () =>
      this.client.invoices.createPreview({
        customer: i.customerId,
        subscription: i.subscriptionId,
        subscription_details: {
          items,
          proration_behavior: i.prorationBehavior,
          proration_date: Math.floor(Date.now() / 1000),
        },
      }),
    );
    const lines = (inv.lines?.data ?? []) as { amount: number }[];
    const creditMinor = lines.filter((l) => l.amount < 0).reduce((s, l) => s - l.amount, 0);
    return { amountDueNowMinor: Math.max(0, inv.amount_due ?? 0), creditMinor };
  }

  async resume(i: {
    subscriptionId: string;
    idempotencyKey: string;
  }): Promise<AppliedSubscription> {
    const sub = await call('subscriptions.update', () =>
      this.client.subscriptions.update(
        i.subscriptionId,
        { cancel_at_period_end: false },
        { idempotencyKey: i.idempotencyKey },
      ),
    );
    return toAppliedSubscription(sub as unknown as SubscriptionLike);
  }

  parseWebhook(rawBody: Buffer | string, signature: string | undefined): WebhookEventInfo {
    if (!signature) throw new WebhookSignatureError('Missing Stripe-Signature header');
    if ((typeof rawBody === 'string' ? rawBody.length : rawBody.byteLength) === 0)
      throw new WebhookSignatureError('Empty webhook body');
    let event: { id: string; type: string; data: { object: unknown } };
    try {
      event = this.client.webhooks.constructEvent(
        rawBody,
        signature,
        this.opts.webhookSecret,
        STRIPE_WEBHOOK_TOLERANCE_SECONDS,
      ) as unknown as typeof event;
    } catch {
      throw new WebhookSignatureError();
    }
    return toWebhookEventInfo(event);
  }
}
