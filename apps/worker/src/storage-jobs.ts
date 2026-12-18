import type { Job, Queue } from 'bullmq';
import { runStorageCleanup, type StorageCleanupDeps } from '@repairos/storage';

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

export type { StorageCleanupDeps } from '@repairos/storage';

/** Deletes every due file; returns how many rows were finished and how many deletes failed (kept for next time). */
export async function processStorageJob(job: Pick<Job, 'id' | 'name'>, deps: StorageCleanupDeps): Promise<{ deleted: number; failed: number }> {
  if (job.name !== STORAGE_JOBS.cleanup) throw new Error(`No processor for storage job "${job.name}"`);
  return runStorageCleanup(deps, String(job.id ?? 'storage-cleanup'));
}
