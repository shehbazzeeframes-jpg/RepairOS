import type { Job, Queue } from 'bullmq';
import type { Logger } from 'pino';

/** Queue for the daily clean-ups (no job data; every job acts on all shops through a SECURITY DEFINER function). */
export const MAINTENANCE_QUEUE = 'maintenance';

export const MAINTENANCE_JOBS = {
  /** Code review H1 backstop: delete passcodes no open ticket needs (shops with the setting on). */
  passcodeSweep: 'passcode-sweep',
  /** Backlog: delete `ticket_idempotency_keys` rows older than IDEMPOTENCY_WINDOW_MINUTES. */
  idempotencyKeyPurge: 'idempotency-key-purge',
  /** Sprint 3 B: webhook idempotency rows > 30 days and unmatched inbound messages > 90 days (`webhook-event-purge`). */
  webhookEventPurge: 'webhook-event-purge',
  /** Sprint 7 (§3.6): import batch rows 7 days after their batch finished (`app_purge_import_batch_rows`). */
  importRowPurge: 'import-row-purge',
  /** Sprint 7 (CS1): support-inbox emails that were not sent, bounded attempts (`retrySupportEmails`). */
  supportEmailRetry: 'support-email-retry',
  /** Sprint 7 review: early-access emails that were not sent, bounded attempts (`retryEarlyAccessEmails`). */
  earlyAccessEmailRetry: 'early-access-email-retry',
  /** Sprint 7 review S5: stuck import batches re-enqueued / put back (`sweepStaleImports`). */
  importSweep: 'import-sweep',
} as const;
export type MaintenanceJobName = (typeof MAINTENANCE_JOBS)[keyof typeof MAINTENANCE_JOBS];

/**
 * Daily, at quiet hours (UTC). Registered with `upsertJobScheduler`, so restarts and several worker instances keep
 * exactly one schedule per id.
 */
export const MAINTENANCE_SCHEDULES: readonly { id: string; name: MaintenanceJobName; pattern: string }[] = [
  { id: 'daily-passcode-sweep', name: MAINTENANCE_JOBS.passcodeSweep, pattern: '17 3 * * *' },
  { id: 'daily-idempotency-key-purge', name: MAINTENANCE_JOBS.idempotencyKeyPurge, pattern: '43 3 * * *' },
  { id: 'daily-webhook-event-purge', name: MAINTENANCE_JOBS.webhookEventPurge, pattern: '51 3 * * *' },
  { id: 'daily-import-row-purge', name: MAINTENANCE_JOBS.importRowPurge, pattern: '57 3 * * *' },
  { id: 'daily-support-email-retry', name: MAINTENANCE_JOBS.supportEmailRetry, pattern: '7 4 * * *' },
  { id: 'daily-early-access-email-retry', name: MAINTENANCE_JOBS.earlyAccessEmailRetry, pattern: '13 4 * * *' },
  { id: 'daily-import-sweep', name: MAINTENANCE_JOBS.importSweep, pattern: '23 4 * * *' },
];

export async function scheduleMaintenance(queue: Pick<Queue, 'upsertJobScheduler'>): Promise<void> {
  for (const s of MAINTENANCE_SCHEDULES) {
    await queue.upsertJobScheduler(s.id, { pattern: s.pattern, tz: 'UTC' }, { name: s.name, data: {}, opts: { removeOnComplete: 50, removeOnFail: 50 } });
  }
}

export interface MaintenanceDeps {
  /** `sweepUnusedPasscodes(appRoleClient)` from @repairos/db. */
  sweepPasscodes: () => Promise<number>;
  /** `purgeExpiredIdempotencyKeys(appRoleClient, IDEMPOTENCY_WINDOW_MINUTES)` from @repairos/db. */
  purgeIdempotencyKeys: () => Promise<number>;
  /** `app_purge_messaging(30, 90)`; optional so older callers keep working. */
  purgeMessaging?: () => Promise<number>;
  /** Sprint 7: `app_purge_import_batch_rows(7)`; optional so older callers keep working. */
  purgeImportRows?: () => Promise<number>;
  /** Sprint 7: `retrySupportEmails(...)`, resolves to the number sent; optional (unset without SUPPORT_EMAIL). */
  retrySupportEmails?: () => Promise<number>;
  /** Sprint 7 review: `retryEarlyAccessEmails(...)`, resolves to the number sent; optional (unset without SUPPORT_EMAIL). */
  retryEarlyAccessEmails?: () => Promise<number>;
  /** Sprint 7 review S5: `sweepStaleImports(...)`, resolves to the number of batches acted on; optional. */
  sweepStaleImports?: () => Promise<number>;
  logger: Pick<Logger, 'info'>;
}

/**
 * Runs one maintenance job; returns the number of rows changed (`deleted`; for the email retries, the emails sent;
 * for the import sweep, the batches re-enqueued or put back). Unknown names throw (BullMQ marks the job failed).
 */
export async function processMaintenanceJob(job: Pick<Job, 'id' | 'name'>, deps: MaintenanceDeps): Promise<{ deleted: number }> {
  let deleted: number;
  switch (job.name) {
    case MAINTENANCE_JOBS.passcodeSweep:
      deleted = await deps.sweepPasscodes();
      break;
    case MAINTENANCE_JOBS.idempotencyKeyPurge:
      deleted = await deps.purgeIdempotencyKeys();
      break;
    case MAINTENANCE_JOBS.webhookEventPurge:
      deleted = deps.purgeMessaging ? await deps.purgeMessaging() : 0;
      break;
    case MAINTENANCE_JOBS.importRowPurge:
      deleted = deps.purgeImportRows ? await deps.purgeImportRows() : 0;
      break;
    case MAINTENANCE_JOBS.supportEmailRetry:
      deleted = deps.retrySupportEmails ? await deps.retrySupportEmails() : 0;
      break;
    case MAINTENANCE_JOBS.earlyAccessEmailRetry:
      deleted = deps.retryEarlyAccessEmails ? await deps.retryEarlyAccessEmails() : 0;
      break;
    case MAINTENANCE_JOBS.importSweep:
      deleted = deps.sweepStaleImports ? await deps.sweepStaleImports() : 0;
      break;
    default:
      throw new Error(`No processor for maintenance job "${job.name}"`);
  }
  deps.logger.info({ jobId: job.id, job: job.name, deleted }, 'maintenance done');
  return { deleted };
}
