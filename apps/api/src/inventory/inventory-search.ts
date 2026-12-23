import { barcodeVariants, type SearchProductResult, stockStatus } from '@repairos/contracts';
import { Prisma, type ScopedTx } from '@repairos/db';
import { wordsFilter } from '../catalog/catalog-read';

/**
 * Global search `products[]` (BC2.1, C25): exact barcode (scanner variants) or SKU hits first (`isExactMatch`), then
 * name/SKU/barcode word matches. Archived products only with `includeArchived` (exact hits always, flagged).
 */
export async function searchProducts(tx: ScopedTx, q: string, limit: number, includeArchived: boolean): Promise<SearchProductResult[]> {
  const variants = barcodeVariants(q).map((v) => v.toLowerCase());
  const sku = q.trim().toLowerCase();
  const words = wordsFilter(Prisma.sql`p."searchText"`, q);
  if (!sku) return [];
  const exactCond = Prisma.sql`COALESCE(lower(p."sku") = ${sku}${variants.length ? Prisma.sql` OR lower(p."barcode") = ANY(${variants}::text[])` : Prisma.empty}, FALSE)`;
  const fuzzyCond = words.length ? Prisma.join(words, ' AND ') : Prisma.sql`FALSE`;
  const archivedCond = includeArchived ? Prisma.sql`TRUE` : Prisma.sql`p."archivedAt" IS NULL`;
  const rows = await tx.$queryRaw<
    { id: string; name: string; sku: string; barcode: string | null; trackStock: boolean; reorderPoint: number | null; archivedAt: Date | null; onHand: number | null; exact: boolean }[]
  >`
    SELECT p."id", p."name", p."sku", p."barcode", p."trackStock", p."reorderPoint", p."archivedAt", sl."onHand", ${exactCond} AS "exact"
      FROM "products" p
      LEFT JOIN "locations" loc ON loc."shopId" = p."shopId" AND loc."isPrimary"
      LEFT JOIN "stock_levels" sl ON sl."shopId" = p."shopId" AND sl."productId" = p."id" AND sl."locationId" = loc."id"
     WHERE p."shopId" = app_current_shop_id()
       AND (${exactCond} OR (${fuzzyCond} AND ${archivedCond}))
     ORDER BY ${exactCond} DESC, (p."archivedAt" IS NULL) DESC, lower(p."name"), p."id"
     LIMIT ${limit}`;
  return rows.map((r) => {
    const onHand = r.trackStock ? Number(r.onHand ?? 0) : null;
    return {
      id: r.id,
      name: r.name,
      sku: r.sku,
      barcode: r.barcode,
      status: stockStatus({ trackStock: r.trackStock, onHand: onHand ?? 0, reorderPoint: r.reorderPoint }),
      onHand,
      archived: r.archivedAt !== null,
      isExactMatch: r.exact,
    };
  });
}
