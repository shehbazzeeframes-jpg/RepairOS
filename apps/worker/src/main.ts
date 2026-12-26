/**
 * RepairOS worker: processes the `default` queue (ping), the `email` queue (invites, password resets), the
 * `maintenance` queue (daily passcode sweep, expired idempotency-key purge, webhook-event purge, import-row purge,
 * support and early-access email retries and the stuck-import sweep, scheduled here), the
 * Sprint 3 A `storage-maintenance` queue (daily object-storage clean-up) and the Sprint 3 B `message-scheduler`
 * (outbox consumer + due messages, every 15 s) and `messages` (sending) queues, and the Sprint 4 `inventory` queue
 * (hourly low-stock digest, daily stock integrity check).
 */
import {
  IDEMPOTENCY_WINDOW_MINUTES,
  IMPORT_JOB_NAME,
  IMPORT_JOB_OPTIONS,
  IMPORT_QUEUE_NAME,
  IMPORT_STUCK_MINUTES,
  IMPORT_UNDO_STUCK_MINUTES,
} from '@repairos/contracts';
import {
  assertAppRole,
  createPrismaClient,
  describePool,
  dueStorageCleanup,
  finishStorageCleanup,
  type PrismaClient,
  type ImportSweepJob,
  purgeExpiredIdempotencyKeys,
  retryEarlyAccessEmails,
  retrySupportEmails,
  sweepStaleImports,
  sweepUnusedPasscodes,
  tenantDb,
} from '@repairos/db';
import { createStorageProvider, loadStorageConfig } from '@repairos/storage';
import { processStorageJob, scheduleStorageJobs, STORAGE_QUEUE } from './storage-jobs';
import { createEmailProvider, EMAIL_JOB_OPTIONS, EMAIL_QUEUE, type InviteEmailTracking, SEND_EMAIL_JOB, type SendEmailJobData } from '@repairos/email';
import { recordCronRun } from '@repairos/observability';
import { initNodeSentry } from '@repairos/observability/node';
import { Queue, Worker } from 'bullmq';
import { pino } from 'pino';
import { loadWorkerConfig } from './config';
import { processEmailJob } from './email-jobs';
import { processJob, QUEUE_DEFAULT, redisConnection } from './jobs';
import { INVENTORY_QUEUE, processInventoryJob, scheduleInventoryJobs } from './inventory-jobs';
import { MAINTENANCE_QUEUE, processMaintenanceJob, scheduleMaintenance } from './maintenance-jobs';
import { processSchedulerTick, processSendMessage, scheduleNotificationTicks } from './notification-jobs';
import { earlyAccessEmailRetryDeps, supportEmailRetryDeps } from './support-jobs';
import { loadMessagingConfig } from '@repairos/messaging';
import {
  createProviderRegistry,
  loadNotifyConfig,
  MESSAGE_SCHEDULER_QUEUE,
  MESSAGES_QUEUE,
  NotificationEngine,
  runLowStockDigests,
  runStockIntegrityCheck,
  type SendMessageJob,
} from '@repairos/notifications';
import { IMPORT_ROW_RETENTION_DAYS, WEBHOOK_EVENT_RETENTION_DAYS, UNMATCHED_INBOUND_RETENTION_DAYS } from '@repairos/contracts';

const logger = pino({ level: process.env.LOG_LEVEL ?? 'info', name: 'worker' });

async function main() {
  // Story §6.3: Sentry for queue consumers (a no-op without SENTRY_DSN; scrubbed, never job data).
  const obs = initNodeSentry({ service: 'worker' });
  // M2/D6/L5: refuses to start without NODE_ENV, and outside development/test without RESEND_API_KEY, EMAIL_FROM
  // and APP_DATABASE_URL.
  const config = loadWorkerConfig();
  const provider = createEmailProvider(config.email);
  const connection = redisConnection(config.redisUrl);

  // Delivery tracking writes invitations.emailStatus as the RLS-bound app role.
  let prisma: PrismaClient | null = null;
  if (config.appDatabaseUrl) {
    prisma = createPrismaClient(config.appDatabaseUrl);
    if (config.databasePool) logger.info(describePool(config.databasePool));
    await assertAppRole(prisma);
  } else {
    logger.warn('APP_DATABASE_URL is not set: invite email status will not be tracked (development/test only)');
  }

  const markInvite = async (track: InviteEmailTracking, status: 'SENT' | 'FAILED') => {
    if (!prisma) return;
    try {
      await tenantDb(prisma, { shopId: track.shopId }).client.invitation.updateMany({
        where: { id: track.invitationId, sendCount: track.sendCount },
        data: { emailStatus: status },
      });
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, 'could not update invite email status');
    }
  };

  const workers = [
    new Worker(QUEUE_DEFAULT, (job) => processJob(job, logger), { connection }),
    new Worker<SendEmailJobData>(EMAIL_QUEUE, (job) => processEmailJob(job, { provider, markInvite, logger }), { connection }),
  ];

  // Daily clean-ups (passcode sweep, expired idempotency keys) need the database.
  let maintenanceQueue: Queue | null = null;
  let importQueue: Queue<ImportSweepJob> | null = null;
  let messagesQueue: Queue<SendMessageJob> | null = null;
  let schedulerQueue: Queue | null = null;
  if (prisma) {
    const db = prisma;
    const supportRetry = config.supportEmail ? supportEmailRetryDeps(config.supportEmail, provider, logger) : null;
    if (!supportRetry) logger.warn('SUPPORT_EMAIL is not set: unsent support emails are not retried');
    const earlyAccessRetry = config.supportEmail ? earlyAccessEmailRetryDeps(config.supportEmail, provider, logger) : null;
    // Sprint 7 review S5: stuck import steps go back on the API's BullMQ `import` queue (its ImportWorker runs them).
    const imports = new Queue<ImportSweepJob>(IMPORT_QUEUE_NAME, { connection });
    importQueue = imports;
    maintenanceQueue = new Queue(MAINTENANCE_QUEUE, { connection });
    await scheduleMaintenance(maintenanceQueue);
    workers.push(
      new Worker(
        MAINTENANCE_QUEUE,
        async (job) => {
          const result = await processMaintenanceJob(job, {
            sweepPasscodes: () => sweepUnusedPasscodes(db),
            purgeIdempotencyKeys: () => purgeExpiredIdempotencyKeys(db, IDEMPOTENCY_WINDOW_MINUTES),
            purgeMessaging: async () => {
              const rows = await db.$queryRaw<{ n: number }[]>`SELECT app_purge_messaging(${WEBHOOK_EVENT_RETENTION_DAYS}::int, ${UNMATCHED_INBOUND_RETENTION_DAYS}::int) AS "n"`;
              return Number(rows[0]?.n ?? 0);
            },
            purgeImportRows: async () => {
              const rows = await db.$queryRaw<{ n: number }[]>`SELECT app_purge_import_batch_rows(${IMPORT_ROW_RETENTION_DAYS}::int) AS "n"`;
              return Number(rows[0]?.n ?? 0);
            },
            ...(supportRetry ? { retrySupportEmails: async () => (await retrySupportEmails(db, supportRetry)).sent } : {}),
            ...(earlyAccessRetry ? { retryEarlyAccessEmails: async () => (await retryEarlyAccessEmails(db, earlyAccessRetry)).sent } : {}),
            sweepStaleImports: async () => {
              const r = await sweepStaleImports(db, {
                activeMinutes: IMPORT_STUCK_MINUTES,
                undoMinutes: IMPORT_UNDO_STUCK_MINUTES,
                enqueue: async (job, jobId) => {
                  await imports.add(IMPORT_JOB_NAME, job, { ...IMPORT_JOB_OPTIONS, jobId });
                },
                logger: { warn: (obj, msg) => logger.warn(obj, msg) },
              });
              return r.requeued + r.resumed + r.restored;
            },
            logger,
          });
          // Sprint 7 PB5.1: heartbeat for GET /api/health (`cron: ok|stale`), same key as the Vercel daily cron.
          if (maintenanceQueue) {
            const client = await maintenanceQueue.client;
            await recordCronRun((k, v, ttl) => client.set(k, v, { EX: ttl }));
          }
          return result;
        },
        { connection },
      ),
    );

    // Sprint 3 B: customer notifications. The scheduler tick consumes the ticket-event outbox and advances due
    // messages; `messages` jobs hand one message to its provider (outbox in dev/test, Twilio/Resend in production).
    const notify = loadNotifyConfig();
    const engine = new NotificationEngine({
      prisma: db,
      config: notify,
      providers: createProviderRegistry({ messaging: loadMessagingConfig(), email: provider, keyring: notify.keyring, publicApiUrl: notify.publicApiUrl }),
      logger,
    });
    messagesQueue = new Queue<SendMessageJob>(MESSAGES_QUEUE, { connection });
    schedulerQueue = new Queue(MESSAGE_SCHEDULER_QUEUE, { connection });
    await scheduleNotificationTicks(schedulerQueue);
    const deps = { engine, prisma: db, messages: messagesQueue, logger };
    workers.push(
      new Worker(MESSAGE_SCHEDULER_QUEUE, (job) => processSchedulerTick(job, deps), { connection, concurrency: 1 }),
      new Worker<SendMessageJob>(MESSAGES_QUEUE, (job) => processSendMessage(job, deps), { connection, concurrency: 5 }),
    );
  } else {
    logger.warn('APP_DATABASE_URL is not set: daily maintenance jobs are not scheduled (development/test only)');
  }

  // Sprint 4: hourly low-stock digest (08:00 shop time, once per shop-local date) and the daily stock integrity check.
  let inventoryQueue: Queue | null = null;
  let digestEmailQueue: Queue<SendEmailJobData> | null = null;
  if (prisma) {
    const db = prisma;
    const notifyCfg = loadNotifyConfig();
    const appUrl = notifyCfg.appUrl;
    const billingProvider = notifyCfg.billingProvider;
    const emails = new Queue<SendEmailJobData>(EMAIL_QUEUE, { connection });
    digestEmailQueue = emails;
    inventoryQueue = new Queue(INVENTORY_QUEUE, { connection });
    await scheduleInventoryJobs(inventoryQueue);
    // The job id dedupes a digest per shop, local date and recipient (a retried run never queues it twice).
    const enqueue = async (message: SendEmailJobData['message'], meta: { shopId: string; dedupeKey: string }) => {
      await emails.add(SEND_EMAIL_JOB, { message, shopId: meta.shopId }, { ...EMAIL_JOB_OPTIONS, jobId: meta.dedupeKey });
    };
    workers.push(
      new Worker(
        INVENTORY_QUEUE,
        (job) =>
          processInventoryJob(job, {
            lowStockDigest: (now) =>
              runLowStockDigests(
                { prisma: db, appUrl, enqueue, logger, billingProvider },
                { now, mode: 'hourly' },
              ),
            stockIntegrityCheck: () => runStockIntegrityCheck({ prisma: db, logger }),
            logger,
          }),
        { connection, concurrency: 1 },
      ),
    );
  }

  // Sprint 3 A: daily object-storage clean-up (expired staged uploads, failed deletes, orphans).
  let storageQueue: Queue | null = null;
  if (prisma) {
    const db = prisma;
    const storage = createStorageProvider(loadStorageConfig(process.env));
    storageQueue = new Queue(STORAGE_QUEUE, { connection });
    await scheduleStorageJobs(storageQueue);
    workers.push(
      new Worker(
        STORAGE_QUEUE,
        (job) =>
          processStorageJob(job, {
            due: (batch) => dueStorageCleanup(db, batch),
            finish: (ids) => finishStorageCleanup(db, ids),
            deleteObject: (key) => storage.delete(key),
            logger,
          }),
        { connection },
      ),
    );
  }
  for (const w of workers) {
    w.on('ready', () => logger.info({ queue: w.name, provider: provider.name }, 'worker ready'));
    // Never log job.data: email jobs carry invite links.
    w.on('failed', (job, err) => {
      logger.error({ queue: w.name, jobId: job?.id, err: err.message }, 'job failed');
      obs.captureException(err, { tags: { queue: w.name, attempt: String(job?.attemptsMade ?? 0) } });
    });
  }

  async function shutdown(signal: string) {
    logger.info({ signal }, 'shutting down');
    await Promise.all(workers.map((w) => w.close()));
    await maintenanceQueue?.close();
    await importQueue?.close();
    await messagesQueue?.close();
    await schedulerQueue?.close();
    await storageQueue?.close();
    await inventoryQueue?.close();
    await digestEmailQueue?.close();
    await prisma?.$disconnect();
    await obs.flush(2000);
    process.exit(0);
  }
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  logger.fatal({ err: err instanceof Error ? err.message : String(err) }, 'worker failed to start');
  process.exit(1);
});
