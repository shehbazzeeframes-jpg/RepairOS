/**
 * Purchasing locks and the Idempotency-Key claim (packages/db/README.md "Sprint 4 lock order additions"; story lock
 * order). Exclusive locks of levels 4c–4f are in ../repair/locks; these are the shared / multi-row variants purchasing
 * needs, kept here so the shared file stays untouched:
 *
 *   0b stock_idempotency_keys (insert, first) → 4c suppliers FOR SHARE (a PO points at them) → 4d purchase_orders
 *   FOR NO KEY UPDATE (sorted) → 4e purchase_order_lines FOR UPDATE (sorted) → 4f products FOR SHARE (a line points at
 *   them) or FOR NO KEY UPDATE (tracking / preferred supplier / stock helper) → 4g stock_levels (helper) → 6b
 *   shop_inventory_settings (PO number, last).
 */
import { IDEMPOTENCY_WINDOW_MINUTES } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { apiError, validationFailed } from '../common/errors';

const sortedIds = (ids: Iterable<string | null | undefined>): string[] =>
  [...new Set([...ids].filter((x): x is string => typeof x === 'string' && x.length > 0))].sort();

/** Level 4c, shared: the suppliers a PO is created for / moved to (supplier archive takes FOR UPDATE and waits). */
export async function shareSuppliers(tx: ScopedTx, supplierIds: Iterable<string>): Promise<void> {
  const ids = sortedIds(supplierIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "suppliers" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR SHARE`;
}

/** Level 4d for several POs (create-from-low-stock adding to drafts), one statement, sorted. */
export async function lockPurchaseOrders(tx: ScopedTx, poIds: Iterable<string>): Promise<void> {
  const ids = sortedIds(poIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "purchase_orders" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE`;
}

/** Level 4e for the lines of several POs, sorted. */
export async function lockLinesOf(tx: ScopedTx, poIds: Iterable<string>): Promise<void> {
  const ids = sortedIds(poIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "purchase_order_lines" WHERE "purchaseOrderId" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

/**
 * Level 4f, shared: products a new PO line points at. A concurrent product archive (which must refuse while an
 * unreceived line exists, PD2.5) waits for this transaction and then sees the line.
 */
export async function shareProducts(tx: ScopedTx, productIds: Iterable<string>): Promise<void> {
  const ids = sortedIds(productIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "products" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR SHARE`;
}

export type StockKeyScope = 'po.receipt' | 'po.from_low_stock';

/** Idempotency-Key header: 8–128 URL-safe characters (a UUID per dialog, C26). */
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

export function checkIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined || key === '') return undefined;
  if (!KEY_PATTERN.test(key)) throw validationFailed([{ path: ['Idempotency-Key'], message: 'Use a UUID' }]);
  return key;
}

/**
 * Level 0b, the FIRST statement of the write: claims (shop, user, scope, key). A concurrent request with the same key
 * waits on the unique index, then sees the committed row. Returns the earlier `resultId` for a repeat, or null when
 * this request owns the key (set it with `finishIdempotencyKey` before commit). A row older than the window is
 * replaced (Sprint 2 rule).
 */
export async function claimIdempotencyKey(tx: ScopedTx, actor: Actor, scope: StockKeyScope, key: string, now = new Date()): Promise<string | null> {
  const windowStart = new Date(now.getTime() - IDEMPOTENCY_WINDOW_MINUTES * 60_000);
  await tx.stockIdempotencyKey.deleteMany({ where: { userId: actor.userId, scope, key, createdAt: { lt: windowStart } } });
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "stock_idempotency_keys" ("id", "shopId", "userId", "scope", "key")
    VALUES (gen_random_uuid()::text, ${actor.shopId}, ${actor.userId}, ${scope}, ${key})
    ON CONFLICT ("shopId", "userId", "scope", "key") DO NOTHING RETURNING "id"`;
  if (inserted.length > 0) return null;
  const prior = await tx.stockIdempotencyKey.findFirst({ where: { userId: actor.userId, scope, key } });
  if (!prior?.resultId) throw apiError('CONFLICT', undefined, 'This request is already being processed.');
  return prior.resultId;
}

export async function finishIdempotencyKey(tx: ScopedTx, actor: Actor, scope: StockKeyScope, key: string, resultId: string): Promise<void> {
  await tx.stockIdempotencyKey.updateMany({ where: { userId: actor.userId, scope, key }, data: { resultId } });
}
