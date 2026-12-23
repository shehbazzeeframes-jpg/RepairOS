import type { RawSqlTx } from './tickets';

/**
 * Sprint 4 LS3: shops that may get a low-stock digest (Settings → Inventory switch on, ≥ 1 active tracked product).
 * Cross-shop through the SECURITY DEFINER `app_low_stock_digest_shops()` (ids only); call with the app-role client.
 */
export async function lowStockDigestShopIds(db: RawSqlTx): Promise<string[]> {
  const rows = await db.$queryRaw<{ shopId: string }[]>`SELECT "shopId" FROM app_low_stock_digest_shops()`;
  return rows.map((r) => r.shopId);
}
