import type { PrismaClient } from '@prisma/client';
import { tenantDb } from './tenant';
import type { RawSqlTx } from './tickets';

/**
 * Sprint 7 code review S5: the stuck-import sweeper (daily in apps/worker `import-sweep` and in the API's daily /
 * hourly cron). A batch is stuck when its status is active but it has not changed for a while: the job was never
 * enqueued (a queue error after the commit), or every delivery was killed by the function time limit.
 *
 *  - QUEUED / RUNNING, unchanged for `activeMinutes`: the run job is sent again (`REQUEUED`). Chunks are idempotent
 *    (each applied row drops its payload) and guarded by a per-batch advisory lock, so a duplicate is harmless.
 *  - UNDOING, unchanged for `undoMinutes`, before any delete (`undoStartedAt` null): put back to its completed status
 *    with `lastError` (`UNDO_RESTORED`; nothing was deleted, the owner can try again).
 *  - UNDOING after deletes started: the undo job is sent again (`UNDO_RESUMED`); undo continues with the next chunk.
 *
 * `app_stale_import_batches` (SECURITY DEFINER, app role without a shop context) lists ids only; each batch is then
 * locked and re-checked inside its own shop's tenant transaction (RLS applies). Jobs are sent after that commits.
 * Each action is audited as `import.recovered` (actor System, counts and ids only).
 */

export type ImportSweepAction = 'REQUEUED' | 'UNDO_RESUMED' | 'UNDO_RESTORED';

export interface ImportSweepJob {
  shopId: string;
  batchId: string;
  op: 'run' | 'undo';
}

export interface ImportSweepDeps {
  /** QUEUED / RUNNING older than this (contracts IMPORT_STUCK_MINUTES). */
  activeMinutes: number;
  /** UNDOING older than this (contracts IMPORT_UNDO_STUCK_MINUTES). */
  undoMinutes: number;
  /** At most this many batches per run (1..500, default 100). */
  limit?: number;
  /** Sends one import step (Vercel Queue / BullMQ `import`); a fresh idempotency key per sweep. */
  enqueue: (job: ImportSweepJob, idempotencyKey: string) => Promise<void>;
  now?: () => Date;
  logger?: { warn: (obj: object, msg?: string) => void };
}

/** Text stored in `lastError` when a stuck undo is put back (shown on the batch page). */
export const IMPORT_UNDO_RESTORED_MESSAGE = 'Undo did not start. Nothing was deleted; you can try again.';

export async function dueStaleImports(db: RawSqlTx, d: Pick<ImportSweepDeps, 'activeMinutes' | 'undoMinutes' | 'limit'>) {
  return db.$queryRaw<{ id: string; shopId: string; status: string; undoStarted: boolean }[]>`
    SELECT "id", "shopId", "status", "undoStarted" FROM app_stale_import_batches(${d.activeMinutes}::int, ${d.undoMinutes}::int, ${d.limit ?? 100}::int)`;
}

/** Completed status a batch returns to when its undo is put back. */
export const completedStatusOf = (errorCount: number) => (errorCount > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED');

export async function sweepStaleImports(
  db: PrismaClient,
  deps: ImportSweepDeps,
): Promise<{ due: number; requeued: number; resumed: number; restored: number; failed: number }> {
  const now = deps.now?.() ?? new Date();
  const due = await dueStaleImports(db, deps);
  const out = { due: due.length, requeued: 0, resumed: 0, restored: 0, failed: 0 };
  for (const { id, shopId } of due) {
    try {
      const shop = tenantDb(db, { shopId, userId: null });
      const acted = await shop.tx(async (tx) => {
        const [b] = await tx.$queryRaw<{ status: string; kind: string; updatedAt: Date; undoStartedAt: Date | null; errorCount: number }[]>`
          SELECT "status", "kind", "updatedAt", "undoStartedAt", "errorCount" FROM "import_batches"
           WHERE "id" = ${id} AND "shopId" = app_current_shop_id() FOR UPDATE`;
        if (!b) return null;
        const age = now.getTime() - b.updatedAt.getTime();
        let action: ImportSweepAction;
        if ((b.status === 'QUEUED' || b.status === 'RUNNING') && age >= deps.activeMinutes * 60_000) {
          action = 'REQUEUED';
          await tx.importBatch.update({ where: { id }, data: { updatedAt: now } });
        } else if (b.status === 'UNDOING' && age >= deps.undoMinutes * 60_000) {
          if (b.undoStartedAt) {
            action = 'UNDO_RESUMED';
            await tx.importBatch.update({ where: { id }, data: { updatedAt: now } });
          } else {
            action = 'UNDO_RESTORED';
            await tx.importBatch.update({
              where: { id },
              data: { status: completedStatusOf(Number(b.errorCount)), undoneByUserId: null, lastError: IMPORT_UNDO_RESTORED_MESSAGE, version: { increment: 1 } },
            });
          }
        } else {
          return null; // Moved since it was listed.
        }
        await tx.auditLog.create({
          data: {
            shopId,
            actorUserId: null,
            action: 'import.recovered',
            entityType: 'Shop',
            entityId: shopId,
            after: { batchId: id, kind: b.kind === 'CUSTOMERS' ? 'customers' : 'tickets', status: b.status, action },
          },
        });
        return action;
      });
      if (!acted) continue;
      if (acted === 'UNDO_RESTORED') {
        out.restored++;
        continue;
      }
      await deps.enqueue({ shopId, batchId: id, op: acted === 'REQUEUED' ? 'run' : 'undo' }, `import-sweep-${id}-${now.getTime()}`);
      if (acted === 'REQUEUED') out.requeued++;
      else out.resumed++;
    } catch (err) {
      out.failed++;
      deps.logger?.warn({ importBatchId: id, err: err instanceof Error ? err.message : String(err) }, 'ALERT import-sweep-failed');
    }
  }
  return out;
}
