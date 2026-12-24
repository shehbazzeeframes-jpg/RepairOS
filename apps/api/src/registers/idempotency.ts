/**
 * Sprint 5 money-write idempotency (E29, R1) for the HTTP layer. Shared: the sales module may import these too.
 *
 * - `requireSalesKey(header)`: 400 IDEMPOTENCY_KEY_REQUIRED without a key, 400 VALIDATION_FAILED when it isn't a UUID.
 * - `runIdempotent(tx, ...)`: claims the key as the FIRST statement of the money transaction (lock level 0c), replays
 *   a completed key, refuses a key reused with another request (422 IDEMPOTENCY_KEY_REUSED), and stores the result id
 *   and the response's actor-neutral facts in the same transaction (so a failed request leaves no key behind). A replay
 *   RE-RENDERS the response for the current actor (`replay`): the first caller's view (an owner's costs and margins,
 *   expected cash) is never handed to someone else replaying the key.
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
  /** True when the key was already completed: nothing new was written and `body` was re-rendered by `replay`. */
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

export interface IdempotentWork<T> {
  status: number;
  body: T;
  /** The record the request created or changed; a replay re-renders it. */
  resultId?: string | null;
  /**
   * What is stored with the key (default `{}`): ONLY actor-neutral facts of the first response that can't be read back
   * from the records (change given, `emailQueued`, warning flags). Never the rendered body: it was shaped for the first
   * caller (cost and margin for an owner, tender details for `pos.sell`, expected cash for `reports.view`).
   */
  stored?: Record<string, unknown>;
}

/**
 * Re-renders a replayed response for the CURRENT actor from the stored result id and the stored actor-neutral facts.
 * Older keys stored the whole first body: `stored` is then that body, so read only the neutral fields from it.
 */
export type IdempotentReplay<T> = (resultId: string | null, stored: Record<string, unknown>) => Promise<T>;

export async function runIdempotent<T>(
  tx: ScopedTx,
  ctx: IdempotencyContext,
  work: () => Promise<IdempotentWork<T>>,
  replay: IdempotentReplay<T>,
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
    const stored = (claim.response.body ?? {}) as Record<string, unknown>;
    return { replayed: true, status: claim.response.status, body: await replay(claim.resultId, stored), resultId: claim.resultId };
  }
  const out = await work();
  await completeSalesIdempotencyKey(tx, claim.id, { status: out.status, body: out.stored ?? {} }, out.resultId ?? null);
  return { replayed: false, status: out.status, body: out.body, resultId: out.resultId ?? null };
}
