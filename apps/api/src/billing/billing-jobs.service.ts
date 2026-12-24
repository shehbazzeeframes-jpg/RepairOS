import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  BILLING_RESYNC_AFTER_HOURS,
  BILLING_WEBHOOK_EVENT_RETENTION_DAYS,
  type BillingAccess,
  TRIAL_REMINDER_DAYS_BEFORE,
} from '@repairos/contracts';
import {
  billingDueShops,
  loadBillingSnapshot,
  purgeBillingWebhookEvents,
  type ScopedTx,
} from '@repairos/db';
import {
  type EmailMessage,
  type EmailProvider,
  trialEndedEmail,
  trialEndingEmail,
} from '@repairos/email';
import { CONFIG, type AppConfig } from '../config';
import { EMAIL_PROVIDER } from '../email/email.service';
import { digestEnqueue } from '../inventory-io/inventory-jobs';
import type { JobTransport } from '../jobs/transport';
import { JOB_TRANSPORT } from '../jobs/transport.provider';
import { PrismaService } from '../prisma/prisma.service';
import { BillingAccessService } from './billing-access.service';
import { writeBillingAudit } from './billing-core';
import { BILLING_CORE } from './billing.service';
import type { BillingCore } from './billing-core';

const DAY_MS = 86_400_000;

export interface BillingDailyResult {
  shops: number;
  trialReminders: number;
  trialEnded: number;
  readOnlyTransitions: number;
  synced: number;
  failed: number;
  webhookEventsPurged: number;
}

/** "27 Dec" (GB, PK) / "Dec 27" (US) in the shop's timezone. */
export function trialDateText(at: Date, country: string, timeZone: string): string {
  const locale = country === 'US' ? 'en-US' : 'en-GB';
  try {
    return new Intl.DateTimeFormat(locale, { timeZone, day: 'numeric', month: 'short' }).format(at);
  } catch {
    return new Intl.DateTimeFormat(locale, {
      timeZone: 'UTC',
      day: 'numeric',
      month: 'short',
    }).format(at);
  }
}

/**
 * Sprint 6 daily billing job (part of the daily cron, JobsService.runDaily). Access is derived per request (F20), so
 * nothing here unlocks or locks a shop; the job does what needs a clock:
 * - **trial reminder** 3 shop-local days before the end and the **trial-ended** email, to every active owner, once each
 *   (`trialReminderSentAt` / `trialEndedEmailSentAt`, marked in the same transaction as the enqueue; the queue job id
 *   dedupes a retried run);
 * - the **derived read-only transitions** (trial ended, past-due grace ended, complimentary ended) recorded once as
 *   `billing.status_changed` (actor system);
 * - **reconciliation** (B5.9): shops with a subscription not synced for 24 h are retrieved from the provider and
 *   applied (fake: lets time pass, so renewals and period-end cancellations happen on staging too);
 * - purge of `billing_webhook_events` older than 30 days.
 */
@Injectable()
export class BillingJobsService {
  private readonly logger = new Logger('BillingJobs');

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingAccessService) private readonly access: BillingAccessService,
    @Inject(BILLING_CORE) private readonly core: BillingCore,
    @Inject(JOB_TRANSPORT) private readonly transport: JobTransport,
    @Inject(EMAIL_PROVIDER) private readonly email: EmailProvider,
  ) {}

  private enqueue(): (
    message: EmailMessage,
    meta: { shopId: string; dedupeKey: string },
  ) => Promise<void> {
    return digestEnqueue(this.config, this.transport, this.email);
  }

  async runDaily(now = new Date()): Promise<BillingDailyResult> {
    const out: BillingDailyResult = {
      shops: 0,
      trialReminders: 0,
      trialEnded: 0,
      readOnlyTransitions: 0,
      synced: 0,
      failed: 0,
      webhookEventsPurged: 0,
    };
    const shops = await billingDueShops(this.prisma.base, now);
    out.shops = shops.length;
    for (const shopId of shops) {
      try {
        const r = await this.runForShop(shopId, now);
        out.trialReminders += r.reminder ? 1 : 0;
        out.trialEnded += r.ended ? 1 : 0;
        out.readOnlyTransitions += r.transition ? 1 : 0;
        out.synced += r.synced ? 1 : 0;
      } catch (err) {
        out.failed++;
        this.logger.error(
          `billing daily shop=${shopId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    out.webhookEventsPurged = await purgeBillingWebhookEvents(
      this.prisma.base,
      new Date(now.getTime() - BILLING_WEBHOOK_EVENT_RETENTION_DAYS * DAY_MS),
    );
    this.logger.log(`billing daily: ${JSON.stringify(out)}`);
    return out;
  }

  /** One shop (exported for tests): sync first, so the emails and transitions see the provider's latest state. */
  async runForShop(
    shopId: string,
    now: Date,
  ): Promise<{ reminder: boolean; ended: boolean; transition: boolean; synced: boolean }> {
    let synced = false;
    const db = this.prisma.forShop({ shopId, userId: null });
    const row = await db.client.shopBilling.findFirst({
      where: { shopId },
      select: { stripeSubscriptionId: true, stripeStatus: true, stripeSyncedAt: true },
    });
    const stale =
      !row?.stripeSyncedAt ||
      row.stripeSyncedAt.getTime() < now.getTime() - BILLING_RESYNC_AFTER_HOURS * 3_600_000;
    // Review fix 2: a final (canceled / incomplete_expired) subscription is not re-synced (same rule as app_billing_due_shops).
    const final = row?.stripeStatus === 'canceled' || row?.stripeStatus === 'incomplete_expired';
    if (row?.stripeSubscriptionId && !final && stale && this.core.provider.name !== 'none') {
      await this.core.syncShop(shopId, { actorUserId: null, now });
      synced = true;
    }
    const enqueue = this.enqueue();
    const r = await db.tx(async (tx) => {
      const snap = await loadBillingSnapshot(tx, shopId, 'update');
      if (!snap) return { reminder: false, ended: false, transition: false };
      const billing = await tx.shopBilling.findFirstOrThrow({ where: { shopId } });
      const access = this.access.fromSnapshot(snap, now);
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true } });
      let reminder = false;
      let ended = false;
      let transition = false;
      const trialing =
        billing.status === 'TRIALING' &&
        !billing.stripeSubscriptionId &&
        this.core.provider.name !== 'none';
      if (
        trialing &&
        access.mode === 'FULL' &&
        !billing.trialReminderSentAt &&
        (access.trialDaysLeft ?? 99) <= TRIAL_REMINDER_DAYS_BEFORE
      ) {
        const email = trialEndingEmail({
          shopName: shop.name,
          endDateText: trialDateText(billing.trialEndsAt, snap.country, snap.timezone),
          appUrl: this.config.appUrl,
        });
        await this.toOwners(tx, shopId, enqueue, email, `trial-reminder-${shopId}`);
        await tx.shopBilling.updateMany({ where: { shopId }, data: { trialReminderSentAt: now } });
        reminder = true;
      }
      if (trialing && access.reason === 'TRIAL_ENDED' && !billing.trialEndedEmailSentAt) {
        const email = trialEndedEmail({
          shopName: shop.name,
          endDateText: trialDateText(billing.trialEndsAt, snap.country, snap.timezone),
          appUrl: this.config.appUrl,
        });
        await this.toOwners(tx, shopId, enqueue, email, `trial-ended-${shopId}`);
        // A trial that ended before its reminder went out (e.g. extended, then ended) never gets the reminder late.
        await tx.shopBilling.updateMany({
          where: { shopId },
          data: {
            trialEndedEmailSentAt: now,
            ...(billing.trialReminderSentAt ? {} : { trialReminderSentAt: now }),
          },
        });
        ended = true;
      }
      transition = await this.recordTransition(tx, shopId, billing.id, billing.status, access);
      return { reminder, ended, transition };
    });
    return { ...r, synced };
  }

  private async toOwners(
    tx: ScopedTx,
    shopId: string,
    enqueue: ReturnType<BillingJobsService['enqueue']>,
    email: { subject: string; html: string; text: string },
    key: string,
  ) {
    const owners = await tx.membership.findMany({
      where: { status: 'ACTIVE', role: 'OWNER' },
      select: { userId: true },
    });
    const users = owners.length
      ? await tx.user.findMany({
          where: { id: { in: owners.map((o) => o.userId) } },
          select: { id: true, email: true },
          orderBy: { id: 'asc' },
        })
      : [];
    for (const u of users)
      await enqueue(
        { to: u.email, subject: email.subject, html: email.html, text: email.text },
        { shopId, dedupeKey: `${key}-${u.id}` },
      );
  }

  /**
   * The derived READ_ONLY transition, once: `billing.status_changed` { status → TRIAL_ENDED | PAST_DUE (read-only) |
   * COMPLIMENTARY_ENDED }, actor system. Deduped by the latest state-changing billing audit row.
   */
  private async recordTransition(
    tx: ScopedTx,
    shopId: string,
    billingId: string,
    stored: string,
    access: BillingAccess,
  ): Promise<boolean> {
    if (access.mode !== 'READ_ONLY' || !access.reason || access.reason === 'CANCELED') return false;
    if (access.reason === 'PAYMENT_FAILED' && stored !== 'PAST_DUE') return false; // UNPAID: Stripe's change, audited on apply
    // Once per transition: skip when the latest state-changing billing audit row already records this one.
    const latest = await tx.auditLog.findFirst({
      where: {
        entityId: billingId,
        action: {
          in: [
            'billing.status_changed',
            'billing.trial_extended',
            'billing.complimentary_set',
            'billing.subscribed',
          ],
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { action: true, after: true },
    });
    const existing =
      latest?.action === 'billing.status_changed' &&
      (latest.after as { reason?: string } | null)?.reason === access.reason;
    if (existing) return false;
    await writeBillingAudit(tx, {
      shopId,
      actorUserId: null,
      action: 'billing.status_changed',
      entityId: billingId,
      before: { status: stored, access: 'FULL' },
      after: { status: access.effectiveStatus, access: 'READ_ONLY', reason: access.reason },
    });
    return true;
  }
}
