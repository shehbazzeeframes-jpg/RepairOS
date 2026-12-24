import {
  type AppliedSubscription,
  type AuditAction,
  AUDIT_ACTION_META,
  type BillingStatus,
  BillingStatus as BillingStatusSchema,
  type CountryCode,
  mapStripeStatus,
  priceRegionFor,
  STRIPE_HANDLED_EVENTS,
  type StripeSubscriptionStatus,
} from '@repairos/contracts';
import {
  billingShopByStripeIds,
  grantSmsCredits,
  loadBillingSnapshot,
  markBillingWebhookEventProcessed,
  Prisma,
  type PrismaClient,
  recordBillingWebhookEvent,
  type ScopedTx,
  type ShopBilling,
  tenantDb,
} from '@repairos/db';
import type { FakeStateStore, FakeStoredBilling } from './fake.provider';
import type { BillingProvider, CheckoutSessionInfo } from './provider';

/**
 * Sprint 6 billing state machine (B5, F22), shared by the API (BillingService, webhooks, daily job) and the support
 * scripts (B11). No Nest dependency, so the CLI scripts use the exact same code.
 *
 * - `applySubscription` is the ONLY place that turns a provider subscription into stored billing state (Stripe
 *   webhooks, the post-checkout sync, plan / seat / resume changes, the fake provider's test actions, the daily
 *   reconciliation). It locks the billing row (level 1a), and writes the audit rows by DIFF, so applying the same
 *   state twice changes nothing and writes nothing.
 * - Provider calls are never made inside a transaction (B5.8): callers retrieve first, then apply.
 */

export interface BillingLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface BillingCoreDeps {
  /** The app-role client (RLS applies); scoped per shop with `tenantDb`. */
  prisma: PrismaClient;
  provider: BillingProvider;
  logger: BillingLogger;
}

export interface ApplyContext {
  /** The user whose request caused the change (null: webhook, daily job, support script). */
  actorUserId: string | null;
  now: Date;
  /**
   * The provider's view of the shop's CURRENT subscription when it differs from the one being applied (two-tab race,
   * F22), so the newer live one can win. `loadCurrentForApply` fills it.
   */
  current?: AppliedSubscription | null;
}

export type ApplyResult =
  | { applied: true; from: BillingStatus; to: BillingStatus; changed: boolean }
  | {
      applied: false;
      reason:
        | 'customer_mismatch'
        | 'shop_mismatch'
        | 'not_current'
        | 'duplicate_kept_current'
        | 'complimentary_kept';
    };

export type WebhookOutcome = 'processed' | 'duplicate' | 'ignored' | 'unknown_shop';

/** The stored row changed between the provider read and the apply: retry (webhooks answer 500, Stripe retries). */
export class BillingStateChangedError extends Error {
  constructor() {
    super('The billing row changed while applying a subscription; try again');
    this.name = 'BillingStateChangedError';
  }
}

/** A subscription status that counts as the shop's live subscription (not ended, not a payment that never started). */
export function isLiveStripeStatus(s: string | null | undefined): boolean {
  return !!s && s !== 'canceled' && s !== 'incomplete_expired' && s !== 'incomplete';
}

/** Audit row inside the caller's transaction (system actions have a null actor). */
export async function writeBillingAudit(
  tx: ScopedTx,
  e: {
    shopId: string;
    actorUserId: string | null;
    action: AuditAction;
    entityId: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  },
): Promise<void> {
  await tx.auditLog.create({
    data: {
      shopId: e.shopId,
      actorUserId: e.actorUserId,
      action: e.action,
      entityType: AUDIT_ACTION_META[e.action].entityType,
      entityId: e.entityId,
      before: (e.before ?? Prisma.DbNull) as Prisma.InputJsonValue,
      after: (e.after ?? Prisma.DbNull) as Prisma.InputJsonValue,
    },
  });
}

/** Locks the shop's billing row (lock level 1a, created first if missing) and returns it with the shop's country. */
export async function lockBillingRow(
  tx: ScopedTx,
  shopId: string,
): Promise<{ row: ShopBilling; country: CountryCode; timezone: string }> {
  const snap = await loadBillingSnapshot(tx, shopId, 'update');
  if (!snap) throw new Error(`Billing: shop ${shopId} not visible`);
  const row = await tx.shopBilling.findFirstOrThrow({ where: { shopId } });
  return { row, country: snap.country as CountryCode, timezone: snap.timezone };
}

/** The fake provider's view of the billing rows (its "Stripe" state lives there), read through RLS per shop. */
export function fakeStateStore(prisma: PrismaClient): FakeStateStore {
  return {
    load: async (shopId) => {
      const row = await tenantDb(prisma, { shopId, userId: null }).client.shopBilling.findFirst({
        where: { shopId },
      });
      return row ? (row satisfies FakeStoredBilling) : null;
    },
    bundleGranted: async (shopId, sessionId) =>
      (await tenantDb(prisma, { shopId, userId: null }).client.smsCreditGrant.count({
        where: { stripeCheckoutSessionId: sessionId },
      })) > 0,
  };
}

export class BillingCore {
  constructor(readonly deps: BillingCoreDeps) {}

  get provider(): BillingProvider {
    return this.deps.provider;
  }

  db(shopId: string, userId: string | null = null) {
    return tenantDb(this.deps.prisma, { shopId, userId });
  }

  /**
   * When `sub` is not the shop's stored subscription and the stored one is live, retrieves the stored one (outside any
   * transaction) so `applySubscription` can keep the newer (F22).
   */
  async loadCurrentForApply(
    shopId: string,
    sub: AppliedSubscription,
    now: Date,
  ): Promise<AppliedSubscription | null> {
    const row = await this.db(shopId).client.shopBilling.findFirst({
      where: { shopId },
      select: { stripeSubscriptionId: true, stripeStatus: true },
    });
    if (
      !row?.stripeSubscriptionId ||
      row.stripeSubscriptionId === sub.stripeSubscriptionId ||
      !isLiveStripeStatus(row.stripeStatus)
    )
      return null;
    return this.provider.retrieveSubscription(row.stripeSubscriptionId, now);
  }

  /** Retrieve-then-apply in its own transaction (sync, plan/seat changes, daily reconciliation, scripts). */
  async applySubscription(
    shopId: string,
    sub: AppliedSubscription,
    ctx: ApplyContext,
  ): Promise<ApplyResult> {
    const current =
      ctx.current !== undefined
        ? ctx.current
        : await this.loadCurrentForApply(shopId, sub, ctx.now);
    return this.db(shopId, ctx.actorUserId).tx((tx) =>
      this.applyInTx(tx, shopId, sub, { ...ctx, current }),
    );
  }

  /**
   * B5.7 inside the caller's transaction (the webhook's, after its event row). Locks `shop_billing` FOR UPDATE.
   * Rules: the stored customer must match (else ALERT, nothing applied); a subscription that isn't the stored one is
   * applied only when it is live and the stored one isn't live or is older (a newer live subscription wins; the other
   * is reported as `ALERT billing-duplicate-subscription` for support to refund); `incomplete` / `incomplete_expired`
   * keep the previous status (an expired first payment clears the subscription, so the trial rule applies again).
   */
  async applyInTx(
    tx: ScopedTx,
    shopId: string,
    sub: AppliedSubscription,
    ctx: ApplyContext,
  ): Promise<ApplyResult> {
    const log = this.deps.logger;
    const { row, country } = await lockBillingRow(tx, shopId);
    if (row.stripeCustomerId && row.stripeCustomerId !== sub.stripeCustomerId) {
      log.error(
        { shopId, subscriptionId: sub.stripeSubscriptionId },
        'ALERT billing-webhook-unknown-shop: customer does not match the shop',
      );
      return { applied: false, reason: 'customer_mismatch' };
    }
    if (sub.shopId && sub.shopId !== shopId) {
      log.error(
        { shopId, subscriptionId: sub.stripeSubscriptionId },
        'ALERT billing-webhook-unknown-shop: metadata.shopId does not match',
      );
      return { applied: false, reason: 'shop_mismatch' };
    }
    const isCurrent = row.stripeSubscriptionId === sub.stripeSubscriptionId;
    // Review fix 2: an active complimentary period (support's billing:comp) is never replaced by a subscription that
    // is not live (an old canceled one re-synced by the daily job or a late webhook). Only a live subscription ends it.
    if (
      row.status === 'COMPLIMENTARY' &&
      (!row.complimentaryUntil || row.complimentaryUntil.getTime() > ctx.now.getTime()) &&
      !isLiveStripeStatus(sub.stripeStatus)
    ) {
      await tx.shopBilling.updateMany({
        where: { shopId },
        data: {
          ...(row.stripeCustomerId ? {} : { stripeCustomerId: sub.stripeCustomerId }),
          // A stale pointer to the dead subscription would only be re-synced again: drop it (the customer stays).
          ...(isCurrent ? { stripeSubscriptionId: null, stripeStatus: null } : {}),
          stripeSyncedAt: ctx.now,
        },
      });
      log.info(
        { shopId, subscriptionId: sub.stripeSubscriptionId, status: sub.stripeStatus },
        'billing: subscription not applied (shop is complimentary)',
      );
      return { applied: false, reason: 'complimentary_kept' };
    }
    if (!isCurrent) {
      if (!isLiveStripeStatus(sub.stripeStatus)) {
        // An old or never-started subscription: remember the customer, keep the state.
        if (!row.stripeCustomerId)
          await tx.shopBilling.updateMany({
            where: { shopId },
            data: { stripeCustomerId: sub.stripeCustomerId },
          });
        log.info(
          { shopId, subscriptionId: sub.stripeSubscriptionId, status: sub.stripeStatus },
          'billing: subscription not applied (not the current one)',
        );
        return { applied: false, reason: 'not_current' };
      }
      if (row.stripeSubscriptionId && isLiveStripeStatus(row.stripeStatus)) {
        const current = ctx.current;
        if (!current || current.stripeSubscriptionId !== row.stripeSubscriptionId)
          throw new BillingStateChangedError();
        if (isLiveStripeStatus(current.stripeStatus) && current.createdUnix >= sub.createdUnix) {
          log.error(
            { shopId, kept: current.stripeSubscriptionId, extra: sub.stripeSubscriptionId },
            'ALERT billing-duplicate-subscription: refund the extra subscription',
          );
          return { applied: false, reason: 'duplicate_kept_current' };
        }
        if (isLiveStripeStatus(current.stripeStatus)) {
          log.error(
            { shopId, kept: sub.stripeSubscriptionId, extra: current.stripeSubscriptionId },
            'ALERT billing-duplicate-subscription: refund the extra subscription',
          );
        }
      }
    }

    const from = BillingStatusSchema.parse(row.status);
    const expired =
      sub.stripeStatus === 'incomplete_expired' ||
      (!isCurrent && sub.stripeStatus === 'incomplete');
    let to: BillingStatus = mapStripeStatus(sub.stripeStatus as StripeSubscriptionStatus, from);
    let data: Prisma.ShopBillingUpdateManyMutationInput;
    if (expired) {
      data = {
        stripeCustomerId: sub.stripeCustomerId,
        stripeSubscriptionId: isCurrent ? null : row.stripeSubscriptionId,
        stripeStatus: isCurrent ? null : row.stripeStatus,
        ...(isCurrent
          ? {
              interval: null,
              currentPeriodEnd: null,
              cancelAtPeriodEnd: false,
              extraSeats: 0,
              hasPaymentMethod: false,
            }
          : {}),
        stripeSyncedAt: ctx.now,
      };
      to = from;
    } else {
      const pastDueSince =
        to === 'PAST_DUE' || to === 'UNPAID'
          ? (row.pastDueSince ?? ctx.now)
          : to === 'CANCELED'
            ? row.pastDueSince
            : null;
      data = {
        status: to,
        stripeCustomerId: sub.stripeCustomerId,
        stripeSubscriptionId: sub.stripeSubscriptionId,
        stripeStatus: sub.stripeStatus,
        interval: sub.interval,
        currentPeriodEnd: sub.currentPeriodEnd ? new Date(sub.currentPeriodEnd) : null,
        cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
        ...(sub.trialEnd ? { trialEndsAt: new Date(sub.trialEnd) } : {}),
        extraSeats: sub.extraSeats,
        hasPaymentMethod: sub.hasPaymentMethod,
        pastDueSince,
        priceRegion: row.priceRegion ?? sub.priceRegion ?? priceRegionFor(country),
        ...(isCurrent ? {} : { pendingCheckoutSessionId: null, pendingCheckoutCreatedAt: null }),
        // A subscription replaces a complimentary period (support can set it again).
        ...(to !== 'COMPLIMENTARY' && from === 'COMPLIMENTARY' ? { complimentaryUntil: null } : {}),
        stripeSyncedAt: ctx.now,
      };
    }

    const changed =
      from !== to ||
      !isCurrent ||
      row.stripeStatus !== (data.stripeStatus ?? null) ||
      row.interval !== (data.interval === undefined ? row.interval : data.interval) ||
      row.extraSeats !== (data.extraSeats ?? row.extraSeats) ||
      row.cancelAtPeriodEnd !== (data.cancelAtPeriodEnd ?? row.cancelAtPeriodEnd) ||
      (row.currentPeriodEnd?.getTime() ?? null) !==
        (data.currentPeriodEnd === undefined
          ? (row.currentPeriodEnd?.getTime() ?? null)
          : ((data.currentPeriodEnd as Date | null)?.getTime() ?? null)) ||
      row.hasPaymentMethod !== (data.hasPaymentMethod ?? row.hasPaymentMethod) ||
      (row.pastDueSince?.getTime() ?? null) !==
        (data.pastDueSince === undefined
          ? (row.pastDueSince?.getTime() ?? null)
          : ((data.pastDueSince as Date | null)?.getTime() ?? null));
    await tx.shopBilling.updateMany({
      where: { shopId },
      data: changed ? { ...data, version: { increment: 1 } } : { stripeSyncedAt: ctx.now },
    });
    if (!changed) return { applied: true, from, to, changed: false };

    const audit = (
      action: AuditAction,
      before: Record<string, unknown> | null,
      after: Record<string, unknown> | null,
      actor = ctx.actorUserId,
    ) =>
      writeBillingAudit(tx, {
        shopId,
        actorUserId: actor,
        action,
        entityId: row.id,
        before,
        after,
      });
    if (!expired) {
      if (!isCurrent)
        await audit('billing.subscribed', null, {
          interval: sub.interval,
          priceRegion: data.priceRegion as string,
          subscriptionStatus: sub.stripeStatus,
        });
      else {
        if (row.interval && row.interval !== sub.interval)
          await audit(
            'billing.plan_changed',
            { interval: row.interval },
            { interval: sub.interval },
          );
        if (row.extraSeats !== sub.extraSeats)
          await audit(
            'billing.seats_changed',
            { extraSeats: row.extraSeats },
            { extraSeats: sub.extraSeats },
          );
        if (!row.cancelAtPeriodEnd && sub.cancelAtPeriodEnd) {
          await audit(
            'billing.cancel_scheduled',
            { cancelAtPeriodEnd: false },
            { cancelAtPeriodEnd: true, cancelAt: sub.currentPeriodEnd },
          );
        }
        if (
          row.cancelAtPeriodEnd &&
          !sub.cancelAtPeriodEnd &&
          isLiveStripeStatus(sub.stripeStatus)
        ) {
          await audit('billing.resumed', { cancelAtPeriodEnd: true }, { cancelAtPeriodEnd: false });
        }
      }
    }
    // Status changes are the system's doing (Stripe or the clock), whoever triggered the apply (B5.7).
    if (from !== to)
      await audit(
        'billing.status_changed',
        { status: from },
        { status: to, subscriptionStatus: sub.stripeStatus },
        null,
      );
    log.info(
      { shopId, from, to, subscriptionStatus: sub.stripeStatus },
      'billing: subscription applied',
    );
    return { applied: true, from, to, changed: true };
  }

  /** Retrieve the shop's stored subscription from the provider and apply it (sync, daily reconciliation, scripts). */
  async syncShop(
    shopId: string,
    ctx: { actorUserId: string | null; now: Date },
  ): Promise<ApplyResult | null> {
    const row = await this.db(shopId).client.shopBilling.findFirst({
      where: { shopId },
      select: { stripeSubscriptionId: true },
    });
    if (!row?.stripeSubscriptionId) return null;
    const sub = await this.provider.retrieveSubscription(row.stripeSubscriptionId, ctx.now);
    if (!sub) {
      this.deps.logger.warn(
        { shopId, subscriptionId: row.stripeSubscriptionId },
        'billing: stored subscription unknown to the provider',
      );
      return null;
    }
    return this.applySubscription(shopId, sub, { ...ctx, current: null });
  }

  /**
   * B7.2: credits one paid SMS bundle (unique per Checkout Session, so a repeated event or sync can't credit twice) and
   * audits it. Inside the caller's transaction (lock order: grant insert → `shop_sms_credits`).
   */
  async grantBundleInTx(
    tx: ScopedTx,
    shopId: string,
    session: CheckoutSessionInfo,
    actorUserId: string | null,
  ): Promise<{ granted: boolean; balance: number }> {
    const segments = session.segments ?? 0;
    if (session.kind !== 'sms_bundle' || session.paymentStatus !== 'paid' || segments <= 0)
      return { granted: false, balance: 0 };
    // Review fix 10: amount and currency are stored together or not at all (the CHECK pairs them). Stripe reporting a
    // currency we don't map (or no amount) must still credit the paid bundle, not fail the webhook forever: store
    // neither and alert so support can look at the payment.
    const paired = session.amountTotal !== null && session.currency !== null;
    if (!paired)
      this.deps.logger.error(
        { shopId, sessionId: session.id, amountTotal: session.amountTotal, currency: session.currency },
        'ALERT billing-bundle-amount-unmapped: SMS bundle credited without amount/currency',
      );
    const r = await grantSmsCredits(tx, {
      shopId,
      segments,
      source: 'BUNDLE',
      stripeCheckoutSessionId: session.id,
      amountMinor: paired ? session.amountTotal : null,
      currency: paired ? session.currency : null,
      createdByUserId: actorUserId,
    });
    if (r.granted) {
      const billing = await tx.shopBilling.findFirst({ where: { shopId }, select: { id: true } });
      await writeBillingAudit(tx, {
        shopId,
        actorUserId,
        action: 'billing.sms_bundle_purchased',
        entityId: billing?.id ?? shopId,
        before: null,
        after: {
          segments,
          amountMinor: session.amountTotal,
          currency: session.currency,
          balance: r.balance,
        },
      });
      this.deps.logger.info({ shopId, segments }, 'billing: SMS bundle credited');
    }
    return r;
  }

  /**
   * POST /api/billing/webhooks/stripe after the signature check (B5): retrieve the current state (session, then
   * subscription) outside any transaction; find the shop by the stored Stripe ids and cross-check `metadata.shopId`;
   * then ONE transaction: record the event id first (duplicate → nothing), apply, mark processed. A failure rolls the
   * event row back, so the endpoint answers 500 and Stripe retries.
   */
  async processWebhook(
    event: {
      id: string;
      type: string;
      subscriptionId: string | null;
      checkoutSessionId: string | null;
      customerId: string | null;
    },
    now: Date,
  ): Promise<WebhookOutcome> {
    const log = this.deps.logger;
    const base = this.deps.prisma;
    if (!(STRIPE_HANDLED_EVENTS as readonly string[]).includes(event.type)) {
      await recordBillingWebhookEvent(base, event.id, event.type, null);
      return 'ignored';
    }
    const session = event.checkoutSessionId
      ? await this.provider.retrieveCheckoutSession(event.checkoutSessionId)
      : null;
    const subscriptionId =
      session?.mode === 'payment' ? null : (session?.subscriptionId ?? event.subscriptionId);
    const sub = subscriptionId
      ? await this.provider.retrieveSubscription(subscriptionId, now)
      : null;
    const customerId = sub?.stripeCustomerId ?? session?.customerId ?? event.customerId;
    const storedShop = await billingShopByStripeIds(base, { customerId, subscriptionId });
    const metaShop = sub?.shopId ?? session?.shopId ?? null;
    if (!storedShop || (metaShop && metaShop !== storedShop)) {
      log.error(
        { eventId: event.id, type: event.type, storedShop, metaShop },
        'ALERT billing-webhook-unknown-shop',
      );
      await recordBillingWebhookEvent(base, event.id, event.type, null);
      return 'unknown_shop';
    }
    const current = sub ? await this.loadCurrentForApply(storedShop, sub, now) : null;
    return this.db(storedShop).tx(async (tx) => {
      if (!(await recordBillingWebhookEvent(tx, event.id, event.type, storedShop)))
        return 'duplicate' as const;
      if (sub) await this.applyInTx(tx, storedShop, sub, { actorUserId: null, now, current });
      if (
        session?.kind === 'sms_bundle' &&
        (event.type === 'checkout.session.completed' ||
          event.type === 'checkout.session.async_payment_succeeded')
      ) {
        await this.grantBundleInTx(tx, storedShop, session, null);
      }
      if (event.type === 'checkout.session.async_payment_failed')
        log.warn(
          { shopId: storedShop, sessionId: session?.id ?? null },
          'billing: checkout async payment failed',
        );
      await markBillingWebhookEventProcessed(tx, event.id, storedShop);
      return 'processed' as const;
    });
  }
}
