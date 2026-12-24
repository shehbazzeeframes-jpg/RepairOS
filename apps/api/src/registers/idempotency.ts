/**
 * Sprint 5 money-write idempotency (E29, R1) for the HTTP layer. Shared: the sales module may import these too.
 *
 * - `requireSalesKey(header)`: 400 IDEMPOTENCY_KEY_REQUIRED without a key, 400 VALIDATION_FAILED when it isn't a UUID.
 * - `runIdempotent(tx, ...)`: claims the key as the FIRST statement of the money transaction (lock level 0c), replays
 *   a completed key, refuses a key reused with another request (422 IDEMPOTENCY_KEY_REUSED), and stores the response
 *   of new work in the same transaction (so a failed request leaves no key behind).
 */
import { SalesIdempotencyKey, type SalesIdempotencyScope } from '@repairos/contracts';
import {
  claimSalesIdempotencyKey,
  completeSalesIdempotencyKey,
  salesRequestHash,
  type ScopedTx,
} from '@repairos/db';
import { apiError, validationFailed } from '../common/errors';

export function requireSalesKey(header: string | undefined): string {
  if (header === undefined || header.trim() === '') throw apiError('IDEMPOTENCY_KEY_REQUIRED');
  const parsed = SalesIdempotencyKey.safeParse(header.trim());
  if (!parsed.success)
    throw validationFailed([{ path: ['Idempotency-Key'], message: 'Use a UUID' }]);
  return parsed.data.toLowerCase();
}

export interface IdempotentResult<T> {
  /** True when the key was already completed: `body` is the stored first response, nothing new was written. */
  replayed: boolean;
  status: number;
  body: T;
  resultId: string | null;
}

export interface IdempotencyContext {
  shopId: string;
  userId: string;
  scope: SalesIdempotencyScope;
  key: string;
  /** What identifies the request: path ids + the parsed body (hashed canonically). */
  request: unknown;
}

export async function runIdempotent<T>(
  tx: ScopedTx,
  ctx: IdempotencyContext,
  work: () => Promise<{ status: number; body: T; resultId?: string | null }>,
): Promise<IdempotentResult<T>> {
  const claim = await claimSalesIdempotencyKey(tx, {
    shopId: ctx.shopId,
    userId: ctx.userId,
    scope: ctx.scope,
    key: ctx.key,
    requestHash: salesRequestHash(ctx.request),
  });
  if (claim.kind === 'mismatch') throw apiError('IDEMPOTENCY_KEY_REUSED');
  if (claim.kind === 'replay') {
    return {
      replayed: true,
      status: claim.response.status,
      body: claim.response.body as T,
      resultId: claim.resultId,
    };
  }
  const out = await work();
  await completeSalesIdempotencyKey(
    tx,
    claim.id,
    { status: out.status, body: out.body },
    out.resultId ?? null,
  );
  return { replayed: false, status: out.status, body: out.body, resultId: out.resultId ?? null };
}
