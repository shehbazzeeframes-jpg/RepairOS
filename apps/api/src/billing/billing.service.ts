import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AppliedSubscription,
  BILLING_RETURN_PATHS,
  type BillingAccess,
  type BillingChangePreview,
  type BillingDetails,
  type BillingInterval,
  billingPricesFor,
  type BillingProviderName,
  type BillingStatusResponse,
  bannerFor,
  CHECKOUT_SESSION_TTL_MINUTES,
  checkoutTrialEnd,
  type CountryCode,
  extraSeatsChange,
  type FakeBillingAction,
  type FakeBillingActionInput,
  type FakeBillingActionResult,
  FakeBillingAction as FakeBillingActionSchema,
  type FakeCheckoutSession,
  hasLiveSubscription,
  INCLUDED_SEATS,
  localDateInZone,
  MAX_EXTRA_SEATS,
  PLAN_DISPLAY_PRICES,
  type PriceRegion,
  priceRegionFor,
  SMS_BUNDLE_SEGMENTS,
  seatsInUseMessage,
  type StripeSubscriptionStatus,
  subscriptionAmountMinor,
  TRIAL_DAYS,
  usageMonth,
} from '@repairos/contracts';
import {
  grantSmsCredits,
  loadBillingSnapshot,
  type BillingSnapshotRow,
  type ScopedTx,
  type ShopBilling,
} from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { apiError, ApiException, notFound } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { seatsUsed } from '../staff/staff.mappers';
import { BillingAccessService } from './billing-access.service';
import {
  type BillingCore,
  BillingStateChangedError,
  isLiveStripeStatus,
  lockBillingRow,
  writeBillingAudit,
} from './billing-core';
import {
  addInterval,
  evolveFakeSubscription,
  FakeBillingProvider,
  fakeSubscriptionFromStored,
  fakeSubscriptionId,
  parseFakeSubscriptionId,
} from './fake.provider';
import {
  type BillingProvider,
  BillingNotConfiguredError,
  BillingProviderError,
  WebhookSignatureError,
} from './provider';

export const BILLING_CORE = Symbol('BILLING_CORE');

const DAY_MS = 86_400_000;

/** `metadata.requestKey`: a short hash of the request's Idempotency-Key (the key itself is not sent to Stripe as data). */
export function requestKeyOf(shopId: string, key: string): string {
  return createHash('sha256').update(`${shopId}:${key}`).digest('base64url').slice(0, 16);
}

/** Provider errors → API errors (B9: 503 BILLING_NOT_CONFIGURED, 502 BILLING_PROVIDER_ERROR; nothing changed). */
export async function providerCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof BillingNotConfiguredError) throw apiError('BILLING_NOT_CONFIGURED');
    if (err instanceof BillingProviderError) throw apiError('BILLING_PROVIDER_ERROR');
    throw err;
  }
}

type Row = ShopBilling;

/**
 * Sprint 6 billing endpoints (B2–B7, B9). Every provider call happens OUTSIDE a transaction (B5.8): lock and read →
 * commit → call the provider (idempotency key from the request) → apply the result through `BillingCore`.
 */
@Injectable()
export class BillingService {
  private readonly logger = new Logger('Billing');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(BillingAccessService) private readonly access: BillingAccessService,
    @Inject(BILLING_CORE) readonly core: BillingCore,
  ) {}

  get provider(): BillingProvider {
    return this.core.provider;
  }

  private get providerName(): BillingProviderName {
    return this.config.billing.provider;
  }

  private db(actor: Pick<Actor, 'shopId' | 'userId'>) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private url(path: string): string {
    return `${this.config.appUrl}${path}`;
  }

  // ---------- reads ----------

  private async state(tx: ScopedTx, shopId: string, now: Date) {
    const snap = await loadBillingSnapshot(tx, shopId);
    if (!snap) throw notFound();
    const settings = await tx.shopMessagingSettings.findFirst({
      select: { smsMonthlyAllowance: true },
    });
    const access = this.access.fromSnapshot(snap, now, settings?.smsMonthlyAllowance ?? null);
    const row = await tx.shopBilling.findFirstOrThrow({ where: { shopId } });
    const used = await seatsUsed(tx, now);
    const month = usageMonth(now, snap.timezone);
    const usage = await tx.smsUsageMonth.findFirst({
      where: { month },
      select: { segments: true },
    });
    const credits = await tx.shopSmsCredits.findFirst({ select: { balance: true } });
    const shop = await tx.shop.findFirstOrThrow({
      select: { name: true, country: true, timezone: true },
    });
    return {
      snap,
      access,
      row,
      used,
      smsUsed: usage?.segments ?? 0,
      credits: credits?.balance ?? 0,
      shop,
    };
  }

  private statusFrom(
    s: Awaited<ReturnType<BillingService['state']>>,
    canManage: boolean,
  ): BillingStatusResponse {
    const extra = s.access.seatLimit - INCLUDED_SEATS;
    return {
      mode: s.access.mode,
      reason: s.access.reason,
      effectiveStatus: s.access.effectiveStatus,
      banner: bannerFor(s.access, canManage),
      trialDaysLeft: s.access.trialDaysLeft,
      trialEndsAt: s.access.trialEndsAt?.toISOString() ?? null,
      canManage,
      seats: {
        used: s.used,
        included: INCLUDED_SEATS,
        extra: Math.max(0, extra),
        limit: s.access.seatLimit,
      },
      sms: { used: s.smsUsed, allowance: s.access.smsAllowance, credits: s.credits },
    };
  }

  /** GET /api/billing/status (any member; counts only). */
  async status(actor: Actor, canManage: boolean, now = new Date()): Promise<BillingStatusResponse> {
    return this.db(actor).tx(async (tx) =>
      this.statusFrom(await this.state(tx, actor.shopId, now), canManage),
    );
  }

  /** GET /api/billing (`billing.manage`). */
  async details(actor: Actor, now = new Date()): Promise<BillingDetails> {
    return this.db(actor).tx(async (tx) => {
      const details = this.detailsFrom(await this.state(tx, actor.shopId, now), now);
      // Sprint 7 (PB1, ask 4): the shop's pilot code, as its last 4 characters (only a hash of the code is stored).
      const pilot = await tx.$queryRaw<{ hint: string }[]>`
        SELECT pc."hint" FROM "shops" s JOIN "pilot_codes" pc ON pc."id" = s."pilotCodeId" WHERE s."id" = ${actor.shopId}`;
      return pilot[0] ? { ...details, pilotCode: `…${pilot[0].hint}` } : details;
    });
  }

  private regionOf(row: Row, country: string): PriceRegion {
    return (row.priceRegion as PriceRegion | null) ?? priceRegionFor(country as CountryCode);
  }

  private detailsFrom(s: Awaited<ReturnType<BillingService['state']>>, now: Date): BillingDetails {
    const { row, access, snap } = s;
    const tz = snap.timezone;
    const region = this.regionOf(row, s.shop.country);
    const prices = billingPricesFor(region);
    const live = hasLiveSubscription({
      hasSubscription: !!row.stripeSubscriptionId,
      stripeStatus: row.stripeStatus as StripeSubscriptionStatus | null,
    });
    const interval = (row.interval as BillingInterval | null) ?? null;
    const provider = this.providerName;
    const enabled = provider !== 'none';
    const nextPayment =
      live &&
      !row.cancelAtPeriodEnd &&
      row.currentPeriodEnd &&
      interval &&
      (row.stripeStatus === 'active' ||
        row.stripeStatus === 'trialing' ||
        row.stripeStatus === 'past_due')
        ? {
            date: localDateInZone(row.currentPeriodEnd, tz),
            amountMinor: subscriptionAmountMinor(region, interval, row.extraSeats),
            currency: prices.currency,
          }
        : null;
    let readOnlySince: Date | null = null;
    if (access.mode === 'READ_ONLY') {
      if (access.reason === 'TRIAL_ENDED') readOnlySince = row.trialEndsAt;
      else if (access.reason === 'PAYMENT_FAILED')
        readOnlySince = access.graceEndsAt ?? row.pastDueSince;
      else if (access.reason === 'CANCELED') readOnlySince = row.currentPeriodEnd;
      else if (access.reason === 'COMPLIMENTARY_ENDED') readOnlySince = row.complimentaryUntil;
    }
    const trialing = row.status === 'TRIALING' && !row.stripeSubscriptionId;
    const daysLeft = trialing ? Math.max(0, access.trialDaysLeft ?? 0) : 0;
    const status = row.status as BillingDetails['status'];
    const canChange = live && (row.stripeStatus === 'active' || row.stripeStatus === 'trialing');
    const bundleAvailable = !!PLAN_DISPLAY_PRICES[region].smsBundle;
    // G10 / screens §9.2: a complimentary shop is offered Subscribe only in the 14 days before `complimentaryUntil`
    // (COMPLIMENTARY_ENDING) or once it has ended; with no end date there is nothing to pay (BUG-S6-04).
    const blocksSubscribe = complimentaryBlocksSubscribe(row, access);
    // TRIALING with a subscription ends at the trial end when cancelled (BUG-S6-02).
    const cancelEnd =
      row.currentPeriodEnd ?? (row.status === 'TRIALING' ? row.trialEndsAt : null);
    const actions = {
      subscribe: enabled && !live && !blocksSubscribe,
      managePortal: enabled && !!row.stripeCustomerId,
      switchToAnnual: enabled && canChange && interval === 'month',
      changeSeats: enabled && canChange,
      resume: enabled && live && row.cancelAtPeriodEnd,
      buySmsBundle: enabled && live && access.mode === 'FULL' && bundleAvailable,
    };
    return {
      ...this.statusFrom(s, true),
      provider,
      plan: 'STANDARD',
      status,
      interval,
      priceRegion: region,
      prices,
      hasStripeCustomer: !!row.stripeCustomerId,
      hasSubscription: live,
      hasPaymentMethod: row.hasPaymentMethod,
      currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
      nextPayment,
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      cancelAt: row.cancelAtPeriodEnd && live && cancelEnd ? localDateInZone(cancelEnd, tz) : null,
      pastDueSince: row.pastDueSince?.toISOString() ?? null,
      graceEndsAt: access.graceEndsAt?.toISOString() ?? null,
      readOnlySince: readOnlySince?.toISOString() ?? null,
      trial: trialing
        ? {
            endsAt: row.trialEndsAt.toISOString(),
            daysLeft,
            daysUsed: Math.max(0, Math.min(TRIAL_DAYS, TRIAL_DAYS - daysLeft)),
          }
        : null,
      complimentaryUntil: row.complimentaryUntil?.toISOString() ?? null,
      maxExtraSeats: MAX_EXTRA_SEATS,
      smsBundle: {
        available: bundleAvailable,
        segments: SMS_BUNDLE_SEGMENTS,
        amountMinor: PLAN_DISPLAY_PRICES[region].smsBundle?.amountMinor ?? null,
      },
      version: row.version,
      actions,
      test: provider === 'fake' ? this.testActions(row, access, live, actions, now) : null,
    };
  }

  private get testClock(): boolean {
    return (
      this.config.staging || this.config.nodeEnv === 'development' || this.config.nodeEnv === 'test'
    );
  }

  private testActions(
    row: Row,
    access: BillingAccess,
    live: boolean,
    actions: BillingDetails['actions'],
    now: Date,
  ): Record<FakeBillingAction, boolean> {
    const st = row.stripeStatus;
    const running = live && (st === 'active' || st === 'trialing');
    return {
      checkout_pay: actions.subscribe,
      checkout_fail: actions.subscribe,
      sms_bundle_pay: actions.buySmsBundle,
      cancel_at_period_end: running && !row.cancelAtPeriodEnd,
      resume: live && row.cancelAtPeriodEnd,
      make_next_payment_fail: running,
      pay_failed_payment: live && (st === 'past_due' || st === 'unpaid'),
      end_period_now: running,
      end_trial_now:
        this.testClock &&
        row.status === 'TRIALING' &&
        (live || now.getTime() <= row.trialEndsAt.getTime()),
      skip_past_due_14_days: this.testClock && row.status === 'PAST_DUE' && access.mode === 'FULL',
      end_complimentary:
        this.testClock &&
        row.status === 'COMPLIMENTARY' &&
        (!row.complimentaryUntil || row.complimentaryUntil.getTime() > now.getTime()),
      grant_credits: this.testClock,
    };
  }

  // ---------- subscribe (B2) ----------

  /** Creates the shop's customer once (Stripe idempotency key `customer-{shopId}`) and stores it. */
  private async ensureCustomer(actor: Actor, row: Row, shopName: string): Promise<string> {
    if (row.stripeCustomerId) return row.stripeCustomerId;
    const id = await providerCall(() =>
      this.provider.createCustomer({
        shopId: actor.shopId,
        shopName,
        email: actor.email,
        idempotencyKey: `customer-${actor.shopId}`,
      }),
    );
    await this.db(actor).tx(async (tx) => {
      const { row: locked } = await lockBillingRow(tx, actor.shopId);
      if (!locked.stripeCustomerId)
        await tx.shopBilling.updateMany({
          where: { shopId: actor.shopId },
          data: { stripeCustomerId: id },
        });
    });
    return id;
  }

  /** POST /api/billing/checkout (B2.2). */
  async checkout(
    actor: Actor,
    interval: BillingInterval,
    key: string,
    now = new Date(),
  ): Promise<{ url: string }> {
    const pre = await this.db(actor).tx(async (tx) => {
      const { row, country } = await lockBillingRow(tx, actor.shopId);
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true } });
      // BUG-S6-04 (server side): a complimentary shop with no end date or more than 14 days left has nothing to pay.
      const notNeeded = row.status === 'COMPLIMENTARY' && complimentaryBlocksSubscribe(row, (await this.state(tx, actor.shopId, now)).access);
      return { row, country, shopName: shop.name, notNeeded };
    });
    const { row, country, shopName } = pre;
    if (pre.notNeeded) throw apiError('SUBSCRIPTION_NOT_NEEDED');
    if (
      hasLiveSubscription({
        hasSubscription: !!row.stripeSubscriptionId,
        stripeStatus: row.stripeStatus as StripeSubscriptionStatus | null,
      })
    ) {
      throw apiError('SUBSCRIPTION_EXISTS');
    }
    if (this.providerName === 'none') throw apiError('BILLING_NOT_CONFIGURED');
    const customerId = await this.ensureCustomer(actor, row, shopName);
    const requestKey = requestKeyOf(actor.shopId, key);
    if (row.pendingCheckoutSessionId) {
      // The same request again (a retry with the same Idempotency-Key) gets its open session back; any other open
      // session of this shop is expired first, so two tabs can't start two subscriptions (F22).
      const pending = await providerCall(() =>
        this.provider.retrieveCheckoutSession(row.pendingCheckoutSessionId!),
      );
      if (pending && pending.status === 'open' && pending.requestKey === requestKey && pending.url)
        return { url: pending.url };
      if (pending?.status === 'open')
        await providerCall(() =>
          this.provider.expireCheckoutSession(row.pendingCheckoutSessionId!),
        );
    }
    const region = (row.priceRegion as PriceRegion | null) ?? priceRegionFor(country);
    // F21: keep the remaining trial (> 48 h left). Decision: a complimentary period with more than 48 h left is kept the
    // same way (the first charge is when it would have ended), so a pilot that subscribes early doesn't pay twice.
    let trialEnd = checkoutTrialEnd(
      { status: row.status as BillingDetails['status'], trialEndsAt: row.trialEndsAt },
      now,
    );
    if (row.status === 'COMPLIMENTARY' && row.complimentaryUntil) {
      trialEnd = checkoutTrialEnd({ status: 'TRIALING', trialEndsAt: row.complimentaryUntil }, now);
    }
    // The trial is used once per shop (B2.7): a shop that had a subscription before starts paying at once.
    if (row.stripeSubscriptionId && row.status !== 'COMPLIMENTARY') trialEnd = null;
    const session = await providerCall(() =>
      this.provider.createSubscriptionCheckout({
        shopId: actor.shopId,
        customerId,
        region,
        interval,
        trialEnd,
        shopName,
        idempotencyKey: `checkout-${actor.shopId}-${key}`,
        requestKey,
        successUrl: this.url(BILLING_RETURN_PATHS.checkoutSuccess),
        cancelUrl: this.url(BILLING_RETURN_PATHS.checkoutCancel),
        expiresAt: new Date(now.getTime() + CHECKOUT_SESSION_TTL_MINUTES * 60_000),
      }),
    );
    await this.db(actor).tx(async (tx) => {
      const { row: locked } = await lockBillingRow(tx, actor.shopId);
      if (locked.pendingCheckoutSessionId === session.id) return; // idempotent replay of the same request
      await tx.shopBilling.updateMany({
        where: { shopId: actor.shopId },
        data: { pendingCheckoutSessionId: session.id, pendingCheckoutCreatedAt: now },
      });
      await writeBillingAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'billing.checkout_started',
        entityId: locked.id,
        before: null,
        after: { interval, priceRegion: region, keepsTrialUntil: trialEnd?.toISOString() ?? null },
      });
    });
    return { url: session.url };
  }

  /** POST /api/billing/sync (B2.3): retrieve the session (and its subscription) and apply at once. */
  async sync(actor: Actor, sessionId: string, now = new Date()): Promise<BillingStatusResponse> {
    const session = await providerCall(() => this.provider.retrieveCheckoutSession(sessionId));
    if (!session || session.shopId !== actor.shopId) throw notFound('Checkout session not found');
    if (session.kind === 'sms_bundle') {
      if (session.paymentStatus === 'paid')
        await this.db(actor).tx((tx) =>
          this.core.grantBundleInTx(tx, actor.shopId, session, actor.userId),
        );
    } else if (session.subscriptionId) {
      const sub = await providerCall(() =>
        this.provider.retrieveSubscription(session.subscriptionId!, now),
      );
      if (sub) await this.apply(actor, sub, now);
    }
    return this.status(actor, true, now);
  }

  /** Apply with one retry when the stored subscription changed under us (two tabs). */
  private async apply(
    actor: Pick<Actor, 'shopId' | 'userId'>,
    sub: AppliedSubscription,
    now: Date,
  ) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.core.applySubscription(actor.shopId, sub, {
          actorUserId: actor.userId,
          now,
        });
      } catch (err) {
        if (err instanceof BillingStateChangedError && attempt < 2) continue;
        throw err;
      }
    }
  }

  // ---------- portal, plan, seats, resume (B3, B4) ----------

  async portal(actor: Actor): Promise<{ url: string }> {
    const row = await this.db(actor).client.shopBilling.findFirst({
      where: { shopId: actor.shopId },
    });
    if (!row?.stripeCustomerId)
      throw apiError('SUBSCRIPTION_REQUIRED', undefined, 'Subscribe first to manage billing.');
    const url = await providerCall(() =>
      this.provider.createPortalSession({
        customerId: row.stripeCustomerId!,
        returnUrl: this.url(BILLING_RETURN_PATHS.portalReturn),
      }),
    );
    return { url };
  }

  /** The row for a subscription change (live, ACTIVE or TRIALING with a subscription). */
  private async changeable(actor: Actor): Promise<{ row: Row; region: PriceRegion; tz: string }> {
    return this.db(actor).tx((tx) => this.changeableInTx(tx, actor));
  }

  /** Locks `shop_billing` FOR UPDATE (invites take it FOR SHARE, so seat counts can't move while it is held). */
  private async changeableInTx(
    tx: ScopedTx,
    actor: Actor,
  ): Promise<{ row: Row; region: PriceRegion; tz: string }> {
    const { row, country, timezone } = await lockBillingRow(tx, actor.shopId);
    const live = !!row.stripeSubscriptionId && isLiveStripeStatus(row.stripeStatus);
    if (!live || (row.stripeStatus !== 'active' && row.stripeStatus !== 'trialing')) {
      throw apiError('SUBSCRIPTION_REQUIRED', undefined, 'This needs an active subscription.');
    }
    return {
      row,
      region: (row.priceRegion as PriceRegion | null) ?? priceRegionFor(country),
      tz: timezone,
    };
  }

  /**
   * Review fix 3: a change charged now that Stripe left pending (declined card) changed nothing: say so instead of
   * returning the unchanged details as if it worked. The subscription itself was applied (old items, current status).
   */
  private assertNotPending(sub: AppliedSubscription): void {
    if (sub.pendingUpdate) throw apiError('BILLING_PAYMENT_FAILED');
  }

  private preview(
    region: PriceRegion,
    tz: string,
    r: { amountDueNowMinor: number; creditMinor: number },
    interval: BillingInterval,
    extraSeats: number,
    nextDate: Date | null,
  ): BillingChangePreview {
    return {
      amountDueNowMinor: r.amountDueNowMinor,
      creditMinor: r.creditMinor,
      nextAmountMinor: subscriptionAmountMinor(region, interval, extraSeats),
      nextPaymentDate: nextDate ? localDateInZone(nextDate, tz) : null,
      currency: PLAN_DISPLAY_PRICES[region].currency,
    };
  }

  private planGuard(row: Row): void {
    if (row.interval !== 'month') throw apiError('PLAN_CHANGE_NOT_ALLOWED');
  }

  /** GET /api/billing/plan/preview?interval=year (G11). */
  async planPreview(actor: Actor, now = new Date()): Promise<BillingChangePreview> {
    const { row, region, tz } = await this.changeable(actor);
    this.planGuard(row);
    const input = {
      subscriptionId: row.stripeSubscriptionId!,
      customerId: row.stripeCustomerId!,
      region,
      interval: 'year' as const,
      extraSeats: row.extraSeats,
      prorationBehavior: 'always_invoice' as const,
    };
    const r = await providerCall(() => this.provider.previewUpdate(input));
    const next = row.stripeStatus === 'trialing' ? row.currentPeriodEnd : addInterval(now, 'year');
    return this.preview(region, tz, r, 'year', row.extraSeats, next);
  }

  /** POST /api/billing/plan { interval: 'year' } (BL4). */
  async changePlan(actor: Actor, key: string, now = new Date()): Promise<BillingDetails> {
    const { row, region } = await this.changeable(actor);
    this.planGuard(row);
    const sub = await providerCall(() =>
      this.provider.updateSubscription({
        subscriptionId: row.stripeSubscriptionId!,
        customerId: row.stripeCustomerId!,
        region,
        interval: 'year',
        extraSeats: row.extraSeats,
        prorationBehavior: 'always_invoice',
        idempotencyKey: `plan-${actor.shopId}-${key}`,
      }),
    );
    await this.apply(actor, sub, now);
    this.assertNotPending(sub);
    return this.details(actor, now);
  }

  /** Review fix 7: seats are counted in the same transaction that holds `shop_billing` FOR UPDATE. */
  private async seatCheck(actor: Actor, extraSeats: number, now: Date) {
    return this.db(actor).tx(async (tx) => {
      const r = await this.changeableInTx(tx, actor);
      return { ...r, change: this.seatChange(r.row, extraSeats, await seatsUsed(tx, now)) };
    });
  }

  private seatChange(row: Row, extraSeats: number, used: number) {
    const change = extraSeatsChange(row.extraSeats, extraSeats, used);
    if (!change.ok) {
      if (change.code === 'SEATS_IN_USE') {
        throw apiError(
          'SEATS_IN_USE',
          { used: String(change.used), n: String(change.mustRemove) },
          seatsInUseMessage(change.used, change.mustRemove),
          {
            used: change.used,
            newLimit: change.newLimit,
            mustRemove: change.mustRemove,
          },
        );
      }
      throw new ApiException(400, 'VALIDATION_FAILED', 'Extra users must be 0 to 20');
    }
    return change;
  }

  /** GET /api/billing/seats/preview?extraSeats=N (G12). */
  async seatsPreview(
    actor: Actor,
    extraSeats: number,
    now = new Date(),
  ): Promise<BillingChangePreview> {
    const { row, region, tz, change } = await this.seatCheck(actor, extraSeats, now);
    const interval = (row.interval as BillingInterval | null) ?? 'month';
    const r =
      change.direction === 'none'
        ? { amountDueNowMinor: 0, creditMinor: 0 }
        : await providerCall(() =>
            this.provider.previewUpdate({
              subscriptionId: row.stripeSubscriptionId!,
              customerId: row.stripeCustomerId!,
              region,
              interval,
              extraSeats,
              prorationBehavior: change.prorationBehavior!,
            }),
          );
    return this.preview(region, tz, r, interval, extraSeats, row.currentPeriodEnd);
  }

  /**
   * PUT /api/billing/seats { extraSeats, version } (BL5).
   * Review fix 7: the version check, the seat count and (for a cut) the new lower limit are one FOR UPDATE transaction:
   * a cut writes the lower `extraSeats` BEFORE calling the provider (version + 1), so an invite racing the Stripe call
   * already sees the lower limit and `used` can never end above it. If the provider call fails, the old value is put
   * back (only if nothing else changed the row since). More seats are granted only from what the provider returns.
   */
  async setSeats(
    actor: Actor,
    input: { extraSeats: number; version: number },
    key: string,
    now = new Date(),
  ): Promise<BillingDetails> {
    const { row, region, change, reserved } = await this.db(actor).tx(async (tx) => {
      const r = await this.changeableInTx(tx, actor);
      if (r.row.version !== input.version) throw apiError('STALE_RECORD');
      const c = this.seatChange(r.row, input.extraSeats, await seatsUsed(tx, now));
      let reservedVersion: number | null = null;
      if (c.direction === 'down') {
        reservedVersion = r.row.version + 1;
        await tx.shopBilling.updateMany({
          where: { shopId: actor.shopId, version: r.row.version },
          data: { extraSeats: input.extraSeats, version: reservedVersion },
        });
        await writeBillingAudit(tx, {
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'billing.seats_changed',
          entityId: r.row.id,
          before: { extraSeats: r.row.extraSeats },
          after: { extraSeats: input.extraSeats },
        });
      }
      return { ...r, change: c, reserved: reservedVersion };
    });
    if (change.direction !== 'none') {
      let sub: AppliedSubscription;
      try {
        sub = await providerCall(() =>
          this.provider.updateSubscription({
            subscriptionId: row.stripeSubscriptionId!,
            customerId: row.stripeCustomerId!,
            region,
            interval: (row.interval as BillingInterval | null) ?? 'month',
            extraSeats: input.extraSeats,
            prorationBehavior: change.prorationBehavior!,
            idempotencyKey: `seats-${actor.shopId}-${key}`,
          }),
        );
      } catch (err) {
        if (reserved !== null) await this.releaseSeatCut(actor, row, input.extraSeats, reserved);
        throw err;
      }
      await this.apply(actor, sub, now);
      this.assertNotPending(sub);
    }
    return this.details(actor, now);
  }

  /** The provider refused a seat cut: restore the old limit unless something else changed the row meanwhile. */
  private async releaseSeatCut(actor: Actor, row: Row, cutTo: number, reservedVersion: number) {
    await this.db(actor).tx(async (tx) => {
      const { row: now } = await lockBillingRow(tx, actor.shopId);
      if (now.version !== reservedVersion || now.extraSeats !== cutTo) return;
      await tx.shopBilling.updateMany({
        where: { shopId: actor.shopId, version: reservedVersion },
        data: { extraSeats: row.extraSeats, version: { increment: 1 } },
      });
      await writeBillingAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'billing.seats_changed',
        entityId: row.id,
        before: { extraSeats: cutTo },
        after: { extraSeats: row.extraSeats, reason: 'provider_failed' },
      });
    });
  }

  /** POST /api/billing/resume (B3.4). */
  async resume(actor: Actor, key: string, now = new Date()): Promise<BillingDetails> {
    const row = await this.db(actor).client.shopBilling.findFirst({
      where: { shopId: actor.shopId },
    });
    if (!row?.stripeSubscriptionId || !isLiveStripeStatus(row.stripeStatus))
      throw apiError('SUBSCRIPTION_REQUIRED', undefined, 'This needs an active subscription.');
    if (row.cancelAtPeriodEnd) {
      const sub = await providerCall(() =>
        this.provider.resume({
          subscriptionId: row.stripeSubscriptionId!,
          idempotencyKey: `resume-${actor.shopId}-${key}`,
        }),
      );
      await this.apply(actor, sub, now);
    }
    return this.details(actor, now);
  }

  // ---------- SMS bundles (B7) ----------

  async bundleCheckout(actor: Actor, key: string, now = new Date()): Promise<{ url: string }> {
    const { row, country, shopName, access } = await this.db(actor).tx(async (tx) => {
      const locked = await lockBillingRow(tx, actor.shopId);
      const snap = (await loadBillingSnapshot(tx, actor.shopId)) as BillingSnapshotRow;
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true } });
      return { ...locked, shopName: shop.name, access: this.access.fromSnapshot(snap, now) };
    });
    const region = (row.priceRegion as PriceRegion | null) ?? priceRegionFor(country);
    if (!PLAN_DISPLAY_PRICES[region].smsBundle) throw apiError('SMS_BUNDLE_UNAVAILABLE');
    const live = hasLiveSubscription({
      hasSubscription: !!row.stripeSubscriptionId,
      stripeStatus: row.stripeStatus as StripeSubscriptionStatus | null,
    });
    if (!live || access.mode !== 'FULL' || !row.stripeCustomerId)
      throw apiError('SUBSCRIPTION_REQUIRED');
    const session = await providerCall(() =>
      this.provider.createBundleCheckout({
        shopId: actor.shopId,
        customerId: row.stripeCustomerId!,
        region,
        shopName,
        idempotencyKey: `bundle-${actor.shopId}-${key}`,
        requestKey: requestKeyOf(actor.shopId, key),
        successUrl: this.url(BILLING_RETURN_PATHS.bundleSuccess),
        cancelUrl: this.url(BILLING_RETURN_PATHS.bundleCancel),
        expiresAt: new Date(now.getTime() + CHECKOUT_SESSION_TTL_MINUTES * 60_000),
      }),
    );
    return { url: session.url };
  }

  // ---------- webhooks (B5) ----------

  async webhook(
    rawBody: Buffer | string,
    signature: string | undefined,
    now = new Date(),
  ): Promise<{ received: true; outcome: string }> {
    let event;
    try {
      event = this.provider.parseWebhook(rawBody, signature);
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        this.logger.warn(`stripe webhook refused: ${err.message}`);
        throw new ApiException(400, 'WEBHOOK_SIGNATURE_INVALID', 'Invalid signature.');
      }
      if (err instanceof BillingNotConfiguredError) throw notFound();
      throw err;
    }
    try {
      const outcome = await this.core.processWebhook(event, now);
      this.logger.log(`stripe webhook ${event.type} ${event.id}: ${outcome}`);
      return { received: true, outcome };
    } catch (err) {
      this.logger.error(
        `stripe webhook ${event.type} ${event.id} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new ApiException(500, 'INTERNAL', 'Webhook processing failed; Stripe will retry.');
    }
  }

  // ---------- fake provider pages and test controls (B9.1, R2, G8) ----------

  private fake(): FakeBillingProvider {
    if (!(this.provider instanceof FakeBillingProvider)) throw notFound();
    return this.provider;
  }

  /** GET /api/billing/test/checkout?session=… */
  async fakeCheckout(
    actor: Actor,
    sessionId: string,
    now = new Date(),
  ): Promise<FakeCheckoutSession> {
    const fake = this.fake();
    const p = fake.verifySession(sessionId);
    if (!p || p.s !== actor.shopId) throw notFound('Test checkout not found');
    const row = await this.db(actor).client.shopBilling.findFirstOrThrow({
      where: { shopId: actor.shopId },
    });
    const shop = await this.db(actor).client.shop.findFirstOrThrow({ select: { name: true } });
    const prices = PLAN_DISPLAY_PRICES[p.r];
    const replaced = p.k === 'sub' && row.pendingCheckoutSessionId !== sessionId;
    const success =
      p.k === 'sub' ? BILLING_RETURN_PATHS.checkoutSuccess : BILLING_RETURN_PATHS.bundleSuccess;
    const cancel =
      p.k === 'sub' ? BILLING_RETURN_PATHS.checkoutCancel : BILLING_RETURN_PATHS.bundleCancel;
    return {
      sessionId,
      kind: p.k === 'sub' ? 'subscription' : 'sms_bundle',
      shopName: shop.name,
      interval: p.k === 'sub' ? (p.i ?? 'month') : null,
      priceRegion: p.r,
      currency: prices.currency,
      amountMinor:
        p.k === 'sub'
          ? subscriptionAmountMinor(p.r, p.i ?? 'month', 0)
          : (prices.smsBundle?.amountMinor ?? 0),
      firstChargeAt: p.k === 'sub' && p.t ? new Date(p.t).toISOString() : null,
      segments: p.k === 'sms' ? SMS_BUNDLE_SEGMENTS : null,
      expiresAt: new Date(p.e).toISOString(),
      expired: p.e < now.getTime() || replaced,
      successUrl: this.url(success.replace('{CHECKOUT_SESSION_ID}', encodeURIComponent(sessionId))),
      cancelUrl: this.url(cancel),
    };
  }

  /** POST /api/billing/test/:action. */
  async testAction(
    actor: Actor,
    actionRaw: string,
    input: FakeBillingActionInput,
    now = new Date(),
  ): Promise<FakeBillingActionResult> {
    this.fake();
    const parsed = FakeBillingActionSchema.safeParse(actionRaw);
    if (!parsed.success) throw notFound();
    const action = parsed.data;
    const details = await this.details(actor, now);
    if (!details.test?.[action])
      throw apiError(
        'CONFLICT',
        undefined,
        'This test action does not apply to the current billing state.',
      );
    let redirectUrl: string | null = null;
    let declined = false;

    const row = await this.db(actor).client.shopBilling.findFirstOrThrow({
      where: { shopId: actor.shopId },
    });
    const current = (): AppliedSubscription => {
      const parsedId = parseFakeSubscriptionId(row.stripeSubscriptionId ?? '');
      if (!parsedId) throw apiError('SUBSCRIPTION_REQUIRED');
      return evolveFakeSubscription(fakeSubscriptionFromStored(row, parsedId.createdUnix), now);
    };
    const apply = (sub: AppliedSubscription) => this.apply(actor, sub, now);

    switch (action) {
      case 'checkout_pay':
      case 'checkout_fail':
      case 'sms_bundle_pay': {
        const session = await this.fakeCheckout(actor, input.sessionId ?? '', now);
        if (session.expired)
          throw apiError(
            'CONFLICT',
            undefined,
            'This test checkout has expired. Start again from Billing.',
          );
        if ((action === 'sms_bundle_pay') !== (session.kind === 'sms_bundle'))
          throw apiError('CONFLICT', undefined, 'Wrong test checkout.');
        if (action === 'checkout_fail') {
          declined = true;
          break;
        }
        if (session.kind === 'sms_bundle') {
          await this.db(actor).tx((tx) =>
            this.core.grantBundleInTx(
              tx,
              actor.shopId,
              {
                id: session.sessionId,
                mode: 'payment',
                status: 'complete',
                paymentStatus: 'paid',
                shopId: actor.shopId,
                customerId: row.stripeCustomerId,
                subscriptionId: null,
                kind: 'sms_bundle',
                segments: SMS_BUNDLE_SEGMENTS,
                amountTotal: session.amountMinor,
                currency: session.currency,
                requestKey: null,
                url: null,
              },
              actor.userId,
            ),
          );
        } else {
          const createdUnix = Math.floor(now.getTime() / 1000);
          const interval = session.interval ?? 'month';
          const trialEnd =
            session.firstChargeAt && Date.parse(session.firstChargeAt) > now.getTime()
              ? session.firstChargeAt
              : null;
          await apply({
            stripeSubscriptionId: fakeSubscriptionId(actor.shopId, createdUnix),
            stripeCustomerId: row.stripeCustomerId ?? `fcus_${actor.shopId}`,
            stripeStatus: trialEnd ? 'trialing' : 'active',
            createdUnix,
            interval,
            currentPeriodEnd: trialEnd ?? addInterval(now, interval).toISOString(),
            cancelAtPeriodEnd: false,
            trialEnd,
            extraSeats: 0,
            hasPaymentMethod: true,
            shopId: actor.shopId,
            priceRegion: session.priceRegion,
          });
        }
        redirectUrl = session.successUrl;
        break;
      }
      case 'cancel_at_period_end':
        await apply({ ...current(), cancelAtPeriodEnd: true });
        break;
      case 'resume':
        await apply({ ...current(), cancelAtPeriodEnd: false });
        break;
      case 'make_next_payment_fail': {
        // The next renewal is charged now and declined (a running Stripe trial ends now too).
        const s = current();
        await apply({
          ...s,
          stripeStatus: 'past_due',
          trialEnd: null,
          currentPeriodEnd: addInterval(now, s.interval).toISOString(),
        });
        break;
      }
      case 'pay_failed_payment': {
        const s = current();
        await apply({
          ...s,
          stripeStatus: 'active',
          hasPaymentMethod: true,
          currentPeriodEnd: addInterval(now, s.interval).toISOString(),
        });
        break;
      }
      case 'end_period_now': {
        const s = current();
        const ended = new Date(now.getTime() - 1000).toISOString();
        await apply(
          evolveFakeSubscription(
            s.stripeStatus === 'trialing'
              ? { ...s, trialEnd: ended }
              : { ...s, currentPeriodEnd: ended },
            now,
          ),
        );
        break;
      }
      case 'end_trial_now':
        if (row.stripeSubscriptionId) {
          await apply(
            evolveFakeSubscription(
              { ...current(), trialEnd: new Date(now.getTime() - 1000).toISOString() },
              now,
            ),
          );
        } else {
          await this.directChange(
            actor,
            { trialEndsAt: new Date(now.getTime() - 1000) },
            { action: 'end_trial_now' },
          );
        }
        break;
      case 'skip_past_due_14_days':
        // The grace ends at the end of the shop-local day 14 days after pastDueSince: 15 days back is always past it.
        await this.directChange(
          actor,
          { pastDueSince: new Date((row.pastDueSince ?? now).getTime() - 15 * DAY_MS) },
          { action: 'skip_past_due_14_days' },
        );
        break;
      case 'end_complimentary':
        await this.db(actor).tx(async (tx) => {
          const { row: locked } = await lockBillingRow(tx, actor.shopId);
          const until = new Date(now.getTime() - 1000);
          await tx.shopBilling.updateMany({
            where: { shopId: actor.shopId },
            data: { complimentaryUntil: until, version: { increment: 1 } },
          });
          await writeBillingAudit(tx, {
            shopId: actor.shopId,
            actorUserId: actor.userId,
            action: 'billing.complimentary_set',
            entityId: locked.id,
            before: { complimentaryUntil: locked.complimentaryUntil?.toISOString() ?? null },
            after: {
              complimentaryUntil: until.toISOString(),
              note: 'Test controls: end complimentary now',
            },
          });
        });
        break;
      case 'grant_credits': {
        const segments = input.segments ?? SMS_BUNDLE_SEGMENTS;
        await this.db(actor).tx(async (tx) => {
          const r = await grantSmsCredits(tx, {
            shopId: actor.shopId,
            segments,
            source: 'SUPPORT',
            note: 'Test controls',
            createdByUserId: actor.userId,
          });
          await writeBillingAudit(tx, {
            shopId: actor.shopId,
            actorUserId: actor.userId,
            action: 'billing.sms_credits_adjusted',
            entityId: row.id,
            before: null,
            after: { adjust: segments, balance: r.balance, note: 'Test controls' },
          });
        });
        break;
      }
    }
    return { ok: !declined, redirectUrl, declined, status: await this.status(actor, true, now) };
  }

  /** Test clock: a direct change of stored dates (the state is derived from them; no provider involved). */
  private async directChange(
    actor: Actor,
    data: { trialEndsAt?: Date; pastDueSince?: Date },
    note: { action: string },
  ): Promise<void> {
    await this.db(actor).tx(async (tx) => {
      await lockBillingRow(tx, actor.shopId);
      await tx.shopBilling.updateMany({
        where: { shopId: actor.shopId },
        data: { ...data, version: { increment: 1 } },
      });
    });
    this.logger.log(`billing test control ${note.action} shop=${actor.shopId}`);
  }
}

/**
 * G10 / screens §9.2 / BUG-S6-04: a COMPLIMENTARY shop is offered Subscribe only in the 14 days before
 * `complimentaryUntil` (COMPLIMENTARY_ENDING) or once it has ended; with no end date there is nothing to pay.
 */
export function complimentaryBlocksSubscribe(
  row: { status: string },
  access: { effectiveStatus: string; banner: { owner?: { kind: string } | null } },
): boolean {
  return row.status === 'COMPLIMENTARY' && access.effectiveStatus === 'COMPLIMENTARY' && access.banner.owner?.kind !== 'COMPLIMENTARY_ENDING';
}
