import type { Job, Queue } from 'bullmq';
import type { InventoryJobsLogger, LowStockDigestRunResult, StockIntegrityRunResult } from '@repairos/notifications';

/**
 * Sprint 4 inventory queue (story §9 LS3, C31/C32, R2; SL2). Jobs carry no data: each walks every shop through
 * SECURITY DEFINER functions and works per shop through the RLS-scoped client (`@repairos/notifications`
 * `runLowStockDigests` / `runStockIntegrityCheck`, shared with the API's daily cron).
 */
export const INVENTORY_QUEUE = 'inventory';

export const INVENTORY_JOBS = {
  /** Hourly: sends a shop its digest on the first run at or after 08:00 shop time (once per shop-local date). */
  lowStockDigest: 'low-stock-digest',
  /** Daily: Σ movements = on-hand check; mismatches are logged (`ALERT stock-integrity-mismatch`) and audited. */
  stockIntegrityCheck: 'stock-integrity-check',
} as const;
export type InventoryJobName = (typeof INVENTORY_JOBS)[keyof typeof INVENTORY_JOBS];

/**
 * UTC patterns (shop time zones are handled by `digestDecision`): the digest runs hourly a few minutes past the hour,
 * so a shop at a :30/:45 offset gets it at the latest 59 minutes after its 08:00.
 */
export const INVENTORY_SCHEDULES: readonly { id: string; name: InventoryJobName; pattern: string }[] = [
  { id: 'hourly-low-stock-digest', name: INVENTORY_JOBS.lowStockDigest, pattern: '7 * * * *' },
  { id: 'daily-stock-integrity-check', name: INVENTORY_JOBS.stockIntegrityCheck, pattern: '29 3 * * *' },
];

export async function scheduleInventoryJobs(queue: Pick<Queue, 'upsertJobScheduler'>): Promise<void> {
  for (const s of INVENTORY_SCHEDULES) {
    await queue.upsertJobScheduler(s.id, { pattern: s.pattern, tz: 'UTC' }, { name: s.name, data: {}, opts: { removeOnComplete: 50, removeOnFail: 50 } });
  }
}

export interface InventoryJobDeps {
  /** `runLowStockDigests(deps, { mode: 'hourly', now })`. */
  lowStockDigest: (now: Date) => Promise<LowStockDigestRunResult>;
  /** `runStockIntegrityCheck(deps)`. */
  stockIntegrityCheck: () => Promise<StockIntegrityRunResult>;
  logger: Pick<InventoryJobsLogger, 'info'>;
  now?: () => Date;
}

/** Runs one inventory job. Unknown names throw (BullMQ marks the job failed). Logs counts only. */
export async function processInventoryJob(job: Pick<Job, 'id' | 'name'>, deps: InventoryJobDeps): Promise<LowStockDigestRunResult | StockIntegrityRunResult> {
  let out: LowStockDigestRunResult | StockIntegrityRunResult;
  switch (job.name) {
    case INVENTORY_JOBS.lowStockDigest:
      out = await deps.lowStockDigest(deps.now?.() ?? new Date());
      break;
    case INVENTORY_JOBS.stockIntegrityCheck:
      out = await deps.stockIntegrityCheck();
      break;
    default:
      throw new Error(`No processor for inventory job "${job.name}"`);
  }
  deps.logger.info({ jobId: job.id, job: job.name, ...out }, 'inventory job done');
  return out;
}
