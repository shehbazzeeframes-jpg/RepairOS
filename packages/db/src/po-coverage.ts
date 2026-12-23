import { Prisma } from '@prisma/client';
import type { RawSqlTx } from './tickets';

/** PO statuses that still expect deliveries (a closed-short PO is RECEIVED, so it is never open). */
export const OPEN_PURCHASE_ORDER_STATUSES = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'] as const;

export interface PoCoverage {
  /** Σ max(qtyOrdered − qtyReceived, 0) over the product's lines on open POs (story §2.4). */
  onOrder: number;
  /** The oldest open PO with an unreceived line for the product (LS1.3 "Covered by PO-0007"). */
  firstOpenPo: { id: string; number: number } | null;
}

/**
 * Review S4-8: THE on-order / "covered by PO" rule, shared by the product list and detail, the low-stock list and
 * summary, the product CSV (export `on_order`, archive check) and the low-stock digest. One statement, current shop
 * (`app_current_shop_id()`, so it needs a tenant transaction). Products without an open line are absent from the map.
 * `productIds` omitted = every product of the shop.
 */
export async function poCoverageByProduct(tx: RawSqlTx, productIds?: readonly string[]): Promise<Map<string, PoCoverage>> {
  if (productIds && productIds.length === 0) return new Map();
  const filter = productIds ? Prisma.sql`AND l."productId" = ANY(${[...productIds]}::text[])` : Prisma.empty;
  const rows = await tx.$queryRaw<{ productId: string; onOrder: bigint; firstId: string | null; firstNumber: number | null }[]>`
    SELECT l."productId",
           sum(GREATEST(l."qtyOrdered" - l."qtyReceived", 0))::bigint AS "onOrder",
           (array_agg(po."id" ORDER BY po."createdAt", po."id") FILTER (WHERE l."qtyOrdered" > l."qtyReceived"))[1] AS "firstId",
           (array_agg(po."number" ORDER BY po."createdAt", po."id") FILTER (WHERE l."qtyOrdered" > l."qtyReceived"))[1] AS "firstNumber"
      FROM "purchase_order_lines" l
      JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
     WHERE l."shopId" = app_current_shop_id() AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED') ${filter}
     GROUP BY l."productId"`;
  return new Map(
    rows.map((r) => [
      r.productId,
      { onOrder: Number(r.onOrder), firstOpenPo: r.firstId !== null && r.firstNumber !== null ? { id: r.firstId, number: Number(r.firstNumber) } : null },
    ]),
  );
}
