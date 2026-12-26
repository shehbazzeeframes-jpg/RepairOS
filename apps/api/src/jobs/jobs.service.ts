import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import {
  EARLY_ACCESS_EMAIL_MAX_ATTEMPTS,
  EARLY_ACCESS_EMAIL_RETRY_MAX_AGE_DAYS,
  EARLY_ACCESS_EMAIL_RETRY_MIN_AGE_MINUTES,
  IDEMPOTENCY_WINDOW_MINUTES,
  IMPORT_ROW_RETENTION_DAYS,
  IMPORT_STUCK_MINUTES,
  IMPORT_UNDO_STUCK_MINUTES,
  SUPPORT_EMAIL_MAX_ATTEMPTS,
  SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS,
  SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES,
  UNMATCHED_INBOUND_RETENTION_DAYS,
  WEBHOOK_EVENT_RETENTION_DAYS,
} from '@repairos/contracts';
import {
  dueStorageCleanup,
  finishStorageCleanup,
  purgeExpiredIdempotencyKeys,
  retryEarlyAccessEmails,
  retrySupportEmails,
  sweepStaleImports,
  sweepUnusedPasscodes,
} from '@repairos/db';
import { EMAIL_JOB_OPTIONS, type EmailProvider, type SendEmailJobData } from '@repairos/email';
import { runLowStockDigests, runSchedulerTick, runStockIntegrityCheck, type SendMessageJob } from '@repairos/notifications';
import { recordCronRun } from '@repairos/observability';
import { runStorageCleanup } from '@repairos/storage';
import { waitUntil } from '@vercel/functions';
import { earlyAccessInboxMessage, supportInboxMessage } from '../beta/support-email';
import { BillingJobsService } from '../billing/billing-jobs.service';
import { RateLimitStore } from '../common/rate-limit-store';
import { ImportRunner } from '../imports/import-runner';
import { CONFIG, type AppConfig } from '../config';
import { EMAIL_PROVIDER, EmailService } from '../email/email.service';
import { FileStorageService } from '../files/storage.service';
import { digestEnqueue, jobsLogger } from '../inventory-io/inventory-jobs';
import { NotifyService } from '../notifications/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import type { ImportJob, JobTransport } from './transport';
import { JOB_TRANSPORT } from './transport.provider';

/** Never schedule a tick sooner than this after the previous one (the old worker ticked every 15 s). */
export const MIN_REARM_SECONDS = 15;

/**
 * The work behind Vercel Queues consumers and Vercel Cron routes, run inside the API (the same engine, Prisma app-role
 * client and providers as request handling). apps/worker keeps doing the same work with BullMQ where it runs.
 * Logs never include message bodies, addresses or links.
 */
@Injectable()
export class JobsService implements OnModuleDestroy {
  private readonly logger = new Logger('Jobs');
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(JOB_TRANSPORT) readonly transport: JobTransport,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotifyService) private readonly notify: NotifyService,
    @Inject(EMAIL_PROVIDER) private readonly email: EmailProvider,
    @Inject(EmailService) private readonly emails: EmailService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(BillingJobsService) private readonly billingJobs: BillingJobsService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(ImportRunner) private readonly imports: ImportRunner,
  ) {}

  /** Sprint 7 (§3.3.2): one delivery of `repairos-import` (run / resume / undo of a batch). */
  runImport(job: ImportJob) {
    return this.imports.run(job);
  }

  /**
   * One email. Throws so the queue retries; on the last attempt (EMAIL_JOB_OPTIONS.attempts) the invite becomes FAILED
   * and the job is dropped. `attempt` is 1-based (Vercel: metadata.deliveryCount).
   */
  async runEmail(data: SendEmailJobData, attempt: number): Promise<'sent' | 'failed' | 'retry'> {
    const { message, track, shopId } = data;
    try {
      await this.email.send(message, { shopId: track?.shopId ?? shopId ?? null });
      if (track) await this.emails.markInvite(track, 'SENT');
      return 'sent';
    } catch (err) {
      const final = attempt >= EMAIL_JOB_OPTIONS.attempts;
      this.logger.warn(`email attempt ${attempt}/${EMAIL_JOB_OPTIONS.attempts} failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!final) throw err;
      if (track) await this.emails.markInvite(track, 'FAILED');
      return 'failed';
    }
  }

  /**
   * One provider attempt for a message (claimed first, so a duplicate delivery never sends twice: at most once per
   * attempt). Fallbacks are queued; temporary errors are retried by the engine via `nextAttemptAt`, which the
   * notification tick picks up, so the queue message itself is never retried.
   */
  async runMessage(job: SendMessageJob, now = new Date()): Promise<{ fallbacks: number }> {
    const fallbacks = await this.notify.engine.sendMessage(job.shopId, job.messageId, now);
    for (const id of fallbacks) await this.transport.sendMessage({ shopId: job.shopId, messageId: id });
    await this.rearm(now);
    return { fallbacks: fallbacks.length };
  }

  /**
   * Notification tick: consumes the ticket-event outbox (exactly once per row) and advances due messages, handing ready
   * ones to `messages`; then schedules the next tick for the next due moment (grace delay, quiet hours, retry, stale
   * claim). Ticks are idempotent: running one twice, or late, only finds less to do.
   */
  async runNotifyTick(now = new Date()): Promise<{ outbox: number; advanced: number; dispatched: number; nextInSeconds: number | null }> {
    const r = await runSchedulerTick(
      this.notify.engine,
      this.prisma.base,
      (shopId, messageId) => this.transport.sendMessage({ shopId, messageId }),
      now,
      { onError: (err, what) => this.logger.error(`notification tick step failed (${what}): ${err instanceof Error ? err.message : String(err)}`) },
    );
    const nextInSeconds = await this.rearm(now);
    if (r.outbox || r.advanced) this.logger.log(`notification tick: ${JSON.stringify({ ...r, nextInSeconds })}`);
    return { ...r, nextInSeconds };
  }

  /**
   * Schedules one tick for the next due work (deduplicated per target second, so concurrent ticks and message jobs
   * re-arming the same moment create one message). Nothing pending: nothing scheduled (the next write kicks again).
   */
  async rearm(now = new Date()): Promise<number | null> {
    if (this.transport.kind === 'bullmq') return null;
    const rows = await this.prisma.base.$queryRaw<{ at: Date | null }[]>`SELECT app_next_notification_work_at() AS "at"`;
    const at = rows[0]?.at ?? null;
    if (!at) return null;
    // Naive UTC timestamp read back as local by the driver: Prisma returns it as a UTC Date.
    const delay = Math.max(MIN_REARM_SECONDS, Math.ceil((at.getTime() - now.getTime()) / 1000));
    const target = Math.floor(now.getTime() / 1000) + delay;
    await this.transport.kickNotifications({ reason: 'rearm' }, { delaySeconds: delay, idempotencyKey: `notify-tick-${target}` });
    return delay;
  }

  /**
   * After a write: if the ticket-event outbox has rows waiting, ask for a tick now (Vercel only; the BullMQ worker
   * ticks on its own). Never throws: the daily cron catches up anything missed.
   */
  async kickIfPending(): Promise<boolean> {
    if (this.transport.kind === 'bullmq') return false;
    try {
      const rows = await this.prisma.base.$queryRaw<{ id: string }[]>`SELECT "id" FROM app_pending_notification_outbox(1)`;
      if (!rows.length) return false;
      await this.transport.kickNotifications({ reason: 'kick' });
      return true;
    } catch (err) {
      this.logger.warn(`could not kick the notification tick: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Daily Vercel Cron: the worker's daily jobs (UTC), then a catch-up notification tick. Each step runs even if another fails. */
  async runDaily(now = new Date()): Promise<Record<string, number | string>> {
    const db = this.prisma.base;
    const out: Record<string, number | string> = {};
    const step = async (name: string, fn: () => Promise<number>) => {
      try {
        out[name] = await fn();
      } catch (err) {
        out[name] = 'failed';
        this.logger.error(`daily ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    await step('passcodeSweep', () => sweepUnusedPasscodes(db));
    await step('idempotencyKeyPurge', () => purgeExpiredIdempotencyKeys(db, IDEMPOTENCY_WINDOW_MINUTES));
    await step('webhookEventPurge', async () => {
      const rows = await db.$queryRaw<{ n: number }[]>`SELECT app_purge_messaging(${WEBHOOK_EVENT_RETENTION_DAYS}::int, ${UNMATCHED_INBOUND_RETENTION_DAYS}::int) AS "n"`;
      return Number(rows[0]?.n ?? 0);
    });
    await step('storageCleanup', async () => {
      const r = await runStorageCleanup({
        due: (batch) => dueStorageCleanup(db, batch),
        finish: (ids) => finishStorageCleanup(db, ids),
        deleteObject: (key) => this.storage.provider.delete(key),
        logger: { info: (o, m) => this.logger.log(`${m ?? ''} ${JSON.stringify(o)}`), warn: (o, m) => this.logger.warn(`${m ?? ''} ${JSON.stringify(o)}`) },
      });
      return r.deleted;
    });
    // Sprint 4 (story §9 LS3, C31/R2): staging has only this daily cron, so it sends the low-stock digest to shops whose
    // last one is ≥ 20 h old (once per shop-local date; the hourly worker job does the same at 08:00 shop time).
    await step('lowStockDigest', async () => (await this.runLowStockDigest(now, 'catchup')).sent);
    await step(
      'stockIntegrityCheck',
      async () =>
        (await runStockIntegrityCheck({ prisma: db, logger: jobsLogger(this.logger) })).mismatches,
    );
    // Sprint 6: trial emails, derived read-only transitions, provider reconciliation, webhook event purge.
    await step('billing', async () => {
      const r = await this.billingJobs.runDaily(now);
      return r.trialReminders + r.trialEnded + r.readOnlyTransitions + r.synced;
    });
    // Sprint 7 (§3.6): import batch rows are working data, purged 7 days after their batch finished.
    await step('importRowPurge', async () => {
      const rows = await db.$queryRaw<{ n: number }[]>`SELECT app_purge_import_batch_rows(${IMPORT_ROW_RETENTION_DAYS}::int) AS "n"`;
      return Number(rows[0]?.n ?? 0);
    });
    // Sprint 7 (CS1): support-inbox emails that were not sent, with a bounded number of attempts.
    await step('supportEmailRetry', async () => (await this.runSupportEmailRetry(now)).sent);
    // Sprint 7 review: early-access emails that were not sent (same bounds as support emails).
    await step('earlyAccessEmailRetry', async () => (await this.runEarlyAccessEmailRetry(now)).sent);
    // Sprint 7 review S5: stuck import batches (re-enqueued, or an undo that never started put back).
    await step('importSweep', async () => {
      const r = await this.runImportSweep(now);
      return r.requeued + r.resumed + r.restored;
    });
    await step('notifyTick', async () => (await this.runNotifyTick(now)).dispatched);
    this.logger.log(`daily jobs: ${JSON.stringify(out)}`);
    // Sprint 7 PB5.1: heartbeat for GET /api/health (`cron: ok|stale`).
    await recordCronRun((k, v, ttl) => this.limits.client.set(k, v, 'EX', ttl), now);
    return out;
  }

  /**
   * Sprint 7 BF5: hourly Vercel Cron (Pro plan only, see DEPLOY.md "Production"): the low-stock digest for shops whose
   * local hour is 8 (once per shop-local date, so the daily catch-up never sends a second one), then a notification
   * tick (the same work as the Pro plan's 5-minute notify safety net).
   */
  async runHourly(now = new Date()): Promise<Record<string, number | string>> {
    const out: Record<string, number | string> = {};
    try {
      out.lowStockDigest = (await this.runLowStockDigest(now, 'hourly')).sent;
    } catch (err) {
      out.lowStockDigest = 'failed';
      this.logger.error(`hourly lowStockDigest failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      out.notifyTick = (await this.runNotifyTick(now)).dispatched;
    } catch (err) {
      out.notifyTick = 'failed';
      this.logger.error(`hourly notifyTick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Sprint 7 review S5: on the Pro plan a stuck import waits at most an hour (the daily cron runs it too).
    try {
      const r = await this.runImportSweep(now);
      out.importSweep = r.requeued + r.resumed + r.restored;
    } catch (err) {
      out.importSweep = 'failed';
      this.logger.error(`hourly importSweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.logger.log(`hourly jobs: ${JSON.stringify(out)}`);
    return out;
  }

  /** Sprint 7 (CS1): retries unsent support-inbox emails (nothing to do without SUPPORT_EMAIL). Same as apps/worker. */
  async runSupportEmailRetry(now = new Date()): Promise<{ due: number; sent: number; failed: number }> {
    const inbox = this.config.supportEmail;
    if (!inbox) return { due: 0, sent: 0, failed: 0 };
    return retrySupportEmails(this.prisma.base, {
      maxAttempts: SUPPORT_EMAIL_MAX_ATTEMPTS,
      minAgeMinutes: SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES,
      maxAgeDays: SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS,
      now: () => now,
      send: async (r) => {
        await this.email.send(supportInboxMessage(inbox, r, r.user), { shopId: r.shopId });
      },
      logger: { warn: (o, m) => this.logger.warn(`${m ?? ''} ${JSON.stringify(o)}`) },
    });
  }

  /** Sprint 7 review: retries unsent early-access emails (nothing to do without SUPPORT_EMAIL). Same as apps/worker. */
  async runEarlyAccessEmailRetry(now = new Date()): Promise<{ due: number; sent: number; failed: number }> {
    const inbox = this.config.supportEmail;
    if (!inbox) return { due: 0, sent: 0, failed: 0 };
    return retryEarlyAccessEmails(this.prisma.base, {
      maxAttempts: EARLY_ACCESS_EMAIL_MAX_ATTEMPTS,
      minAgeMinutes: EARLY_ACCESS_EMAIL_RETRY_MIN_AGE_MINUTES,
      maxAgeDays: EARLY_ACCESS_EMAIL_RETRY_MAX_AGE_DAYS,
      now: () => now,
      send: async (r) => {
        await this.email.send(earlyAccessInboxMessage(inbox, r), { shopId: null });
      },
      logger: { warn: (o, m) => this.logger.warn(`${m ?? ''} ${JSON.stringify(o)}`) },
    });
  }

  /** Sprint 7 review S5: the stuck-import sweeper (`sweepStaleImports`, @repairos/db). Same as apps/worker `import-sweep`. */
  async runImportSweep(now = new Date()) {
    return sweepStaleImports(this.prisma.base, {
      activeMinutes: IMPORT_STUCK_MINUTES,
      undoMinutes: IMPORT_UNDO_STUCK_MINUTES,
      now: () => now,
      enqueue: (job, idempotencyKey) => this.transport.sendImport(job, { idempotencyKey }),
      logger: { warn: (o, m) => this.logger.warn(`${m ?? ''} ${JSON.stringify(o)}`) },
    });
  }

  /** Sprint 4 LS3: the low-stock digest over every candidate shop (`catchup` from the daily cron). */
  runLowStockDigest(now: Date, mode: 'hourly' | 'catchup') {
    return runLowStockDigests(
      {
        prisma: this.prisma.base,
        appUrl: this.config.appUrl,
        enqueue: digestEnqueue(this.config, this.transport, this.email),
        logger: jobsLogger(this.logger),
        billingProvider: this.config.billing.provider,
      },
      { now, mode },
    );
  }

  /**
   * Work started after a response was sent: on Vercel, `waitUntil` keeps the function alive until it is done; tests
   * await `idle()`.
   */
  track(p: Promise<unknown>): void {
    const done = p.catch(() => undefined).finally(() => this.inFlight.delete(done));
    this.inFlight.add(done);
    waitUntil(done);
  }

  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  async onModuleDestroy(): Promise<void> {
    await this.idle();
    await this.transport.close();
  }
}
