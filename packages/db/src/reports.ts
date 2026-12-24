import { Prisma } from '@prisma/client';
import type { ScopedTx, TenantDb } from './tenant';

/**
 * Sprint 6 report transaction (story §8.2–§8.3, F12). Every report runs in ONE read-only REPEATABLE READ transaction
 * of the shop (RLS context set first, like every scoped transaction), so all of a report's statements (rows, totals,
 * the CSV totals row) read the same snapshot and add up. A `statement_timeout` bounds each statement; a timeout
 * surfaces as `ReportTimeoutError` (the API answers 503 REPORT_TIMEOUT and logs `ALERT report-timeout key=…`).
 * Reports take no locks.
 */

/** Same values as contracts REPORT_STATEMENT_TIMEOUT_MS / EXPORT_STATEMENT_TIMEOUT_MS. */
export const REPORT_TX_STATEMENT_TIMEOUT_MS = 10_000;
export const EXPORT_TX_STATEMENT_TIMEOUT_MS = 30_000;

export class ReportTimeoutError extends Error {
  constructor(public readonly statementTimeoutMs: number, cause?: unknown) {
    super(`Report statement exceeded ${statementTimeoutMs} ms`);
    this.name = 'ReportTimeoutError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** Postgres 57014 (query_canceled, e.g. statement_timeout), however Prisma wraps it. */
export function isStatementTimeout(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  if (e.code === '57014' || e.meta?.code === '57014') return true;
  return typeof e.message === 'string' && /canceling statement due to statement timeout|57014/.test(e.message);
}

export interface ReportTxOptions {
  /** Per statement (default 10 s; CSV exports 30 s). */
  statementTimeoutMs?: number;
  /**
   * Whole-transaction budget of the Prisma interactive transaction (default: 3 statements' worth + 5 s). CSV streams
   * that page through rows pass a larger value.
   */
  transactionTimeoutMs?: number;
}

/**
 * Runs `fn` in a read-only snapshot of the shop: `READ ONLY`, `REPEATABLE READ`, `statement_timeout` (SET LOCAL, so it
 * ends with the transaction). Not retried (read-only snapshots don't hit serialization failures; a timeout is final).
 *
 *   const data = await reportTx(tenantDb(prisma, actor), async (tx) => tx.$queryRaw`...`);
 */
export async function reportTx<T>(db: TenantDb, fn: (tx: ScopedTx) => Promise<T>, opts: ReportTxOptions = {}): Promise<T> {
  const statementTimeoutMs = opts.statementTimeoutMs ?? REPORT_TX_STATEMENT_TIMEOUT_MS;
  const timeout = opts.transactionTimeoutMs ?? statementTimeoutMs * 3 + 5_000;
  try {
    return await db.tx(
      async (tx) => {
        // The shop context (set_config) is already the first statement; READ ONLY may still be set after it.
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
        await tx.$executeRaw(Prisma.sql`SELECT set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`);
        return fn(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout, maxWait: 5_000 },
    );
  } catch (err) {
    if (isStatementTimeout(err)) throw new ReportTimeoutError(statementTimeoutMs, err);
    throw err;
  }
}
