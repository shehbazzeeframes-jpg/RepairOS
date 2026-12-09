import type { Job, Queue } from 'bullmq';
import type { Logger } from 'pino';

/**
 * Sprint 3 A daily object-storage clean-up (separate from the messaging jobs): expired staged uploads (check-in
 * photos and signatures never claimed within 24 h), files of tombstoned attachments whose after-commit delete failed,
 * and orphans (files stored for a request whose database transaction never committed; guarded for 24 h). The rows
 * come from `app_due_storage_cleanup` (SECURITY DEFINER, every shop, keys only); a row is finished only after its
 * file is gone, so a storage outage just retries the next day.
 */
export const STORAGE_QUEUE = 'storage-maintenance';
export const STORAGE_JOBS = { cleanup: 'storage-cleanup' } as const;
export const STORAGE_SCHEDULES = [{ id: 'daily-storage-cleanup', name: STORAGE_JOBS.cleanup, pattern: '29 4 * * *' }] as const;

export async function scheduleStorageJobs(queue: Pick<Queue, 'upsertJobScheduler'>): Promise<void> {
  for (const s of STORAGE_SCHEDULES) {
    await queue.upsertJobScheduler(s.id, { pattern: s.pattern, tz: 'UTC' }, { name: s.name, data: {}, opts: { removeOnComplete: 50, removeOnFail: 50 } });
  }
}

export interface StorageCleanupDeps {
  /** `dueStorageCleanup(appRoleClient, batch)` from @repairos/db. */
  due: (batch: number) => Promise<{ id: string; shopId: string; key: string }[]>;
  /** `finishStorageCleanup(appRoleClient, ids)` from @repairos/db. */
  finish: (ids: string[]) => Promise<number>;
  /** StorageProvider.delete (idempotent: a missing object is fine). */
  deleteObject: (key: string) => Promise<void>;
  logger: Pick<Logger, 'info' | 'warn'>;
  batchSize?: number;
  /** Safety stop for one run. */
  maxBatches?: number;
}

/** Deletes every due file; returns how many rows were finished and how many deletes failed (kept for next time). */
export async function processStorageJob(job: Pick<Job, 'id' | 'name'>, deps: StorageCleanupDeps): Promise<{ deleted: number; failed: number }> {
  if (job.name !== STORAGE_JOBS.cleanup) throw new Error(`No processor for storage job "${job.name}"`);
  const batch = deps.batchSize ?? 500;
  let deleted = 0;
  let failed = 0;
  const failedIds = new Set<string>();
  for (let i = 0; i < (deps.maxBatches ?? 50); i++) {
    // Rows that failed earlier in this run stay due (retried next run): ask for that many more so they never hide
    // the rest of the queue.
    const want = batch + failedIds.size;
    const all = await deps.due(want);
    const rows = all.filter((r) => !failedIds.has(r.id));
    if (rows.length === 0) break;
    const done: string[] = [];
    for (const r of rows) {
      // Keys always start with the row's shop prefix; anything else is never touched.
      if (!r.key.startsWith(`shops/${r.shopId}/`)) {
        failedIds.add(r.id);
        failed++;
        continue;
      }
      try {
        await deps.deleteObject(r.key);
        done.push(r.id);
      } catch (err) {
        failedIds.add(r.id);
        failed++;
        deps.logger.warn({ jobId: job.id, err: err instanceof Error ? err.message : String(err) }, 'storage delete failed (retried next run)');
      }
    }
    deleted += await deps.finish(done);
    if (all.length < want) break;
  }
  deps.logger.info({ jobId: job.id, job: job.name, deleted, failed }, 'storage clean-up done');
  return { deleted, failed };
}
