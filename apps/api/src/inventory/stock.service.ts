import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type AdjustStockInput,
  formatPoNumber,
  formatTicketNumber,
  hasPermission,
  type InventorySettings,
  type ManualReceiveInput,
  movementValueMinor,
  STOCK_MOVEMENT_CSV_COLUMNS,
  STOCK_MOVEMENT_CSV_COST_COLUMNS,
  STOCK_MOVEMENT_KIND_LABELS,
  type StockMovement as StockMovementDto,
  type StockMovementKind,
  type StockMovementListQuery,
  type StockMovementListResponse,
  stockCountLabel,
  type StockWarning,
  type StockWriteResponse,
  type UpdateInventorySettingsInput,
  type UserRef,
} from '@repairos/contracts';
import { applyStockMovements, InsufficientStockError, Prisma, TxRetryError, type ScopedTx, type StockIntegrityProblem, stockIntegrityCheck, type StockMovement } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { changedFields, writeAudit } from '../common/audit';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import { ApiException, apiError, forbidden, notFound, validationFailed } from '../common/errors';
import { localRange } from '../common/time';
import { csvDocument } from '../catalog/csv';
import { PrismaService } from '../prisma/prisma.service';
import { lockProducts } from '../repair/locks';
import { loadShopInfo, userRefs } from '../repair/read';
import { bumpProductCatalogue, lockProductCatalogue, onHandOf } from './inventory-read';
import { ProductsService } from './products.service';
import { claimIdempotencyKey, finishIdempotencyKey, rethrowStockRace, turnTrackingOn } from './stock-write';
import { hasAnyRows } from '../common/has-any';

type AdjustData = ReturnType<typeof import('@repairos/contracts').AdjustStockInput.parse>;
type ReceiveData = ReturnType<typeof import('@repairos/contracts').ManualReceiveInput.parse>;
export type { AdjustStockInput, ManualReceiveInput };

/**
 * Review S4-4: the movement CSV is answered in one response, which must stay under the host's ~4.5 MB body limit
 * (Vercel functions). ~300 bytes a row → 15,000 rows ≈ 4.5 MB at worst with long notes; a typical row is ~120 bytes.
 * Above it the export is refused with 422 EXPORT_TOO_LARGE (narrow the date range) rather than silently cut.
 */
export const MAX_MOVEMENT_EXPORT_ROWS = 15_000;
const NO_MOVEMENT = 'none:';

/** Movement DTOs (cost fields only with `inventory.view_cost`), refs resolved in batches. */
export async function movementDtos(tx: ScopedTx, rows: readonly StockMovement[], canViewCost: boolean, prefix: string): Promise<StockMovementDto[]> {
  if (rows.length === 0) return [];
  const uniq = (f: (r: StockMovement) => string | null) => [...new Set(rows.map(f).filter((x): x is string => !!x))];
  const [products, tickets, pos, receipts, counts, users, invoices, refunds] = await Promise.all([
    tx.product.findMany({ where: { id: { in: uniq((r) => r.productId) } }, select: { id: true, name: true, sku: true } }),
    uniq((r) => r.ticketId).length ? tx.ticket.findMany({ where: { id: { in: uniq((r) => r.ticketId) } }, select: { id: true, number: true } }) : [],
    uniq((r) => r.purchaseOrderId).length ? tx.purchaseOrder.findMany({ where: { id: { in: uniq((r) => r.purchaseOrderId) } }, select: { id: true, number: true } }) : [],
    uniq((r) => r.receiptId).length ? tx.purchaseOrderReceipt.findMany({ where: { id: { in: uniq((r) => r.receiptId) } }, select: { id: true, number: true } }) : [],
    uniq((r) => r.stockCountId).length ? tx.stockCount.findMany({ where: { id: { in: uniq((r) => r.stockCountId) } }, select: { id: true, number: true, name: true } }) : [],
    userRefs(tx, rows.map((r) => r.createdByUserId)),
    // Sprint 5: SALE / SALE_RETURN references.
    uniq((r) => r.invoiceId).length ? tx.invoice.findMany({ where: { id: { in: uniq((r) => r.invoiceId) } }, select: { id: true, numberDisplay: true } }) : [],
    uniq((r) => r.refundId).length ? tx.refund.findMany({ where: { id: { in: uniq((r) => r.refundId) } }, select: { id: true, numberDisplay: true } }) : [],
  ]);
  const invoiceBy = new Map(invoices.map((i) => [i.id, i]));
  const refundBy = new Map(refunds.map((r) => [r.id, r]));
  const productBy = new Map(products.map((p) => [p.id, p]));
  const ticketBy = new Map(tickets.map((t) => [t.id, t]));
  const poBy = new Map(pos.map((p) => [p.id, p]));
  const receiptBy = new Map(receipts.map((r) => [r.id, r]));
  const countBy = new Map(counts.map((c) => [c.id, c]));
  return rows.map((m) => {
    const p = productBy.get(m.productId);
    const t = m.ticketId ? ticketBy.get(m.ticketId) : undefined;
    const po = m.purchaseOrderId ? poBy.get(m.purchaseOrderId) : undefined;
    const receipt = m.receiptId ? receiptBy.get(m.receiptId) : undefined;
    const count = m.stockCountId ? countBy.get(m.stockCountId) : undefined;
    const ticketRef = t ? { id: t.id, numberLabel: formatTicketNumber(prefix, t.number) } : null;
    const poRef = po ? { id: po.id, numberLabel: formatPoNumber(po.number) } : null;
    const countRef = count ? { id: count.id, label: stockCountLabel(count) } : null;
    const inv = m.invoiceId ? invoiceBy.get(m.invoiceId) : undefined;
    const cn = m.refundId ? refundBy.get(m.refundId) : undefined;
    const invoiceRef = inv ? { id: inv.id, numberDisplay: inv.numberDisplay } : null;
    const creditNoteRef = cn ? { id: cn.id, numberDisplay: cn.numberDisplay ?? '' } : null;
    const type = ticketRef
      ? 'ticket'
      : poRef
        ? 'purchase_order'
        : countRef
          ? 'stock_count'
          : m.importBatchId
            ? 'import'
            : creditNoteRef
              ? 'credit_note'
              : invoiceRef
                ? 'invoice'
                : 'none';
    const label = creditNoteRef && type === 'credit_note'
      ? creditNoteRef.numberDisplay
      : invoiceRef && type === 'invoice'
        ? invoiceRef.numberDisplay
        : ticketRef
      ? ticketRef.numberLabel
      : poRef
        ? `${poRef.numberLabel}${receipt ? ` · Receipt ${receipt.number}` : ''}`
        : countRef
          ? countRef.label
          : m.importBatchId
            ? 'Import'
            : null;
    const user: UserRef | null = m.createdByUserId ? (users.get(m.createdByUserId) ?? null) : null;
    return {
      id: m.id,
      product: { id: m.productId, name: p?.name ?? '', sku: p?.sku ?? '' },
      kind: m.kind as StockMovementKind,
      quantity: m.quantity,
      onHandAfter: m.onHandAfter,
      ...(canViewCost ? { unitCostMinor: m.unitCostMinor, valueMinor: movementValueMinor(m.quantity, m.unitCostMinor), avgCostAfterMinor: m.avgCostAfterMinor } : {}),
      reason: (m.reason as StockMovementDto['reason']) ?? null,
      note: m.note,
      ref: {
        type,
        label,
        ticket: ticketRef,
        ticketItemId: m.ticketItemId,
        purchaseOrder: poRef,
        receiptNumber: receipt?.number ?? null,
        stockCount: countRef,
        importBatchId: m.importBatchId,
        ...(invoiceRef || creditNoteRef ? { invoice: invoiceRef, invoiceLineId: m.invoiceLineId, creditNote: creditNoteRef } : {}),
      },
      createdBy: user,
      createdAt: m.createdAt.toISOString(),
    };
  });
}

/** Adjustments, manual receive, the ledger, Settings → Inventory and the integrity check. */
@Injectable()
export class StockService {
  private readonly logger = new Logger('StockIntegrity');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ProductsService) private readonly products: ProductsService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private async writeResponse(tx: ScopedTx, actor: Actor, productId: string, movementId: string | null, warnings: StockWarning[]): Promise<StockWriteResponse> {
    const shop = await loadShopInfo(tx);
    const product = await this.products.detail(tx, actor, productId, shop.currency);
    const row = movementId ? await tx.stockMovement.findFirst({ where: { id: movementId } }) : null;
    const [movement] = row ? await movementDtos(tx, [row], hasPermission(actor.role, 'inventory.view_cost'), shop.prefix) : [];
    return { product, movement: movement ?? null, warnings };
  }

  private async repeat(tx: ScopedTx, actor: Actor, prior: string): Promise<StockWriteResponse> {
    if (prior.startsWith(NO_MOVEMENT)) return this.writeResponse(tx, actor, prior.slice(NO_MOVEMENT.length), null, []);
    const m = await tx.stockMovement.findFirst({ where: { id: prior }, select: { productId: true } });
    if (!m) throw notFound();
    return this.writeResponse(tx, actor, m.productId, prior, []);
  }

  /**
   * Locks the product (level 4f). An untracked product will have tracking turned on, a catalogue write: the `products`
   * counter (level 1b) is taken first and bumped (CSV import previews are checked against it). If tracking was switched
   * off between the unlocked read and the lock, the transaction reruns.
   */
  private async lockedProduct(tx: ScopedTx, actor: Actor, id: string) {
    const before = await tx.product.findFirst({ where: { id }, select: { trackStock: true } });
    if (!before) throw apiError('PRODUCT_NOT_FOUND');
    if (!before.trackStock) await lockProductCatalogue(tx, actor.shopId);
    await lockProducts(tx, [id]);
    const p = await tx.product.findFirst({ where: { id }, select: { id: true, name: true, trackStock: true } });
    if (!p) throw apiError('PRODUCT_NOT_FOUND');
    if (!p.trackStock && before.trackStock) throw new TxRetryError('tracking switched off meanwhile');
    return p;
  }

  private async trackingOn(tx: ScopedTx, productId: string) {
    await turnTrackingOn(tx, [productId]);
    await bumpProductCatalogue(tx);
  }

  /** AD1: ADD/REMOVE/SET → ADJUSTMENT (SET as CORRECTION; variance 0 writes nothing). Lock order: key → product → level. */
  async adjust(actor: Actor, productId: string, input: AdjustData, key: string | undefined): Promise<StockWriteResponse> {
    return this.db(actor).tx(async (tx) => {
      const prior = await claimIdempotencyKey(tx, actor, 'stock.adjust', key);
      if (prior) return this.repeat(tx, actor, prior);
      const p = await this.lockedProduct(tx, actor, productId);
      const warnings: StockWarning[] = [];
      const current = (await onHandOf(tx, [productId])).get(productId) ?? 0;
      const quantity = input.mode === 'ADD' ? input.quantity : input.mode === 'REMOVE' ? -input.quantity : input.countedQuantity - current;
      if (quantity === 0) {
        await finishIdempotencyKey(tx, actor, 'stock.adjust', key, `${NO_MOVEMENT}${productId}`);
        return this.writeResponse(tx, actor, productId, null, []);
      }
      if (input.mode === 'REMOVE' && current + quantity < 0) {
        throw apiError('ADJUSTMENT_BELOW_ZERO', { available: String(current) }, undefined, { available: current });
      }
      if (!p.trackStock) {
        await this.trackingOn(tx, productId);
        warnings.push({ code: 'TRACKING_TURNED_ON', productId, name: p.name, onHandAfter: current + quantity });
      }
      let applied;
      try {
        applied = await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId, preventNegative: input.mode === 'REMOVE' }, [
          {
            productId,
            kind: 'ADJUSTMENT',
            quantity,
            // SET is a CORRECTION: COUNT rows belong to stock takes (stock_movements_count_check).
            reason: input.mode === 'SET' ? 'CORRECTION' : input.reason,
            note: input.note ?? null,
          },
        ]);
      } catch (e) {
        if (e instanceof InsufficientStockError) {
          const available = e.shortParts[0]?.available ?? 0;
          throw apiError('ADJUSTMENT_BELOW_ZERO', { available: String(available) }, undefined, { available });
        }
        rethrowStockRace(e);
      }
      const m = applied[0]!;
      if (m.onHandAfter < 0) warnings.push({ code: 'STOCK_NEGATIVE', productId, name: p.name, onHandAfter: m.onHandAfter });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'stock.adjusted',
        entityId: productId,
        after: { kind: m.kind, quantity, reason: input.mode === 'SET' ? 'CORRECTION' : input.reason, movementId: m.movementId },
      });
      await finishIdempotencyKey(tx, actor, 'stock.adjust', key, m.movementId);
      return this.writeResponse(tx, actor, productId, m.movementId, warnings);
    });
  }

  /** AD2: MANUAL_RECEIVE; a cost (view_cost only) moves the average; tracking turns on. */
  async receive(actor: Actor, productId: string, input: ReceiveData, key: string | undefined): Promise<StockWriteResponse> {
    const hasCost = input.unitCost !== undefined && input.unitCost !== null;
    if (hasCost && !hasPermission(actor.role, 'inventory.view_cost')) {
      throw new ApiException(403, 'FORBIDDEN', 'You can’t enter a cost.', [{ path: ['unitCost'], message: 'Needs inventory.view_cost' }]);
    }
    return this.db(actor).tx(async (tx) => {
      const prior = await claimIdempotencyKey(tx, actor, 'stock.receive', key);
      if (prior) return this.repeat(tx, actor, prior);
      const shop = await loadShopInfo(tx);
      if (hasCost && input.unitCost!.currency !== shop.currency) throw validationFailed([{ path: ['unitCost', 'currency'], message: `Use ${shop.currency}` }]);
      if (input.supplierId) {
        const s = await tx.supplier.findFirst({ where: { id: input.supplierId }, select: { id: true } });
        if (!s) throw notFound('Supplier not found');
      }
      const p = await this.lockedProduct(tx, actor, productId);
      const warnings: StockWarning[] = [];
      if (!p.trackStock) await this.trackingOn(tx, productId);
      const cost = hasCost ? input.unitCost!.amountMinor : null;
      const [m] = await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId }, [
        { productId, kind: 'MANUAL_RECEIVE', quantity: input.quantity, unitCostMinor: cost, note: input.note ?? null },
      ]).catch(rethrowStockRace);
      if (!p.trackStock) warnings.push({ code: 'TRACKING_TURNED_ON', productId, name: p.name, onHandAfter: m!.onHandAfter });
      if (cost === 0) warnings.push({ code: 'ZERO_COST_RECEIPT', productId, name: p.name, onHandAfter: m!.onHandAfter });
      if (m!.onHandAfter < 0) warnings.push({ code: 'STOCK_NEGATIVE', productId, name: p.name, onHandAfter: m!.onHandAfter });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'stock.received_manual',
        entityId: productId,
        after: { quantity: input.quantity, unitCostMinor: cost, supplierId: input.supplierId ?? null, movementId: m!.movementId },
      });
      await finishIdempotencyKey(tx, actor, 'stock.receive', key, m!.movementId);
      return this.writeResponse(tx, actor, productId, m!.movementId, warnings);
    });
  }

  // ---------- Ledger ----------

  private async movementWhere(tx: ScopedTx, q: StockMovementListQuery): Promise<Prisma.Sql[]> {
    const where: Prisma.Sql[] = [Prisma.sql`m."shopId" = app_current_shop_id()`];
    if (q.productId) where.push(Prisma.sql`m."productId" = ${q.productId}`);
    if (q.kind) where.push(Prisma.sql`m."kind" = ${q.kind}`);
    if (q.userId) where.push(Prisma.sql`m."createdByUserId" = ${q.userId}`);
    if (q.from || q.to) {
      const shop = await loadShopInfo(tx);
      const range = localRange(q.from ?? '2000-01-01', q.to ?? '2999-12-31', shop.timezone);
      if (q.from) where.push(Prisma.sql`m."createdAt" >= ${range.start.toISOString()}::timestamp`);
      if (q.to) where.push(Prisma.sql`m."createdAt" < ${range.end.toISOString()}::timestamp`);
    }
    return where;
  }

  async movements(actor: Actor, q: StockMovementListQuery): Promise<StockMovementListResponse> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const where = await this.movementWhere(tx, q);
      const after = decodeKeyset(q.cursor, ['date', 'string']);
      if (after) where.push(Prisma.sql`(m."createdAt", m."seq") < (${(after[0] as Date).toISOString()}::timestamp, ${BigInt(after[1] as string)})`);
      const rows = await tx.$queryRaw<StockMovement[]>`
        SELECT m.* FROM "stock_movements" m WHERE ${Prisma.join(where, ' AND ')}
         ORDER BY m."createdAt" DESC, m."seq" DESC LIMIT ${q.limit + 1}`;
      const page = rows.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: await movementDtos(tx, page, hasPermission(actor.role, 'inventory.view_cost'), shop.prefix),
        nextCursor: rows.length > q.limit && last ? encodeKeyset([last.createdAt.toISOString(), String(last.seq)]) : null,
        hasAny: await hasAnyRows({ itemCount: page.length, cursor: q.cursor }, () => tx.stockMovement.findFirst({ select: { id: true } })),
      };
    });
  }

  async exportCsv(actor: Actor, q: StockMovementListQuery): Promise<{ filename: string; body: string }> {
    const canViewCost = hasPermission(actor.role, 'inventory.view_cost');
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const where = await this.movementWhere(tx, q);
      const rows = await tx.$queryRaw<StockMovement[]>`
        SELECT m.* FROM "stock_movements" m WHERE ${Prisma.join(where, ' AND ')}
         ORDER BY m."createdAt" DESC, m."seq" DESC LIMIT ${MAX_MOVEMENT_EXPORT_ROWS + 1}`;
      if (rows.length > MAX_MOVEMENT_EXPORT_ROWS) throw apiError('EXPORT_TOO_LARGE', { limit: MAX_MOVEMENT_EXPORT_ROWS.toLocaleString('en-US') });
      const dtos = await movementDtos(tx, rows, canViewCost, shop.prefix);
      const header = [...STOCK_MOVEMENT_CSV_COLUMNS, ...(canViewCost ? STOCK_MOVEMENT_CSV_COST_COLUMNS : [])];
      const money = (v: number | null | undefined) => (v === null || v === undefined ? '' : (v / 100).toFixed(2));
      const body = csvDocument(
        header,
        dtos.map((m) => [
          m.createdAt,
          m.product.name,
          m.product.sku,
          STOCK_MOVEMENT_KIND_LABELS[m.kind],
          m.quantity,
          m.onHandAfter,
          m.ref.label ?? '',
          m.createdBy?.name ?? 'System',
          m.reason ?? '',
          m.note ?? '',
          ...(canViewCost ? [money(m.unitCostMinor), money(m.valueMinor)] : []),
        ]),
      );
      return { filename: `stock-movements-${new Date().toISOString().slice(0, 10)}.csv`, body };
    });
  }

  // ---------- Settings → Inventory ----------

  private settingsDto(s: { preventNegativeStock: boolean; lowStockDigestEnabled: boolean; skuPrefixPart: string; skuPrefixAccessory: string; version: number; updatedAt: Date }): InventorySettings {
    return {
      preventNegativeStock: s.preventNegativeStock,
      lowStockDigestEnabled: s.lowStockDigestEnabled,
      skuPrefixPart: s.skuPrefixPart,
      skuPrefixAccessory: s.skuPrefixAccessory,
      version: s.version,
      updatedAt: s.updatedAt.toISOString(),
    };
  }

  async getSettings(actor: Actor): Promise<InventorySettings> {
    return this.db(actor).tx(async (tx) => {
      const s = await tx.shopInventorySettings.findFirst();
      if (!s) throw notFound();
      return this.settingsDto(s);
    });
  }

  async updateSettings(actor: Actor, input: UpdateInventorySettingsInput): Promise<InventorySettings> {
    return this.db(actor).tx(async (tx) => {
      const s = await tx.shopInventorySettings.findFirst();
      if (!s) throw notFound();
      if (s.version !== input.version) throw new ApiException(409, 'STALE_RECORD', 'These settings were changed by someone else. Reload and try again.');
      const { version: _v, ...fields } = input;
      const diff = changedFields(
        { preventNegativeStock: s.preventNegativeStock, lowStockDigestEnabled: s.lowStockDigestEnabled, skuPrefixPart: s.skuPrefixPart, skuPrefixAccessory: s.skuPrefixAccessory },
        fields,
      );
      if (!diff) return this.settingsDto(s);
      const updated = await tx.shopInventorySettings.updateMany({ where: { id: s.id, version: input.version }, data: { ...diff.after, version: { increment: 1 } } });
      if (updated.count !== 1) throw new ApiException(409, 'STALE_RECORD', 'These settings were changed by someone else. Reload and try again.');
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'shop.inventory_settings_updated', entityId: actor.shopId, ...diff });
      return this.settingsDto((await tx.shopInventorySettings.findFirst())!);
    });
  }

  // ---------- Integrity (SL2) ----------

  /**
   * SL2.2 `stock-integrity-check`: Σ movements vs on-hand for one shop or (null) every shop. Logs an ERROR per
   * mismatch with shop and product ids and never fixes anything. For the daily job (`runDaily` / worker step).
   * One shop runs inside that shop's tenant transaction (review S8: the single-shop function refuses the app role
   * without a tenant context); every shop uses the all-shops scan, which refuses a tenant transaction.
   */
  async integrityCheck(shopId: string | null = null): Promise<StockIntegrityProblem[]> {
    const problems =
      shopId === null
        ? await stockIntegrityCheck(this.prisma.base, null)
        : await this.prisma.forShop({ shopId }).tx((tx) => stockIntegrityCheck(tx, shopId));
    for (const p of problems) {
      this.logger.error(`Stock ledger mismatch shop=${p.shopId} product=${p.productId} location=${p.locationId} onHand=${p.onHand} ledger=${p.ledger}`);
    }
    return problems;
  }

  /** 403 helper for the receive route's cost (kept for symmetry with products). */
  static requireCost(actor: Actor): void {
    if (!hasPermission(actor.role, 'inventory.view_cost')) throw forbidden();
  }
}
