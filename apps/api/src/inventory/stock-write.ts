/**
 * Shared pieces of Sprint 4 stock writes: the stock Idempotency-Key (C26, lock level 0b), Settings → Inventory reads,
 * automatic tracking-on, and the mapping of @repairos/db stock errors to API errors.
 */
import { IDEMPOTENCY_WINDOW_MINUTES, type InsufficientStockDetail } from '@repairos/contracts';
import { InsufficientStockError, type ScopedTx, StockProductError, TxRetryError } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { apiError, validationFailed } from '../common/errors';
import { lockProducts } from '../repair/locks';

/** Every stock Idempotency-Key scope (one table, `stock_idempotency_keys`; key unique per shop, user and scope). */
export type StockKeyScope = 'stock.adjust' | 'stock.receive' | 'product.create' | 'po.receipt' | 'po.from_low_stock';

/** Idempotency-Key header: a UUID per dialog (C26), or any 8–128 URL-safe characters (a UUID matches this too). */
const KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** Review S4-8: the one header check of every stock write (inventory and purchasing). Empty = no key. */
export function checkIdempotencyKey(key: string | undefined): string | undefined {
  if (key === undefined || key === '') return undefined;
  if (!KEY_PATTERN.test(key)) throw validationFailed([{ path: ['Idempotency-Key'], message: 'Use a UUID' }]);
  return key;
}

/**
 * Level 0b, first statement of the write: claims (shop, user, scope, key). Returns `null` when this request owns it
 * (go on and call `finishIdempotencyKey`), or the earlier request's result id (a repeat: answer with that result). A
 * concurrent request with the same key waits on the unique index and then sees the committed row. A row older than
 * `IDEMPOTENCY_WINDOW_MINUTES` is replaced (Sprint 2 rule). Both times come from the one JS clock (`now`), so the
 * TIMESTAMP(3) rounding of `CURRENT_TIMESTAMP` cannot make a fresh row look old or new.
 */
export async function claimIdempotencyKey(tx: ScopedTx, actor: Actor, scope: StockKeyScope, key: string | undefined, now = new Date()): Promise<string | null> {
  if (!key) return null;
  const windowStart = new Date(now.getTime() - IDEMPOTENCY_WINDOW_MINUTES * 60_000);
  await tx.stockIdempotencyKey.deleteMany({ where: { userId: actor.userId, scope, key, createdAt: { lt: windowStart } } });
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "stock_idempotency_keys" ("id", "shopId", "userId", "scope", "key", "createdAt")
    VALUES (gen_random_uuid()::text, ${actor.shopId}, ${actor.userId}, ${scope}, ${key}, ${now.toISOString()}::timestamp)
    ON CONFLICT ("shopId", "userId", "scope", "key") DO NOTHING RETURNING "id"`;
  if (inserted.length > 0) return null;
  const prior = await tx.stockIdempotencyKey.findFirst({ where: { userId: actor.userId, scope, key }, select: { resultId: true } });
  if (!prior?.resultId) throw apiError('CONFLICT', undefined, 'This change is already being saved.');
  return prior.resultId;
}

export async function finishIdempotencyKey(tx: ScopedTx, actor: Actor, scope: StockKeyScope, key: string | undefined, resultId: string): Promise<void> {
  if (!key) return;
  await tx.stockIdempotencyKey.updateMany({ where: { userId: actor.userId, scope, key }, data: { resultId } });
}

export interface InventorySettingsRow {
  preventNegativeStock: boolean;
  lowStockDigestEnabled: boolean;
  skuPrefixPart: string;
  skuPrefixAccessory: string;
  nextSkuNumber: number;
}

/** The shop's Settings → Inventory row (read without a lock; defaults if missing). */
export async function inventorySettings(tx: ScopedTx): Promise<InventorySettingsRow> {
  const s = await tx.shopInventorySettings.findFirst();
  return {
    preventNegativeStock: s?.preventNegativeStock ?? false,
    lowStockDigestEnabled: s?.lowStockDigestEnabled ?? true,
    skuPrefixPart: s?.skuPrefixPart ?? 'P-',
    skuPrefixAccessory: s?.skuPrefixAccessory ?? 'A-',
    nextSkuNumber: s?.nextSkuNumber ?? 1,
  };
}

/**
 * PD4.2: turns tracking on for the given products (lock level 4f first, then the update). Returns the ids that were
 * off (for the TRACKING_TURNED_ON warning). Does not bump `version`: it is not an edit of the product form.
 */
export async function turnTrackingOn(tx: ScopedTx, productIds: readonly string[]): Promise<string[]> {
  if (productIds.length === 0) return [];
  await lockProducts(tx, productIds);
  const off = await tx.product.findMany({ where: { id: { in: [...productIds] }, trackStock: false }, select: { id: true } });
  if (off.length) await tx.product.updateMany({ where: { id: { in: off.map((p) => p.id) } }, data: { trackStock: true } });
  return off.map((p) => p.id);
}

/** 409 INSUFFICIENT_STOCK with `InsufficientStockDetail` (TP1.4). */
export function insufficientStock(e: InsufficientStockError, names: Map<string, string>): never {
  const first = e.shortParts[0]!;
  const details: InsufficientStockDetail = {
    productId: first.productId,
    available: first.available,
    shortParts: e.shortParts.map((p) => ({ productId: p.productId, name: names.get(p.productId) ?? '', available: p.available, requested: p.requested })),
  };
  throw apiError('INSUFFICIENT_STOCK', { available: String(first.available) }, undefined, details);
}

/**
 * A product changed (tracking switched, deleted) between the unlocked read and the helper's lock: rerun the whole
 * transaction (it reads the product again under the new state).
 */
export function rethrowStockRace(e: unknown): never {
  if (e instanceof StockProductError) throw new TxRetryError(`product ${e.productId} ${e.reason}`);
  throw e;
}
