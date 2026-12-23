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
import type { ScopedTx } from '@repairos/db';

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

// Review S4-8: the Idempotency-Key check/claim is shared with inventory writes (one pattern, one expiry window).
export { checkIdempotencyKey, claimIdempotencyKey, finishIdempotencyKey, type StockKeyScope } from '../inventory/stock-write';
