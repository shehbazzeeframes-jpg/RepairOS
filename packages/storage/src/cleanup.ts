/**
 * Daily object-storage clean-up (Sprint 3 A): expired staged uploads, files of tombstoned attachments whose
 * after-commit delete failed, and orphans. Rows come from `app_due_storage_cleanup` (SECURITY DEFINER, every shop, keys
 * only); a row is finished only after its file is gone, so a storage outage just retries the next day. Shared by
 * apps/worker (BullMQ) and the API's daily Vercel Cron route.
 */
export interface StorageCleanupDeps {
  /** `dueStorageCleanup(appRoleClient, batch)` from @repairos/db. */
  due: (batch: number) => Promise<{ id: string; shopId: string; key: string }[]>;
  /** `finishStorageCleanup(appRoleClient, ids)` from @repairos/db. */
  finish: (ids: string[]) => Promise<number>;
  /** StorageProvider.delete (idempotent: a missing object is fine). */
  deleteObject: (key: string) => Promise<void>;
  logger: { info: (obj: object, msg?: string) => void; warn: (obj: object, msg?: string) => void };
  batchSize?: number;
  /** Safety stop for one run. */
  maxBatches?: number;
}

/** Deletes every due file; returns how many rows were finished and how many deletes failed (kept for next time). */
export async function runStorageCleanup(deps: StorageCleanupDeps, runId = 'storage-cleanup'): Promise<{ deleted: number; failed: number }> {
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
        deps.logger.warn({ jobId: runId, err: err instanceof Error ? err.message : String(err) }, 'storage delete failed (retried next run)');
      }
    }
    deleted += await deps.finish(done);
    if (all.length < want) break;
  }
  deps.logger.info({ jobId: runId, job: 'storage-cleanup', deleted, failed }, 'storage clean-up done');
  return { deleted, failed };
}
