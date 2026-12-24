import type {
  AppliedSubscription,
  BillingInterval,
  BillingProviderName,
  CurrencyCode,
  PriceRegion,
} from '@repairos/contracts';

/**
 * Sprint 6 billing provider port (F23, B9). Business logic (BillingCore / BillingService) only talks to this
 * interface; the Stripe SDK is confined to `stripe.provider.ts`. Three implementations, chosen by BILLING_PROVIDER:
 * - `stripe`: the real Stripe API (Checkout, Customer Portal, subscriptions, webhooks);
 * - `fake`: no network; signed in-app checkout sessions and a "Stripe" whose stored state is the billing row itself,
 *   so every state change still goes through the same `applySubscription` (staging and dev default, R2);
 * - `none`: billing off (every shop complimentary); every call answers 503 BILLING_NOT_CONFIGURED.
 *
 * Rules every implementation keeps: no method is called inside a database transaction (B5.8), and provider failures
 * throw `BillingProviderError` (the API answers 502 BILLING_PROVIDER_ERROR, nothing changed in RepairOS).
 */

export const BILLING_PROVIDER = Symbol('BILLING_PROVIDER');

/** A provider call failed (network, timeout, Stripe error). `code` is the provider's error code when it gave one. */
export class BillingProviderError extends Error {
  constructor(
    message: string,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = 'BillingProviderError';
  }
}

/** The provider can't serve this request (`none`, or a fake-only route on another provider). */
export class BillingNotConfiguredError extends Error {
  constructor(message = 'Billing is not configured on this server') {
    super(message);
    this.name = 'BillingNotConfiguredError';
  }
}

/** Webhook signature missing, malformed, wrong secret or older than the tolerance (B5.2). Never carries the body. */
export class WebhookSignatureError extends Error {
  constructor(message = 'Invalid webhook signature') {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

export interface CheckoutSessionInfo {
  id: string;
  mode: 'subscription' | 'payment';
  status: 'open' | 'complete' | 'expired';
  paymentStatus: 'paid' | 'unpaid' | 'no_payment_required';
  /** `client_reference_id` (subscription) or `metadata.shopId`. */
  shopId: string | null;
  customerId: string | null;
  subscriptionId: string | null;
  /** `metadata.kind`: `sms_bundle` for SMS bundle payments (B7). */
  kind: 'subscription' | 'sms_bundle' | null;
  segments: number | null;
  amountTotal: number | null;
  currency: CurrencyCode | null;
  /** Hash of the request's Idempotency-Key (`metadata.requestKey`): a repeated request reuses its open session. */
  requestKey: string | null;
  /** The hosted page while the session is open. */
  url: string | null;
}

/** What a verified webhook event points at (B5.4: the handler retrieves the current state, never trusts the body). */
export interface WebhookEventInfo {
  id: string;
  type: string;
  subscriptionId: string | null;
  checkoutSessionId: string | null;
  customerId: string | null;
}

export interface CheckoutInput {
  shopId: string;
  customerId: string;
  region: PriceRegion;
  /** Idempotency key for the provider (derived from the request's Idempotency-Key). */
  idempotencyKey: string;
  /** Short hash of the request's Idempotency-Key, stored on the session (`metadata.requestKey`). */
  requestKey: string;
  successUrl: string;
  cancelUrl: string;
  expiresAt: Date;
}

export interface SubscriptionUpdateInput {
  subscriptionId: string;
  customerId: string;
  region: PriceRegion;
  interval: BillingInterval;
  extraSeats: number;
  prorationBehavior: 'always_invoice' | 'create_prorations';
}

export interface BillingProvider {
  readonly name: BillingProviderName;

  /** Creates the shop's customer (name = shop name, email = subscribing owner, metadata.shopId). Idempotent per shop. */
  createCustomer(i: {
    shopId: string;
    shopName: string;
    email: string;
    idempotencyKey: string;
  }): Promise<string>;
  /** Subscription-mode Checkout with the plan price only; `trialEnd` keeps the remaining trial (F21). */
  createSubscriptionCheckout(
    i: CheckoutInput & { interval: BillingInterval; trialEnd: Date | null; shopName: string },
  ): Promise<{ id: string; url: string }>;
  /** Payment-mode Checkout for one 1,000-segment SMS bundle (B7). */
  createBundleCheckout(
    i: CheckoutInput & { shopName: string },
  ): Promise<{ id: string; url: string }>;
  /** Expires an open session (two tabs can't start two subscriptions, F22). Already expired/complete: no error. */
  expireCheckoutSession(sessionId: string): Promise<void>;
  /** null when the provider doesn't know the session. */
  retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionInfo | null>;
  /** The CURRENT state of a subscription (retrieve-then-apply, B5.4); null when unknown. */
  retrieveSubscription(subscriptionId: string, now?: Date): Promise<AppliedSubscription | null>;
  createPortalSession(i: { customerId: string; returnUrl: string }): Promise<string>;
  /** Plan interval and/or extra-user quantity (B4); returns the updated subscription. */
  updateSubscription(
    i: SubscriptionUpdateInput & { idempotencyKey: string },
  ): Promise<AppliedSubscription>;
  /** What `updateSubscription` would charge now (G11, G12). */
  previewUpdate(
    i: SubscriptionUpdateInput,
  ): Promise<{ amountDueNowMinor: number; creditMinor: number }>;
  /** Clears `cancel_at_period_end` (B3.4 Resume). */
  resume(i: { subscriptionId: string; idempotencyKey: string }): Promise<AppliedSubscription>;
  /** Verifies the signature over the RAW body and returns what the event points at. Throws WebhookSignatureError. */
  parseWebhook(rawBody: Buffer | string, signature: string | undefined): WebhookEventInfo;
}

/** Billing off (`BILLING_PROVIDER=none`): every shop is complimentary; nothing can be bought. */
export class NoneBillingProvider implements BillingProvider {
  readonly name = 'none' as const;
  private fail(): never {
    throw new BillingNotConfiguredError(
      'Billing is switched off on this server (BILLING_PROVIDER=none)',
    );
  }
  createCustomer(): Promise<string> {
    return this.fail();
  }
  createSubscriptionCheckout(): Promise<{ id: string; url: string }> {
    return this.fail();
  }
  createBundleCheckout(): Promise<{ id: string; url: string }> {
    return this.fail();
  }
  expireCheckoutSession(): Promise<void> {
    return this.fail();
  }
  retrieveCheckoutSession(): Promise<CheckoutSessionInfo | null> {
    return this.fail();
  }
  retrieveSubscription(): Promise<AppliedSubscription | null> {
    return this.fail();
  }
  createPortalSession(): Promise<string> {
    return this.fail();
  }
  updateSubscription(): Promise<AppliedSubscription> {
    return this.fail();
  }
  previewUpdate(): Promise<{ amountDueNowMinor: number; creditMinor: number }> {
    return this.fail();
  }
  resume(): Promise<AppliedSubscription> {
    return this.fail();
  }
  parseWebhook(): WebhookEventInfo {
    return this.fail();
  }
}

/** Region from a price lookup key suffix (`standard_month_usd` → US). */
export function regionFromLookupKey(key: string | null | undefined): PriceRegion | null {
  if (!key) return null;
  if (key.endsWith('_usd')) return 'US';
  if (key.endsWith('_gbp')) return 'GB';
  if (key.endsWith('_pk')) return 'PK';
  return null;
}
