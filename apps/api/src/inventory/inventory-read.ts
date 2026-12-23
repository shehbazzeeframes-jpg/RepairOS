/**
 * Sprint 4 inventory read helpers (story §1, §2, §9; screen spec §22.1): the `InventoryProduct` DTO with stock,
 * on order, "covered by PO", suppliers, categories and compatible models, built for a page of product rows in a few
 * batched queries. Everything runs in the caller's `tenantDb(...).tx` (RLS applies).
 *
 * Cost stripping (C18): `costMinor` and `stockValueMinor` are OMITTED (absent, not null) without `inventory.view_cost`.
 * Sprint 3 compatibility: the DTO also carries the Sprint 3 `Product` fields (`deviceType`/`brand`/`model` = the first
 * compatible model, `stockTracked` = `trackStock`), so the price-list screens keep parsing `/api/products` until the
 * web moves to the Inventory DTO.
 */
import {
  buildSearchText,
  type CurrencyCode,
  type DeviceType,
  formatPoNumber,
  formatTicketNumber,
  type InventoryProduct,
  type InventoryProductDetail,
  isLowStock,
  normaliseModelKey,
  queryNamesModel,
  type ServiceMatchGroup,
  SERVICE_MATCH_GROUP_ORDER,
  serviceRankGroup,
  stockStatus,
  stockValueMinor,
  suggestReorderQty,
  type TaxClass,
} from '@repairos/contracts';
import { Prisma, type Product, type ScopedTx } from '@repairos/db';
import type { RankDevice } from '../catalog/catalog-read';

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

/** The counter row that versions the product catalogue (lock level 1b; CSV import previews are computed against it). */
export const PRODUCTS_COUNTER = 'products';

/** Level 1b: the `products` counter row lock, first statement of every catalogue write. Returns the version before. */
export async function lockProductCatalogue(tx: ScopedTx, shopId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "shop_counters" ("id", "shopId", "name", "value") VALUES (gen_random_uuid()::text, ${shopId}, ${PRODUCTS_COUNTER}, 0)
    ON CONFLICT ("shopId", "name") DO UPDATE SET "value" = "shop_counters"."value"
    RETURNING "value"`;
  return Number(rows[0]!.value);
}

export async function bumpProductCatalogue(tx: ScopedTx): Promise<void> {
  await tx.$executeRaw`UPDATE "shop_counters" SET "value" = "value" + 1 WHERE "name" = ${PRODUCTS_COUNTER} AND "shopId" = app_current_shop_id()`;
}

/** A compatible-model row as stored (brand may be null only for a migrated Sprint 3 "any brand" part). */
export interface CompatRow {
  deviceType: DeviceType;
  brand: string | null;
  model: string | null;
}

export function productSearchText(p: { name: string; sku: string; barcode: string | null; supplierSku: string | null }, models: readonly CompatRow[]): string {
  return buildSearchText([p.name, p.sku, p.barcode, p.supplierSku, ...models.flatMap((m) => [m.brand, m.model])]);
}

/** Replaces a product's compatible models (positions 0..n-1). */
export async function writeCompatibleModels(tx: ScopedTx, shopId: string, productId: string, models: readonly CompatRow[]): Promise<void> {
  await tx.productCompatibleModel.deleteMany({ where: { productId } });
  if (models.length) {
    await tx.productCompatibleModel.createMany({
      data: models.map((m, position) => ({ shopId, productId, deviceType: m.deviceType, brand: m.brand, model: m.model, modelKey: normaliseModelKey(m.model), position })),
    });
  }
}

export interface ProductDtoOptions {
  currency: CurrencyCode;
  canViewCost: boolean;
}

interface StockFacts {
  onHand: number | null;
  onOrder: number;
  firstOpenPo: { id: string; number: number } | null;
  lastMovementAt: Date | null;
}

/** On-hand at the primary location (0 when no level row yet) for these products. */
export async function onHandOf(tx: ScopedTx, productIds: readonly string[]): Promise<Map<string, number>> {
  if (productIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<{ productId: string; onHand: number }[]>`
    SELECT l."productId", l."onHand" FROM "stock_levels" l
      JOIN "locations" loc ON loc."id" = l."locationId" AND loc."shopId" = l."shopId" AND loc."isPrimary"
     WHERE l."shopId" = app_current_shop_id() AND l."productId" = ANY(${[...productIds]}::text[])`;
  return new Map(rows.map((r) => [r.productId, Number(r.onHand)]));
}

/** Σ open quantities on DRAFT/ORDERED/PARTIALLY_RECEIVED POs and the oldest such PO with an unreceived line. */
/**
 * On order and the oldest open PO per product (LS1.3 "Covered by PO-0007"). Same logic as the purchasing module's
 * `onOrderByProduct` / `firstOpenPoByProduct` (po-read.ts, other branch); to be deduplicated on merge.
 */
export async function poCoverageByProduct(tx: ScopedTx, productIds: readonly string[]): Promise<Map<string, { onOrder: number; firstOpenPo: { id: string; number: number } | null }>> {
  if (productIds.length === 0) return new Map();
  const ids = [...productIds];
  const [sums, firsts] = await Promise.all([
    tx.$queryRaw<{ productId: string; onOrder: bigint }[]>`
      SELECT l."productId", sum(GREATEST(l."qtyOrdered" - l."qtyReceived", 0))::bigint AS "onOrder"
        FROM "purchase_order_lines" l JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
       WHERE l."shopId" = app_current_shop_id() AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED') AND l."productId" = ANY(${ids}::text[])
       GROUP BY l."productId"`,
    tx.$queryRaw<{ productId: string; id: string; number: number }[]>`
      SELECT DISTINCT ON (l."productId") l."productId", po."id", po."number"
        FROM "purchase_order_lines" l JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
       WHERE l."shopId" = app_current_shop_id() AND l."productId" = ANY(${ids}::text[])
         AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED') AND l."qtyOrdered" > l."qtyReceived"
       ORDER BY l."productId", po."createdAt", po."id"`,
  ]);
  const firstBy = new Map(firsts.map((r) => [r.productId, { id: r.id, number: Number(r.number) }]));
  const out = new Map<string, { onOrder: number; firstOpenPo: { id: string; number: number } | null }>();
  for (const r of sums) out.set(r.productId, { onOrder: Number(r.onOrder), firstOpenPo: firstBy.get(r.productId) ?? null });
  return out;
}

async function lastMovementOf(tx: ScopedTx, productIds: readonly string[]): Promise<Map<string, Date>> {
  if (productIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<{ productId: string; at: Date }[]>`
    SELECT "productId", max("createdAt") AS "at" FROM "stock_movements"
     WHERE "shopId" = app_current_shop_id() AND "productId" = ANY(${[...productIds]}::text[])
     GROUP BY "productId"`;
  return new Map(rows.map((r) => [r.productId, r.at]));
}

export type ProductDtoRow = InventoryProduct & {
  /** Sprint 3 `Product` fields (the price list still parses them). */
  deviceType: DeviceType | null;
  brand: string | null;
  model: string | null;
  stockTracked: boolean;
};

/** Contract DTOs for product rows (same order). */
export async function productDtos(tx: ScopedTx, rows: readonly Product[], o: ProductDtoOptions): Promise<ProductDtoRow[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const categoryIds = [...new Set(rows.map((r) => r.categoryId).filter((x): x is string => !!x))];
  const supplierIds = [...new Set(rows.map((r) => r.preferredSupplierId).filter((x): x is string => !!x))];
  const [onHand, onOrder, last, models, categories, suppliers] = await Promise.all([
    onHandOf(tx, ids),
    poCoverageByProduct(tx, ids),
    lastMovementOf(tx, ids),
    tx.productCompatibleModel.findMany({ where: { productId: { in: ids } }, orderBy: [{ productId: 'asc' }, { position: 'asc' }] }),
    categoryIds.length ? tx.productCategory.findMany({ where: { id: { in: categoryIds } }, select: { id: true, name: true } }) : [],
    supplierIds.length ? tx.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true, archivedAt: true } }) : [],
  ]);
  const catBy = new Map(categories.map((c) => [c.id, c]));
  const supBy = new Map(suppliers.map((s) => [s.id, s]));
  const modelsBy = new Map<string, CompatRow[]>();
  for (const m of models) {
    const list = modelsBy.get(m.productId) ?? [];
    list.push({ deviceType: m.deviceType as DeviceType, brand: m.brand, model: m.model });
    modelsBy.set(m.productId, list);
  }
  return rows.map((p) =>
    productDto(p, o, {
      onHand: onHand.get(p.id) ?? 0,
      onOrder: onOrder.get(p.id)?.onOrder ?? 0,
      firstOpenPo: onOrder.get(p.id)?.firstOpenPo ?? null,
      lastMovementAt: last.get(p.id) ?? null,
      models: modelsBy.get(p.id) ?? [],
      category: p.categoryId ? (catBy.get(p.categoryId) ?? null) : null,
      supplier: p.preferredSupplierId ? (supBy.get(p.preferredSupplierId) ?? null) : null,
    }),
  );
}

function productDto(
  p: Product,
  o: ProductDtoOptions,
  f: StockFacts & {
    models: CompatRow[];
    category: { id: string; name: string } | null;
    supplier: { id: string; name: string; archivedAt: Date | null } | null;
  },
): ProductDtoRow {
  const onHand = f.onHand ?? 0;
  const statusInput = { trackStock: p.trackStock, onHand, reorderPoint: p.reorderPoint };
  const low = isLowStock(statusInput);
  const suggestion = low ? suggestReorderQty({ onHand, onOrder: f.onOrder, reorderPoint: p.reorderPoint, reorderQty: p.reorderQty }) : null;
  const covered = !!suggestion?.covered && f.firstOpenPo !== null;
  const first = f.models[0] ?? null;
  const supplier = f.supplier ? { id: f.supplier.id, name: f.supplier.name, archived: f.supplier.archivedAt !== null } : null;
  return {
    id: p.id,
    kind: p.kind,
    name: p.name,
    sku: p.sku,
    barcode: p.barcode,
    category: f.category ? { id: f.category.id, name: f.category.name } : null,
    priceMinor: p.priceMinor,
    currency: o.currency,
    taxClass: p.taxClass as TaxClass,
    ...(o.canViewCost ? { costMinor: p.costMinor, stockValueMinor: p.trackStock ? stockValueMinor(onHand, p.costMinor) : null } : {}),
    stock: {
      trackStock: p.trackStock,
      onHand: p.trackStock ? onHand : null,
      status: stockStatus(statusInput),
      isLow: low,
      onOrder: f.onOrder,
      reorderPoint: p.reorderPoint,
      reorderQty: p.reorderQty,
      suggestedReorderQty: suggestion ? suggestion.quantity : null,
      coveredByPoId: covered ? f.firstOpenPo!.id : null,
      coveredByPoNumber: covered ? formatPoNumber(f.firstOpenPo!.number) : null,
      lastMovementAt: isoOrNull(f.lastMovementAt),
    },
    preferredSupplier: supplier,
    preferredSupplierName: supplier?.name ?? null,
    supplierSku: p.supplierSku,
    compatibleModels: f.models.map((m) => ({ deviceType: m.deviceType, brand: m.brand ?? '', model: m.model })),
    notes: p.notes,
    hasMovements: f.lastMovementAt !== null,
    archivedAt: isoOrNull(p.archivedAt),
    version: p.version,
    createdAt: iso(p.createdAt),
    updatedAt: iso(p.updatedAt),
    deviceType: first?.deviceType ?? null,
    brand: first?.brand ?? null,
    model: first?.model ?? null,
    stockTracked: p.trackStock,
  };
}

/** Detail = DTO + the open PO lines of the product (Purchase orders tab, PD2.5). */
export async function productDetail(tx: ScopedTx, id: string, o: ProductDtoOptions): Promise<InventoryProductDetail & Omit<ProductDtoRow, keyof InventoryProduct>> {
  const p = await tx.product.findFirst({ where: { id } });
  if (!p) throw new ProductMissing();
  const [dto] = await productDtos(tx, [p], o);
  const lines = await tx.$queryRaw<{ id: string; number: number; status: string; qtyOrdered: number; qtyReceived: number; expectedAt: Date | null }[]>`
    SELECT po."id", po."number", po."status", l."qtyOrdered", l."qtyReceived", po."expectedAt"
      FROM "purchase_order_lines" l JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
     WHERE l."shopId" = app_current_shop_id() AND l."productId" = ${id}
       AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED')
     ORDER BY po."createdAt", po."id"`;
  return {
    ...dto!,
    openPurchaseOrderLines: lines.map((l) => ({
      purchaseOrderId: l.id,
      numberLabel: formatPoNumber(Number(l.number)),
      status: l.status as 'DRAFT' | 'ORDERED' | 'PARTIALLY_RECEIVED',
      qtyOrdered: Number(l.qtyOrdered),
      qtyReceived: Number(l.qtyReceived),
      expectedAt: l.expectedAt ? l.expectedAt.toISOString().slice(0, 10) : null,
    })),
  };
}

/** Thrown by `productDetail` for an unknown id (the services map it to 404). */
export class ProductMissing extends Error {
  override name = 'ProductMissing';
}

/** Picker rank of a product for a device over ALL its compatible models (TP1.1): the best group of any row. */
export function productRankGroup(models: readonly CompatRow[], device: RankDevice | null, q: string | undefined): ServiceMatchGroup | null {
  const groupIndex = (g: ServiceMatchGroup) => SERVICE_MATCH_GROUP_ORDER.indexOf(g);
  if (models.length === 0) return serviceRankGroup({ deviceType: null, brand: null, modelKey: null }, device);
  let best: ServiceMatchGroup | null = null;
  let namedOther = false;
  for (const m of models) {
    const modelKey = normaliseModelKey(m.model);
    const g = serviceRankGroup({ deviceType: m.deviceType, brand: m.brand, modelKey }, device);
    if (g === 'OTHER_MODEL' && q && queryNamesModel(q, modelKey)) namedOther = true;
    if (best === null || groupIndex(g) < groupIndex(best)) best = g;
  }
  // OTHER_MODEL rows show only when the query names one of their models (Sprint 3 PL2.2).
  if (device && best === 'OTHER_MODEL' && !namedOther) return null;
  return best;
}

export const ticketLabel = (prefix: string, n: number) => formatTicketNumber(prefix, n);

export { Prisma };
