/**
 * Sprint 4 purchasing reads (story §7–§9): PO DTOs with server-side cost stripping (C18), the viewer's allowed
 * actions (R1), on-order / "covered by PO" lookups shared by the low-stock list and summary.
 */
import {
  canPurchaseOrder,
  formatPoNumber,
  hasPermission,
  isPurchaseOrderOverdue,
  localDateInZone,
  type PurchaseOrderDetail,
  type PurchaseOrderLine as PurchaseOrderLineDto,
  type PurchaseOrderReceipt as PurchaseOrderReceiptDto,
  type PurchaseOrderStatus,
  type PurchaseOrderSummary,
  type Role,
  type Supplier as SupplierDto,
} from '@repairos/contracts';
import { Prisma, type PurchaseOrder, type ScopedTx, type Supplier } from '@repairos/db';
import { notFound } from '../common/errors';
import { type ShopInfo, userRefs } from '../repair/read';

/** What a caller may see and do on purchase orders (story §0, R1). */
export interface PoViewer {
  /** `purchasing.manage`: everything, incl. DRAFTs and the internal note. */
  canManage: boolean;
  /** `inventory.view_cost`: cost fields present (C18). */
  canViewCost: boolean;
  /** `purchasing.receive` (or manage): receive ORDERED / PARTIALLY_RECEIVED POs. */
  canReceive: boolean;
}

export function poViewer(role: Role): PoViewer {
  const canManage = hasPermission(role, 'purchasing.manage');
  return { canManage, canViewCost: hasPermission(role, 'inventory.view_cost'), canReceive: canManage || hasPermission(role, 'purchasing.receive') };
}

export const OPEN_STATUSES: readonly PurchaseOrderStatus[] = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'];

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null | undefined) => (d ? d.toISOString() : null);
/** `@db.Date` → "YYYY-MM-DD". */
export const localDateOf = (d: Date | null | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);
/** "YYYY-MM-DD" → the `@db.Date` value. */
export const dateColumn = (s: string | null | undefined): Date | null | undefined => (s === undefined ? undefined : s === null ? null : new Date(`${s}T00:00:00Z`));

// ---------- Suppliers ----------

export async function supplierDtos(tx: ScopedTx, rows: Supplier[]): Promise<SupplierDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [openPos, products] = await Promise.all([
    tx.purchaseOrder.groupBy({ by: ['supplierId'], where: { supplierId: { in: ids }, status: { in: [...OPEN_STATUSES] } }, _count: { _all: true } }),
    tx.product.groupBy({ by: ['preferredSupplierId'], where: { preferredSupplierId: { in: ids }, archivedAt: null }, _count: { _all: true } }),
  ]);
  const poCount = new Map(openPos.map((r) => [r.supplierId, r._count._all]));
  const productCount = new Map(products.map((r) => [r.preferredSupplierId, r._count._all]));
  return rows.map((s) => ({
    id: s.id,
    name: s.name,
    contactName: s.contactName,
    email: s.email,
    phone: s.phone,
    website: s.website,
    address: s.address,
    accountNumber: s.accountNumber,
    leadTimeDays: s.leadTimeDays,
    notes: s.notes,
    openPoCount: poCount.get(s.id) ?? 0,
    preferredProductCount: productCount.get(s.id) ?? 0,
    archivedAt: isoOrNull(s.archivedAt),
    version: s.version,
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
  }));
}

export async function supplierDto(tx: ScopedTx, id: string): Promise<SupplierDto> {
  const row = await tx.supplier.findFirst({ where: { id } });
  if (!row) throw notFound('This supplier does not exist.');
  return (await supplierDtos(tx, [row]))[0]!;
}

// ---------- Purchase orders ----------

interface LineAgg {
  lineCount: number;
  unitsOrdered: number;
  unitsReceived: number;
}

async function lineAggregates(tx: ScopedTx, poIds: string[]): Promise<Map<string, LineAgg>> {
  if (poIds.length === 0) return new Map();
  const rows = await tx.purchaseOrderLine.groupBy({
    by: ['purchaseOrderId'],
    where: { purchaseOrderId: { in: poIds } },
    _count: { _all: true },
    _sum: { qtyOrdered: true, qtyReceived: true },
  });
  return new Map(rows.map((r) => [r.purchaseOrderId, { lineCount: r._count._all, unitsOrdered: r._sum.qtyOrdered ?? 0, unitsReceived: r._sum.qtyReceived ?? 0 }]));
}

function summaryOf(po: PurchaseOrder, supplier: Pick<Supplier, 'id' | 'name' | 'archivedAt'>, agg: LineAgg | undefined, shop: ShopInfo, viewer: PoViewer, today: string): PurchaseOrderSummary {
  const status = po.status as PurchaseOrderStatus;
  const expectedAt = localDateOf(po.expectedAt);
  return {
    id: po.id,
    number: po.number,
    numberLabel: formatPoNumber(po.number),
    supplier: { id: supplier.id, name: supplier.name, archived: supplier.archivedAt !== null },
    supplierName: supplier.name,
    status,
    orderedAt: isoOrNull(po.orderedAt),
    expectedAt,
    isOverdue: isPurchaseOrderOverdue({ status, expectedAt }, today),
    lineCount: agg?.lineCount ?? 0,
    unitsOrdered: agg?.unitsOrdered ?? 0,
    unitsReceived: agg?.unitsReceived ?? 0,
    currency: shop.currency,
    ...(viewer.canViewCost ? { totalCostMinor: po.totalCostMinor } : {}),
    closedShort: po.closedShort,
    version: po.version,
    createdAt: iso(po.createdAt),
    updatedAt: iso(po.updatedAt),
  };
}

/** Summaries in the order of `rows`. */
export async function poSummaries(tx: ScopedTx, rows: PurchaseOrder[], shop: ShopInfo, viewer: PoViewer, now = new Date()): Promise<PurchaseOrderSummary[]> {
  if (rows.length === 0) return [];
  const [suppliers, aggs] = await Promise.all([
    tx.supplier.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.supplierId))] } }, select: { id: true, name: true, archivedAt: true } }),
    lineAggregates(
      tx,
      rows.map((r) => r.id),
    ),
  ]);
  const byId = new Map(suppliers.map((s) => [s.id, s]));
  const today = localDateInZone(now, shop.timezone);
  return rows.map((po) => summaryOf(po, byId.get(po.supplierId)!, aggs.get(po.id), shop, viewer, today));
}

/**
 * Loads a PO the viewer may see: 404 when missing (other shop, RLS) or a DRAFT for a receive-only user (story §8 API).
 */
export async function visiblePo(tx: ScopedTx, id: string, viewer: PoViewer): Promise<PurchaseOrder> {
  const po = await tx.purchaseOrder.findFirst({ where: { id } });
  if (!po || (!viewer.canManage && po.status === 'DRAFT')) throw notFound('This purchase order does not exist.');
  return po;
}

export async function poDetail(tx: ScopedTx, id: string, shop: ShopInfo, viewer: PoViewer, now = new Date()): Promise<PurchaseOrderDetail> {
  const po = await visiblePo(tx, id, viewer);
  const [lines, receipts, movements] = await Promise.all([
    tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: id }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
    tx.purchaseOrderReceipt.findMany({ where: { purchaseOrderId: id }, orderBy: { number: 'asc' } }),
    tx.stockMovement.findMany({
      where: { purchaseOrderId: id, receiptId: { not: null } },
      orderBy: [{ createdAt: 'asc' }, { seq: 'asc' }],
      select: { receiptId: true, purchaseOrderLineId: true, productId: true, quantity: true, unitCostMinor: true },
    }),
  ]);
  const productIds = [...new Set([...lines.map((l) => l.productId), ...movements.map((m) => m.productId)])];
  const [products, users, [summary]] = await Promise.all([
    productIds.length
      ? tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true, name: true, sku: true, barcode: true, archivedAt: true } })
      : Promise.resolve([]),
    userRefs(tx, [po.createdByUserId, ...receipts.map((r) => r.receivedByUserId)]),
    poSummaries(tx, [po], shop, viewer, now),
  ]);
  const productById = new Map(products.map((p) => [p.id, p]));
  const status = po.status as PurchaseOrderStatus;
  const anyReceived = lines.some((l) => l.qtyReceived > 0);

  const lineDtos: PurchaseOrderLineDto[] = lines.map((l) => {
    const p = productById.get(l.productId);
    return {
      id: l.id,
      position: l.position,
      product: { id: l.productId, name: p?.name ?? l.description, sku: p?.sku ?? '', barcode: p?.barcode ?? null, archived: (p?.archivedAt ?? null) !== null },
      description: l.description,
      supplierSku: l.supplierSku,
      qtyOrdered: l.qtyOrdered,
      qtyReceived: l.qtyReceived,
      ...(viewer.canViewCost ? { unitCostMinor: l.unitCostMinor, lineTotalMinor: l.lineTotalMinor } : {}),
    };
  });
  const receiptDtos: PurchaseOrderReceiptDto[] = receipts.map((r) => ({
    id: r.id,
    number: r.number,
    note: r.note,
    receivedBy: users.get(r.receivedByUserId) ?? null,
    createdAt: iso(r.createdAt),
    lines: movements
      .filter((m) => m.receiptId === r.id)
      .map((m) => {
        const p = productById.get(m.productId);
        return {
          purchaseOrderLineId: m.purchaseOrderLineId ?? '',
          productId: m.productId,
          productName: p?.name ?? '',
          sku: p?.sku ?? '',
          quantity: m.quantity,
          ...(viewer.canViewCost ? { unitCostMinor: m.unitCostMinor } : {}),
        };
      }),
  }));

  return {
    ...summary!,
    receivedAt: isoOrNull(po.receivedAt),
    cancelledAt: isoOrNull(po.cancelledAt),
    supplierNote: po.supplierNote,
    ...(viewer.canManage ? { internalNote: po.internalNote } : {}),
    createdBy: users.get(po.createdByUserId) ?? null,
    lines: lineDtos,
    receipts: receiptDtos,
    allowed: {
      edit: viewer.canManage && canPurchaseOrder(status, 'edit'),
      order: viewer.canManage && canPurchaseOrder(status, 'order', { lineCount: lines.length }),
      receive: viewer.canReceive && canPurchaseOrder(status, 'receive') && (viewer.canManage || status !== 'DRAFT') && lines.length > 0,
      close: viewer.canManage && canPurchaseOrder(status, 'close'),
      cancel: viewer.canManage && canPurchaseOrder(status, 'cancel', { anyReceived }),
      print: viewer.canManage,
    },
  };
}

// ---------- On order, cover and default costs ----------

/** Σ max(qtyOrdered − qtyReceived, 0) over lines of open POs, per product (story §2.4; closed-short POs are RECEIVED). */
export async function onOrderByProduct(tx: ScopedTx, productIds?: readonly string[]): Promise<Map<string, number>> {
  if (productIds && productIds.length === 0) return new Map();
  const filter = productIds ? Prisma.sql`AND l."productId" = ANY(${[...productIds]}::text[])` : Prisma.empty;
  const rows = await tx.$queryRaw<{ productId: string; onOrder: bigint }[]>`
    SELECT l."productId", sum(GREATEST(l."qtyOrdered" - l."qtyReceived", 0))::bigint AS "onOrder"
      FROM "purchase_order_lines" l JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
     WHERE l."shopId" = app_current_shop_id() AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED') ${filter}
     GROUP BY l."productId"`;
  return new Map(rows.map((r) => [r.productId, Number(r.onOrder)]));
}

/** The oldest open PO with an unreceived line per product (LS1.3 "Covered by PO-0007"). */
export async function firstOpenPoByProduct(tx: ScopedTx, productIds: readonly string[]): Promise<Map<string, { id: string; numberLabel: string }>> {
  if (productIds.length === 0) return new Map();
  const rows = await tx.$queryRaw<{ productId: string; id: string; number: number }[]>`
    SELECT DISTINCT ON (l."productId") l."productId", po."id", po."number"
      FROM "purchase_order_lines" l JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
     WHERE l."shopId" = app_current_shop_id() AND l."productId" = ANY(${[...productIds]}::text[])
       AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED') AND l."qtyOrdered" > l."qtyReceived"
     ORDER BY l."productId", po."createdAt", po."id"`;
  return new Map(rows.map((r) => [r.productId, { id: r.id, numberLabel: formatPoNumber(Number(r.number)) }]));
}

/**
 * PO1.2 default unit cost of a new line: the product's last PO unit cost from this supplier (newest non-cancelled PO,
 * other than `excludePoId`), else its average cost, else 0.
 */
export async function defaultUnitCosts(
  tx: ScopedTx,
  supplierId: string,
  products: readonly { id: string; costMinor: number | null }[],
  excludePoId?: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (products.length === 0) return out;
  const ids = products.map((p) => p.id);
  const rows = await tx.$queryRaw<{ productId: string; unitCostMinor: number }[]>`
    SELECT DISTINCT ON (l."productId") l."productId", l."unitCostMinor"
      FROM "purchase_order_lines" l JOIN "purchase_orders" po ON po."id" = l."purchaseOrderId" AND po."shopId" = l."shopId"
     WHERE l."shopId" = app_current_shop_id() AND po."supplierId" = ${supplierId} AND l."productId" = ANY(${ids}::text[])
       AND po."status" <> 'CANCELLED' AND po."id" <> ${excludePoId ?? ''}
     ORDER BY l."productId", po."createdAt" DESC, po."id" DESC`;
  const last = new Map(rows.map((r) => [r.productId, Number(r.unitCostMinor)]));
  for (const p of products) out.set(p.id, last.get(p.id) ?? p.costMinor ?? 0);
  return out;
}
