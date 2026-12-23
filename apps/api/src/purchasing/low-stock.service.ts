import { Inject, Injectable } from '@nestjs/common';
import {
  formatPoNumber,
  hasPermission,
  type InventorySummary,
  isLowStock,
  type LowStockGroup,
  type LowStockItem,
  type LowStockResponse,
  suggestReorderQty,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { PrismaService } from '../prisma/prisma.service';
import { loadShopInfo } from '../repair/read';
import { firstOpenPoByProduct, onOrderByProduct } from './po-read';

interface StockRow {
  id: string;
  name: string;
  sku: string;
  reorderPoint: number | null;
  reorderQty: number | null;
  preferredSupplierId: string | null;
  onHand: number;
}

/**
 * Story §9 LS1/LS2/LS4: the low-stock list (grouped by preferred supplier for "Create purchase orders") and the
 * dashboard summary. Low = tracked and (negative, or reorder point set and on-hand ≤ it) (C7, C22); "out" = on-hand
 * exactly 0 (D11). Active products only. On-hand is the primary location's level (0 when no level row exists yet).
 */
@Injectable()
export class LowStockService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  async summary(actor: Actor): Promise<InventorySummary> {
    const viewCost = hasPermission(actor.role, 'inventory.view_cost');
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const [r] = await tx.$queryRaw<
        { tracked: bigint; untracked: bigint; inStock: bigint; low: bigint; out: bigint; negative: bigint; unknownCost: bigint; value: bigint | null }[]
      >`
        WITH p AS (
          SELECT pr."trackStock", pr."reorderPoint", pr."costMinor", coalesce(l."onHand", 0) AS oh
            FROM "products" pr
            LEFT JOIN "stock_levels" l ON l."productId" = pr."id" AND l."shopId" = pr."shopId"
                 AND l."locationId" = (SELECT "id" FROM "locations" WHERE "shopId" = pr."shopId" AND "isPrimary" ORDER BY "createdAt" LIMIT 1)
           WHERE pr."shopId" = app_current_shop_id() AND pr."archivedAt" IS NULL)
        SELECT count(*) FILTER (WHERE "trackStock") AS "tracked",
               count(*) FILTER (WHERE NOT "trackStock") AS "untracked",
               count(*) FILTER (WHERE "trackStock" AND oh > 0 AND NOT ("reorderPoint" IS NOT NULL AND oh <= "reorderPoint")) AS "inStock",
               count(*) FILTER (WHERE "trackStock" AND (oh < 0 OR ("reorderPoint" IS NOT NULL AND oh <= "reorderPoint"))) AS "low",
               count(*) FILTER (WHERE "trackStock" AND oh = 0) AS "out",
               count(*) FILTER (WHERE "trackStock" AND oh < 0) AS "negative",
               count(*) FILTER (WHERE "trackStock" AND "costMinor" IS NULL) AS "unknownCost",
               sum(GREATEST(oh, 0)::bigint * "costMinor") FILTER (WHERE "trackStock" AND "costMinor" IS NOT NULL) AS "value"
          FROM p`;
      const n = (v: bigint | null | undefined) => Number(v ?? 0);
      return {
        currency: shop.currency,
        trackedCount: n(r?.tracked),
        untrackedCount: n(r?.untracked),
        byStatus: { in: n(r?.inStock), low: n(r?.low), out: n(r?.out), negative: n(r?.negative), untracked: n(r?.untracked) },
        unknownCostCount: n(r?.unknownCost),
        ...(viewCost ? { valueMinor: n(r?.value) } : {}),
      };
    });
  }

  async lowStock(actor: Actor): Promise<LowStockResponse> {
    const canManage = hasPermission(actor.role, 'purchasing.manage');
    return this.db(actor).tx(async (tx) => {
      const rows = (await this.lowRows(tx)).filter((r) => isLowStock({ trackStock: true, onHand: r.onHand, reorderPoint: r.reorderPoint }));
      const ids = rows.map((r) => r.id);
      const supplierIds = [...new Set(rows.map((r) => r.preferredSupplierId).filter((x): x is string => !!x))];
      const [onOrder, firstPo, suppliers, drafts] = await Promise.all([
        onOrderByProduct(tx, ids),
        firstOpenPoByProduct(tx, ids),
        supplierIds.length ? tx.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true, archivedAt: true } }) : Promise.resolve([]),
        canManage && supplierIds.length
          ? tx.$queryRaw<{ supplierId: string; id: string; number: number }[]>`
              SELECT DISTINCT ON ("supplierId") "supplierId", "id", "number" FROM "purchase_orders"
               WHERE "shopId" = app_current_shop_id() AND "status" = 'DRAFT' AND "supplierId" = ANY(${supplierIds}::text[])
               ORDER BY "supplierId", "createdAt" DESC, "id" DESC`
          : Promise.resolve([]),
      ]);
      const supplierById = new Map(suppliers.map((s) => [s.id, { id: s.id, name: s.name, archived: s.archivedAt !== null }]));
      const draftBySupplier = new Map(drafts.map((d) => [d.supplierId, { purchaseOrderId: d.id, numberLabel: formatPoNumber(Number(d.number)) }]));

      const groups = new Map<string | null, LowStockItem[]>();
      for (const r of rows) {
        const oo = onOrder.get(r.id) ?? 0;
        const s = suggestReorderQty({ onHand: r.onHand, onOrder: oo, reorderPoint: r.reorderPoint, reorderQty: r.reorderQty });
        const cover = s.covered ? (firstPo.get(r.id) ?? null) : null;
        const supplier = r.preferredSupplierId ? (supplierById.get(r.preferredSupplierId) ?? null) : null;
        const item: LowStockItem = {
          productId: r.id,
          name: r.name,
          sku: r.sku,
          onHand: r.onHand,
          reorderPoint: r.reorderPoint,
          reorderQty: r.reorderQty,
          onOrder: oo,
          suggestedQty: s.quantity,
          covered: s.covered,
          coveredByPoId: cover?.id ?? null,
          coveredByPoNumber: cover?.numberLabel ?? null,
          preferredSupplier: supplier,
        };
        const key = supplier?.id ?? null;
        groups.set(key, [...(groups.get(key) ?? []), item]);
      }
      const out: LowStockGroup[] = [...groups.entries()].map(([supplierId, items]) => ({
        supplier: supplierId ? supplierById.get(supplierId)! : null,
        existingDraft: supplierId ? (draftBySupplier.get(supplierId) ?? null) : null,
        items,
      }));
      out.sort((a, b) => {
        if (!a.supplier) return 1;
        if (!b.supplier) return -1;
        return a.supplier.name.localeCompare(b.supplier.name, undefined, { sensitivity: 'base' }) || (a.supplier.id < b.supplier.id ? -1 : 1);
      });
      return { groups: out, lowCount: rows.length, negativeCount: rows.filter((r) => r.onHand < 0).length };
    });
  }

  /** Tracked active products that may be low (the exact rule is applied with `isLowStock`), by name. */
  private async lowRows(tx: ScopedTx): Promise<StockRow[]> {
    const rows = await tx.$queryRaw<StockRow[]>`
      SELECT pr."id", pr."name", pr."sku", pr."reorderPoint", pr."reorderQty", pr."preferredSupplierId", coalesce(l."onHand", 0)::int AS "onHand"
        FROM "products" pr
        LEFT JOIN "stock_levels" l ON l."productId" = pr."id" AND l."shopId" = pr."shopId"
             AND l."locationId" = (SELECT "id" FROM "locations" WHERE "shopId" = pr."shopId" AND "isPrimary" ORDER BY "createdAt" LIMIT 1)
       WHERE pr."shopId" = app_current_shop_id() AND pr."archivedAt" IS NULL AND pr."trackStock"
         AND (coalesce(l."onHand", 0) < 0 OR (pr."reorderPoint" IS NOT NULL AND coalesce(l."onHand", 0) <= pr."reorderPoint"))
       ORDER BY lower(pr."name"), pr."id"`;
    return rows.map((r) => ({ ...r, onHand: Number(r.onHand) }));
  }
}
