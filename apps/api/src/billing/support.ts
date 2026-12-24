import {
  endOfLocalDay,
  localDateInZone,
  MAX_TRIAL_EXTENSION_DAYS,
  trialEndsAtFor,
} from '@repairos/contracts';
import { billingFakeShops, grantSmsCredits, type PrismaClient, tenantDb } from '@repairos/db';
import {
  type ApplyResult,
  type BillingCore,
  isLiveStripeStatus,
  lockBillingRow,
  writeBillingAudit,
} from './billing-core';

/**
 * Sprint 6 B11 / F35 support actions (no admin UI). Run by the tech lead through `apps/api/scripts/billing-support.ts`
 * (`pnpm billing:comp | billing:extend-trial | billing:sms-credits | billing:sync`). Each writes an audit row with
 * actor system (null) and the note, in the same transaction as the change. Exported for tests.
 */

export class SupportActionError extends Error {}

function requireNote(note: string | undefined): string {
  const n = note?.trim() ?? '';
  if (!n) throw new SupportActionError('--note is required (why support made this change)');
  if (n.length > 500) throw new SupportActionError('--note is at most 500 characters');
  return n;
}

/** `billing:comp --shop <id> [--until YYYY-MM-DD] --note …`: COMPLIMENTARY (until the end of that shop-local day). */
export async function setComplimentary(
  prisma: PrismaClient,
  i: { shopId: string; until: string | null; note: string | undefined; now?: Date },
) {
  const note = requireNote(i.note);
  if (i.until && !/^\d{4}-\d{2}-\d{2}$/.test(i.until))
    throw new SupportActionError('--until must be YYYY-MM-DD');
  return tenantDb(prisma, { shopId: i.shopId, userId: null }).tx(async (tx) => {
    const { row, timezone } = await lockBillingRow(tx, i.shopId);
    // A live Stripe subscription would keep charging: cancel it in the Stripe dashboard first.
    if (row.stripeSubscriptionId && isLiveStripeStatus(row.stripeStatus)) {
      throw new SupportActionError(
        'The shop has a live subscription: cancel it in Stripe first, then run billing:comp',
      );
    }
    const until = i.until ? endOfLocalDay(i.until, timezone) : null;
    if (until && until.getTime() <= (i.now ?? new Date()).getTime())
      throw new SupportActionError('--until must be in the future');
    await tx.shopBilling.updateMany({
      where: { shopId: i.shopId },
      data: {
        status: 'COMPLIMENTARY',
        complimentaryUntil: until,
        complimentaryNote: note,
        pastDueSince: null,
        // Review fix 2: forget the dead subscription (the daily job would re-sync it over COMPLIMENTARY); keep the
        // customer so a later Subscribe reuses it.
        stripeSubscriptionId: null,
        stripeStatus: null,
        cancelAtPeriodEnd: false,
        version: { increment: 1 },
      },
    });
    await writeBillingAudit(tx, {
      shopId: i.shopId,
      actorUserId: null,
      action: 'billing.complimentary_set',
      entityId: row.id,
      before: {
        status: row.status,
        complimentaryUntil: row.complimentaryUntil?.toISOString() ?? null,
        stripeSubscriptionId: row.stripeSubscriptionId,
        stripeStatus: row.stripeStatus,
      },
      after: { status: 'COMPLIMENTARY', complimentaryUntil: until?.toISOString() ?? null, note },
    });
    return { complimentaryUntil: until };
  });
}

/**
 * `billing:extend-trial --shop <id> --days 7 --note …` (max 30 per run): a trial (without a subscription) ends `days`
 * shop-local days later; an ended trial restarts from today. The reminder and ended emails can go out again.
 */
export async function extendTrial(
  prisma: PrismaClient,
  i: { shopId: string; days: number; note: string | undefined; now?: Date },
) {
  const note = requireNote(i.note);
  if (!Number.isInteger(i.days) || i.days < 1 || i.days > MAX_TRIAL_EXTENSION_DAYS)
    throw new SupportActionError(`--days must be 1 to ${MAX_TRIAL_EXTENSION_DAYS}`);
  const now = i.now ?? new Date();
  return tenantDb(prisma, { shopId: i.shopId, userId: null }).tx(async (tx) => {
    const { row, timezone } = await lockBillingRow(tx, i.shopId);
    if (row.status !== 'TRIALING' || row.stripeSubscriptionId)
      throw new SupportActionError(
        `Only a trial without a subscription can be extended (status ${row.status})`,
      );
    const from = row.trialEndsAt.getTime() > now.getTime() ? row.trialEndsAt : now;
    const trialEndsAt = trialEndsAtFor(from, timezone, i.days);
    await tx.shopBilling.updateMany({
      where: { shopId: i.shopId },
      data: {
        trialEndsAt,
        trialReminderSentAt: null,
        trialEndedEmailSentAt: null,
        version: { increment: 1 },
      },
    });
    await writeBillingAudit(tx, {
      shopId: i.shopId,
      actorUserId: null,
      action: 'billing.trial_extended',
      entityId: row.id,
      before: { trialEndsAt: row.trialEndsAt.toISOString() },
      after: {
        trialEndsAt: trialEndsAt.toISOString(),
        days: i.days,
        lastDay: localDateInZone(trialEndsAt, timezone),
        note,
      },
    });
    return { trialEndsAt };
  });
}

/** `billing:sms-credits --shop <id> --adjust <±n> --note …`: a SUPPORT grant (never below 0). */
export async function adjustSmsCredits(
  prisma: PrismaClient,
  i: { shopId: string; adjust: number; note: string | undefined },
) {
  const note = requireNote(i.note);
  if (!Number.isInteger(i.adjust) || i.adjust === 0 || Math.abs(i.adjust) > 100_000)
    throw new SupportActionError('--adjust must be a non-zero whole number (±100000 at most)');
  return tenantDb(prisma, { shopId: i.shopId, userId: null }).tx(async (tx) => {
    const { row } = await lockBillingRow(tx, i.shopId);
    const r = await grantSmsCredits(tx, {
      shopId: i.shopId,
      segments: i.adjust,
      source: 'SUPPORT',
      note,
    });
    await writeBillingAudit(tx, {
      shopId: i.shopId,
      actorUserId: null,
      action: 'billing.sms_credits_adjusted',
      entityId: row.id,
      before: { balance: r.balance - i.adjust },
      after: { balance: r.balance, adjust: i.adjust, note },
    });
    return { balance: r.balance };
  });
}

/**
 * `billing:clear-fake [--shop <id>] --note …` (review fix 12): after switching staging from BILLING_PROVIDER=fake to
 * stripe, the billing rows still hold fake ids (`fcus_…`, `fsub_…`) that Stripe doesn't know (checkout and the portal
 * would fail on the customer, the daily sync would warn forever). Per shop: the fake customer, subscription and its
 * mirrored state are cleared; a fake-paid shop goes back to TRIALING with its stored trial end (so an ended trial is
 * read-only until the owner subscribes for real); COMPLIMENTARY stays. Refused unless BILLING_PROVIDER=stripe.
 */
export async function clearFakeBillingIds(
  prisma: PrismaClient,
  i: { shopId?: string; note: string | undefined; provider: string },
): Promise<{ cleared: string[] }> {
  const note = requireNote(i.note);
  if (i.provider !== 'stripe')
    throw new SupportActionError('Run billing:clear-fake after switching to BILLING_PROVIDER=stripe');
  const shops = i.shopId ? [i.shopId] : await billingFakeShops(prisma);
  const cleared: string[] = [];
  for (const shopId of shops) {
    const done = await tenantDb(prisma, { shopId, userId: null }).tx(async (tx) => {
      const { row } = await lockBillingRow(tx, shopId);
      const fakeCustomer = row.stripeCustomerId?.startsWith('fcus_') ?? false;
      const fakeSub = row.stripeSubscriptionId?.startsWith('fsub_') ?? false;
      if (!fakeCustomer && !fakeSub) return false;
      const status = row.status === 'COMPLIMENTARY' ? 'COMPLIMENTARY' : 'TRIALING';
      await tx.shopBilling.updateMany({
        where: { shopId },
        data: {
          status,
          ...(fakeCustomer ? { stripeCustomerId: null } : {}),
          ...(fakeSub
            ? {
                stripeSubscriptionId: null,
                stripeStatus: null,
                interval: null,
                currentPeriodEnd: null,
                cancelAtPeriodEnd: false,
                extraSeats: 0,
                hasPaymentMethod: false,
                pastDueSince: null,
                priceRegion: null,
              }
            : {}),
          pendingCheckoutSessionId: null,
          pendingCheckoutCreatedAt: null,
          stripeSyncedAt: null,
          version: { increment: 1 },
        },
      });
      await writeBillingAudit(tx, {
        shopId,
        actorUserId: null,
        action: 'billing.fake_ids_cleared',
        entityId: row.id,
        before: {
          status: row.status,
          stripeCustomerId: row.stripeCustomerId,
          stripeSubscriptionId: row.stripeSubscriptionId,
          extraSeats: row.extraSeats,
        },
        after: { status, note },
      });
      return true;
    });
    if (done) cleared.push(shopId);
  }
  return { cleared };
}

/** `billing:sync --shop <id>`: retrieve the stored subscription from the provider and apply it. */
export async function syncFromProvider(
  core: BillingCore,
  shopId: string,
  now = new Date(),
): Promise<ApplyResult | null> {
  return core.syncShop(shopId, { actorUserId: null, now });
}
