import type { RawSqlTx } from './tickets';

/**
 * Sprint 3 A: object-storage clean-up (migration `20261210090000_sprint3_pricing_attachments_print`).
 *
 * The API writes a `storage_cleanup` row BEFORE it stores a file (reason ORPHAN_GUARD, due in 24 h) and deletes it in
 * the transaction that records the file, so a file whose database commit failed is still deleted later. Tombstoned
 * attachments get a DELETE row (due now) in the same transaction; the API deletes their files after commit and the
 * worker retries what is left. Expired staged uploads are moved into the table by `app_due_storage_cleanup`.
 */

/** Rows written before a file is stored are due after this long (a request never takes this long). */
export const ORPHAN_GUARD_HOURS = 24;

export interface DueStorageCleanup {
  id: string;
  shopId: string;
  key: string;
}

/**
 * Due clean-up rows of EVERY shop (worker, app role without a shop context; SECURITY DEFINER), after moving expired
 * staged uploads into the table. Delete each key from storage, then call `finishStorageCleanup` with the handled ids.
 */
export async function dueStorageCleanup(db: RawSqlTx, limit = 500): Promise<DueStorageCleanup[]> {
  return db.$queryRaw<DueStorageCleanup[]>`SELECT "id", "shopId", "key" FROM app_due_storage_cleanup(${limit}::int)`;
}

/** Deletes handled (due) clean-up rows; returns how many. */
export async function finishStorageCleanup(db: RawSqlTx, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const [row] = await db.$queryRaw<{ n: number }[]>`SELECT app_finish_storage_cleanup(${[...ids]}::text[]) AS n`;
  return Number(row?.n ?? 0);
}

/**
 * Points Settings → Tickets "When a quote is sent / approved, move to" at the shop's seeded Awaiting approval / In
 * repair statuses when unset (idempotent; call after `ensureTicketDefaults` in the shop's transaction).
 */
export async function ensureQuoteDefaults(tx: RawSqlTx, shopId: string): Promise<void> {
  await tx.$executeRaw`SELECT app_ensure_quote_defaults(${shopId})`;
}
