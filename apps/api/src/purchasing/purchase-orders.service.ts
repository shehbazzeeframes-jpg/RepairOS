import { Inject, Injectable } from '@nestjs/common';
import {
  CancelPurchaseOrderInput as CancelSchema,
  CreatePurchaseOrderInput as CreateSchema,
  type FromLowStockResponse,
  formatPhone,
  formatPoNumber,
  FromLowStockInput as FromLowStockSchema,
  hasPermission,
  MAX_PO_LINES,
  MAX_STOCK_QUANTITY,
  PO_PRINT_TAX_NOTE,
  type PurchaseOrderDetail,
  type PurchaseOrderPrefill,
  type PurchaseOrderPrefillQuery,
  type PurchaseOrderListQuery,
  type PurchaseOrderListResponse,
  type PurchaseOrderPrintData,
  type PurchaseOrderStatus,
  type PurchaseOrderVersionInput,
  ReceivePurchaseOrderInput as ReceiveSchema,
  type ReceivePurchaseOrderResponse,
  type StockWarning,
  statusAfterReceipt,
  UpdatePurchaseOrderInput as UpdateSchema,
} from '@repairos/contracts';
import { applyStockMovements, nextPurchaseOrderNumber, Prisma, type PurchaseOrder, type PurchaseOrderLine, type ScopedTx, TxRetryError } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { decodeKeyset, encodeKeyset } from '../common/cursor';
import { ApiException, apiError, type ApiIssue, forbidden, notFound, validationFailed } from '../common/errors';
import { FileStorageService } from '../files/storage.service';
import { PrismaService } from '../prisma/prisma.service';
import { ensurePrintSettings } from '../print/print-defaults';
import { lockProducts, lockPurchaseOrder, lockPurchaseOrderLines } from '../repair/locks';
import { loadShopInfo, type ShopInfo } from '../repair/read';
import { dateColumn, defaultUnitCosts, poDetail, poSummaries, type PoViewer, poViewer, visiblePo } from './po-read';
import {
  checkIdempotencyKey,
  claimIdempotencyKey,
  finishIdempotencyKey,
  lockLinesOf,
  lockPurchaseOrders,
  shareProducts,
  shareSuppliers,
} from './po-locks';
import { hasAnyRows } from '../common/has-any';

export type CreatePurchaseOrderData = ReturnType<typeof CreateSchema.parse>;
export type UpdatePurchaseOrderData = ReturnType<typeof UpdateSchema.parse>;
export type ReceivePurchaseOrderData = ReturnType<typeof ReceiveSchema.parse>;
export type FromLowStockData = ReturnType<typeof FromLowStockSchema.parse>;
export type CancelPurchaseOrderData = ReturnType<typeof CancelSchema.parse>;
type LineInput = CreatePurchaseOrderData['lines'][number];

const STALE = 'Someone else changed this purchase order. Reload to see their changes.';
/** Line and PO totals are int4 columns. */
const MAX_TOTAL_MINOR = 2_147_483_647;
/** purchase_order_lines.qtyReceived CHECK (over-receipts included). */
const MAX_QTY_RECEIVED = 999_999;

interface ProductForLine {
  id: string;
  name: string;
  costMinor: number | null;
  supplierSku: string | null;
  archivedAt: Date | null;
}

/** A line as it will be stored. `id` set = an existing line. */
interface LinePlan {
  id?: string;
  productId: string;
  description: string;
  supplierSku: string | null;
  qtyOrdered: number;
  unitCostMinor: number;
}

const stale = () => new ApiException(409, 'STALE_RECORD', STALE);
const stateInvalid = (message?: string) => apiError('PO_STATE_INVALID', undefined, message);

/** Story §8 PO1–PO5 and §9 LS4: purchase orders, receiving and create-from-low-stock. */
@Injectable()
export class PurchaseOrdersService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Reads ----------

  async list(actor: Actor, q: PurchaseOrderListQuery): Promise<PurchaseOrderListResponse> {
    const viewer = poViewer(actor.role);
    const after = decodeKeyset(q.cursor, ['date', 'string']) as [Date, string] | null;
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const where: Prisma.Sql[] = [Prisma.sql`po."shopId" = ${actor.shopId}`];
      const statuses: PurchaseOrderStatus[] =
        q.status === 'open' ? ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'] : q.status === 'all' ? ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED'] : [q.status];
      // R1: receive-only users never see DRAFTs.
      const visible = viewer.canManage ? statuses : statuses.filter((s) => s !== 'DRAFT');
      // Sprint 6 (G17): what this viewer may see at all (receive-only users: no DRAFTs).
      const probe = () => tx.purchaseOrder.findFirst({ where: viewer.canManage ? {} : { status: { not: 'DRAFT' } }, select: { id: true } });
      if (visible.length === 0) return { items: [], nextCursor: null, hasAny: await hasAnyRows({ itemCount: 0 }, probe) };
      where.push(Prisma.sql`po."status" = ANY(${visible}::text[])`);
      if (q.supplierId) where.push(Prisma.sql`po."supplierId" = ${q.supplierId}`);
      if (q.productId) {
        where.push(Prisma.sql`EXISTS (SELECT 1 FROM "purchase_order_lines" l WHERE l."purchaseOrderId" = po."id" AND l."shopId" = po."shopId" AND l."productId" = ${q.productId})`);
      }
      if (q.from) where.push(Prisma.sql`(po."orderedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${shop.timezone})::date >= ${q.from}::date`);
      if (q.to) where.push(Prisma.sql`(po."orderedAt" AT TIME ZONE 'UTC' AT TIME ZONE ${shop.timezone})::date <= ${q.to}::date`);
      if (q.q) {
        const like = Prisma.sql`'%' || app_like_escape(${q.q}) || '%'`;
        const byNumber = /^(?:po-?)?\s*0*(\d{1,9})$/i.exec(q.q);
        const productMatch = Prisma.sql`EXISTS (SELECT 1 FROM "purchase_order_lines" l JOIN "products" p ON p."id" = l."productId" AND p."shopId" = l."shopId"
          WHERE l."purchaseOrderId" = po."id" AND l."shopId" = po."shopId" AND (l."description" ILIKE ${like} OR p."name" ILIKE ${like} OR p."sku" ILIKE ${like}))`;
        where.push(byNumber ? Prisma.sql`(po."number" = ${Number(byNumber[1])}::int OR ${productMatch})` : productMatch);
      }
      if (after) where.push(Prisma.sql`(po."createdAt" < ${after[0]} OR (po."createdAt" = ${after[0]} AND po."id" COLLATE "C" < ${after[1]}))`);
      const ids = await tx.$queryRaw<{ id: string }[]>`
        SELECT po."id" FROM "purchase_orders" po WHERE ${Prisma.join(where, ' AND ')}
         ORDER BY po."createdAt" DESC, po."id" COLLATE "C" DESC LIMIT ${q.limit + 1}`;
      const page = ids.slice(0, q.limit).map((r) => r.id);
      const rows = await tx.purchaseOrder.findMany({ where: { id: { in: page } } });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = page.map((id) => byId.get(id)!).filter(Boolean);
      const items = await poSummaries(tx, ordered, shop, viewer);
      const last = ordered[ordered.length - 1];
      return {
        items,
        nextCursor: ids.length > q.limit && last ? encodeKeyset([last.createdAt.toISOString(), last.id]) : null,
        hasAny: await hasAnyRows({ itemCount: items.length, cursor: q.cursor }, probe),
      };
    });
  }

  /** Sprint 6 (IR2.3, G21): the new-PO form prefill. Reads only; one product read + the default-cost read. */
  async prefill(actor: Actor, q: PurchaseOrderPrefillQuery): Promise<PurchaseOrderPrefill> {
    const viewer = poViewer(actor.role);
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const supplierRow = q.supplierId ? await tx.supplier.findFirst({ where: { id: q.supplierId, archivedAt: null }, select: { id: true, name: true } }) : null;
      const ids = q.lines.map((l) => l.productId);
      const products = ids.length
        ? await tx.product.findMany({ where: { id: { in: ids }, archivedAt: null }, select: { id: true, name: true, sku: true, supplierSku: true, costMinor: true } })
        : [];
      const byId = new Map(products.map((p) => [p.id, p]));
      const costs = supplierRow && viewer.canViewCost ? await defaultUnitCosts(tx, supplierRow.id, products) : new Map<string, number>();
      const lines = q.lines.flatMap((l) => {
        const p = byId.get(l.productId);
        if (!p) return [];
        const cost = viewer.canViewCost ? (costs.get(p.id) ?? p.costMinor ?? 0) : null;
        return [
          {
            productId: p.id,
            name: p.name,
            sku: p.sku,
            supplierSku: p.supplierSku,
            quantity: l.quantity,
            ...(cost !== null ? { unitCost: { amountMinor: cost, currency: shop.currency } } : {}),
          },
        ];
      });
      return { supplier: supplierRow ? { id: supplierRow.id, name: supplierRow.name, archived: false } : null, lines, skipped: q.lines.length - lines.length };
    });
  }

  async get(actor: Actor, id: string): Promise<PurchaseOrderDetail> {
    return this.db(actor).tx(async (tx) => poDetail(tx, id, await loadShopInfo(tx), poViewer(actor.role)));
  }

  async printData(actor: Actor, id: string, now = new Date()): Promise<PurchaseOrderPrintData> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const po = await tx.purchaseOrder.findFirst({ where: { id } });
      if (!po) throw notFound('This purchase order does not exist.');
      const [supplier, lines, settings, shopRow] = await Promise.all([
        tx.supplier.findFirstOrThrow({ where: { id: po.supplierId } }),
        tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: id }, orderBy: [{ position: 'asc' }, { id: 'asc' }] }),
        ensurePrintSettings(tx, shop),
        tx.shop.findFirstOrThrow({ where: { id: actor.shopId } }),
      ]);
      const products = await tx.product.findMany({ where: { id: { in: lines.map((l) => l.productId) } }, select: { id: true, sku: true } });
      const skuOf = new Map(products.map((p) => [p.id, p.sku]));
      const logo = settings.logoAttachmentId ? await tx.attachment.findFirst({ where: { id: settings.logoAttachmentId, deletedAt: null } }) : null;
      const numberLabel = formatPoNumber(po.number);
      const addressLines = [shopRow.addressLine1, shopRow.addressLine2, [shopRow.city, shopRow.region, shopRow.postcode].filter(Boolean).join(' ')].filter(
        (x): x is string => !!x && x.trim() !== '',
      );
      return {
        document: 'purchase_order',
        generatedAt: now.toISOString(),
        paperSize: settings.paperSize === 'LETTER' ? 'LETTER' : 'A4',
        shop: {
          name: shop.name,
          country: shop.country,
          currency: shop.currency,
          locale: shop.locale,
          timezone: shop.timezone,
          logoUrl: logo ? (await this.storage.signedUrl(actor.shopId, logo.storageKey)).url : null,
          addressLines,
          phone: shopRow.phone ? formatPhone(shopRow.phone, shop.country) : null,
          vatNumber: shop.country === 'GB' ? settings.vatNumber : null,
          ntn: shop.country === 'PK' ? settings.ntn : null,
          strn: shop.country === 'PK' ? settings.strn : null,
        },
        title: `Purchase order ${numberLabel}`,
        numberLabel,
        status: po.status as PurchaseOrderStatus,
        isDraft: po.status === 'DRAFT',
        orderedAt: po.orderedAt?.toISOString() ?? null,
        expectedAt: po.expectedAt ? po.expectedAt.toISOString().slice(0, 10) : null,
        supplier: {
          name: supplier.name,
          contactName: supplier.contactName,
          email: supplier.email,
          phone: supplier.phone ? formatPhone(supplier.phone, shop.country) : null,
          address: supplier.address,
          accountNumber: supplier.accountNumber,
        },
        lines: lines.map((l) => ({
          supplierSku: l.supplierSku,
          sku: skuOf.get(l.productId) ?? '',
          description: l.description,
          quantity: l.qtyOrdered,
          unitCostMinor: l.unitCostMinor,
          lineTotalMinor: l.lineTotalMinor,
        })),
        totalMinor: po.totalCostMinor,
        taxNote: PO_PRINT_TAX_NOTE,
        supplierNote: po.supplierNote,
      };
    });
  }

  // ---------- Shared write helpers ----------

  private checkCurrency(shop: ShopInfo, path: (string | number)[], currency: string | undefined) {
    if (currency !== undefined && currency !== shop.currency) throw validationFailed([{ path: [...path, 'currency'], message: `Use ${shop.currency}` }]);
  }

  /** Active supplier (400 when unknown / another shop's, 409 SUPPLIER_ARCHIVED). Caller holds it FOR SHARE. */
  private async activeSupplier(tx: ScopedTx, supplierId: string, path: (string | number)[] = ['supplierId']) {
    const s = await tx.supplier.findFirst({ where: { id: supplierId } });
    if (!s) throw validationFailed([{ path, message: 'Choose a supplier' }]);
    if (s.archivedAt) throw apiError('SUPPLIER_ARCHIVED');
    return s;
  }

  /** Products for new lines: exist in this shop (400) and are active (409 PRODUCT_ARCHIVED). */
  private async productsFor(tx: ScopedTx, refs: { productId: string; path: (string | number)[] }[], requireActive: boolean): Promise<Map<string, ProductForLine>> {
    const ids = [...new Set(refs.map((r) => r.productId))];
    const rows = ids.length
      ? await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, costMinor: true, supplierSku: true, archivedAt: true } })
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const missing = refs.filter((r) => !byId.has(r.productId));
    if (missing.length) throw validationFailed(missing.map((r) => ({ path: r.path, message: 'Choose a product' })));
    if (requireActive) {
      const archived = refs.find((r) => byId.get(r.productId)!.archivedAt !== null);
      if (archived) throw new ApiException(409, 'PRODUCT_ARCHIVED', `${byId.get(archived.productId)!.name} is archived. Restore it first.`);
    }
    return byId;
  }

  /** Line and PO totals must fit the int columns (qty ≤ 99,999 × cost ≤ 1,000,000.00 does not). */
  private checkTotals(plans: readonly LinePlan[]): number {
    const issues: ApiIssue[] = [];
    let total = 0;
    plans.forEach((p, i) => {
      const line = p.qtyOrdered * p.unitCostMinor;
      if (line > MAX_TOTAL_MINOR) issues.push({ path: ['lines', i, 'unitCost'], message: 'This line total is too large' });
      total += line;
    });
    if (issues.length) throw validationFailed(issues);
    if (total > MAX_TOTAL_MINOR) throw validationFailed([{ path: ['lines'], message: 'The order total is too large' }]);
    return total;
  }

  private async insertLines(tx: ScopedTx, actor: Actor, poId: string, plans: readonly LinePlan[], firstPosition = 0) {
    if (plans.length === 0) return;
    await tx.purchaseOrderLine.createMany({
      data: plans.map((p, i) => ({
        shopId: actor.shopId,
        purchaseOrderId: poId,
        position: firstPosition + i,
        productId: p.productId,
        description: p.description,
        supplierSku: p.supplierSku,
        qtyOrdered: p.qtyOrdered,
        unitCostMinor: p.unitCostMinor,
        lineTotalMinor: p.qtyOrdered * p.unitCostMinor,
      })),
    });
  }

  private newLinePlan(l: LineInput, product: ProductForLine, defaultCost: number): LinePlan {
    return {
      productId: l.productId,
      description: product.name.slice(0, 200),
      supplierSku: l.supplierSku ?? product.supplierSku?.slice(0, 40) ?? null,
      qtyOrdered: l.qtyOrdered,
      unitCostMinor: l.unitCost?.amountMinor ?? defaultCost,
    };
  }

  private async lockedPo(tx: ScopedTx, id: string, version: number): Promise<PurchaseOrder> {
    if (!(await lockPurchaseOrder(tx, id))) throw notFound('This purchase order does not exist.');
    const po = await tx.purchaseOrder.findFirstOrThrow({ where: { id } });
    if (po.version !== version) throw stale();
    return po;
  }

  // ---------- Create / edit (PO1, PO2) ----------

  async create(actor: Actor, input: CreatePurchaseOrderData, now = new Date()): Promise<PurchaseOrderDetail> {
    const viewer = poViewer(actor.role);
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      // D7: the PO (and its gapless number) exists only from the first save with a line.
      if (input.lines.length === 0) throw apiError('PO_EMPTY');
      input.lines.forEach((l, i) => this.checkCurrency(shop, ['lines', i, 'unitCost'], l.unitCost?.currency));
      // Lock order: supplier (share) → products (share) → PO number (settings row, last).
      await shareSuppliers(tx, [input.supplierId]);
      const supplier = await this.activeSupplier(tx, input.supplierId);
      await shareProducts(
        tx,
        input.lines.map((l) => l.productId),
      );
      const products = await this.productsFor(
        tx,
        input.lines.map((l, i) => ({ productId: l.productId, path: ['lines', i, 'productId'] })),
        true,
      );
      const costs = await defaultUnitCosts(tx, supplier.id, [...products.values()]);
      const plans = input.lines.map((l) => this.newLinePlan(l, products.get(l.productId)!, costs.get(l.productId) ?? 0));
      const total = this.checkTotals(plans);
      const number = await nextPurchaseOrderNumber(tx, actor.shopId);
      const po = await tx.purchaseOrder.create({
        data: {
          shopId: actor.shopId,
          number,
          supplierId: supplier.id,
          status: 'DRAFT',
          expectedAt: dateColumn(input.expectedAt) ?? null,
          supplierNote: input.supplierNote,
          internalNote: input.internalNote,
          totalCostMinor: total,
          createdByUserId: actor.userId,
        },
      });
      await this.insertLines(tx, actor, po.id, plans);
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'purchase_order.created', entityId: po.id, after: { number, supplierId: supplier.id } });
      return poDetail(tx, po.id, shop, viewer, now);
    });
  }

  async update(actor: Actor, id: string, input: UpdatePurchaseOrderData, now = new Date()): Promise<PurchaseOrderDetail> {
    const viewer = poViewer(actor.role);
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      input.lines?.forEach((l, i) => this.checkCurrency(shop, ['lines', i, 'unitCost'], l.unitCost?.currency));
      const pre = await tx.purchaseOrder.findFirst({ where: { id }, select: { supplierId: true } });
      if (!pre) throw notFound('This purchase order does not exist.');
      const supplierChange = input.supplierId !== undefined && input.supplierId !== pre.supplierId;
      // Level 4c before 4d: the new supplier, shared.
      if (supplierChange) await shareSuppliers(tx, [input.supplierId!]);
      const po = await this.lockedPo(tx, id, input.version);
      if (po.supplierId !== pre.supplierId) throw new TxRetryError('purchase order supplier changed before it was locked');
      const status = po.status as PurchaseOrderStatus;
      if (status === 'RECEIVED' || status === 'CANCELLED') throw stateInvalid();
      if (supplierChange) {
        if (status !== 'DRAFT') throw stateInvalid('The supplier is fixed once the order is placed.');
        await this.activeSupplier(tx, input.supplierId!);
      }
      const supplierId = supplierChange ? input.supplierId! : po.supplierId;

      let total = po.totalCostMinor;
      if (input.lines) {
        if (input.lines.length === 0) throw apiError('PO_EMPTY');
        await lockPurchaseOrderLines(tx, id);
        const existing = await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: id } });
        const plans = await this.planEdit(tx, supplierId, id, existing, input.lines);
        total = this.checkTotals(plans);
        const kept = new Set(plans.map((p) => p.id).filter((x): x is string => !!x));
        const removed = existing.filter((l) => !kept.has(l.id));
        if (removed.some((l) => l.qtyReceived > 0)) throw validationFailed([{ path: ['lines'], message: "Lines with received units can't be removed" }]);
        if (removed.length) await tx.purchaseOrderLine.deleteMany({ where: { id: { in: removed.map((l) => l.id) } } });
        const byId = new Map(existing.map((l) => [l.id, l]));
        for (const [position, p] of plans.entries()) {
          if (!p.id) continue;
          const ex = byId.get(p.id)!;
          const lineTotalMinor = p.qtyOrdered * p.unitCostMinor;
          if (ex.position !== position || ex.qtyOrdered !== p.qtyOrdered || ex.unitCostMinor !== p.unitCostMinor || ex.supplierSku !== p.supplierSku) {
            await tx.purchaseOrderLine.update({ where: { id: p.id }, data: { position, qtyOrdered: p.qtyOrdered, unitCostMinor: p.unitCostMinor, lineTotalMinor, supplierSku: p.supplierSku } });
          }
        }
        const fresh = plans.map((p, position) => ({ p, position })).filter((x) => !x.p.id);
        for (const { p, position } of fresh) await this.insertLines(tx, actor, id, [p], position);
      }
      await tx.purchaseOrder.update({
        where: { id },
        data: {
          supplierId,
          expectedAt: dateColumn(input.expectedAt),
          supplierNote: input.supplierNote,
          internalNote: input.internalNote,
          totalCostMinor: total,
          version: { increment: 1 },
        },
      });
      return poDetail(tx, id, shop, viewer, now);
    });
  }

  /**
   * PO2 edit rules for the complete new line list: existing lines (by id, or by product when the id is omitted) keep
   * their product; quantity ≥ received (400); new lines need an active product and default their cost (PO1.2).
   * Caller holds the PO and its lines.
   */
  private async planEdit(tx: ScopedTx, supplierId: string, poId: string, existing: PurchaseOrderLine[], lines: LineInput[]): Promise<LinePlan[]> {
    const byId = new Map(existing.map((l) => [l.id, l]));
    const referenced = new Set(lines.map((l) => l.id).filter((x): x is string => !!x));
    const unreferencedByProduct = new Map(existing.filter((l) => !referenced.has(l.id)).map((l) => [l.productId, l]));
    const issues: ApiIssue[] = [];
    const matched = lines.map((l, i) => {
      if (l.id) {
        const ex = byId.get(l.id);
        if (!ex) issues.push({ path: ['lines', i, 'id'], message: 'This line is not on the order' });
        else if (ex.productId !== l.productId) issues.push({ path: ['lines', i, 'productId'], message: "A line's product can't be changed" });
        return ex;
      }
      const ex = unreferencedByProduct.get(l.productId);
      if (ex) unreferencedByProduct.delete(l.productId);
      return ex;
    });
    if (issues.length) throw validationFailed(issues);
    lines.forEach((l, i) => {
      const ex = matched[i];
      if (ex && l.qtyOrdered < ex.qtyReceived) issues.push({ path: ['lines', i, 'qtyOrdered'], message: `${ex.qtyReceived} received; can't go lower` });
    });
    if (issues.length) throw validationFailed(issues);

    const newRefs = lines.map((l, i) => ({ l, i })).filter(({ i }) => !matched[i]);
    await shareProducts(
      tx,
      newRefs.map(({ l }) => l.productId),
    );
    const products = await this.productsFor(
      tx,
      newRefs.map(({ l, i }) => ({ productId: l.productId, path: ['lines', i, 'productId'] })),
      true,
    );
    const costs = await defaultUnitCosts(tx, supplierId, [...products.values()], poId);
    return lines.map((l, i) => {
      const ex = matched[i];
      if (!ex) return this.newLinePlan(l, products.get(l.productId)!, costs.get(l.productId) ?? 0);
      return {
        id: ex.id,
        productId: ex.productId,
        description: ex.description,
        supplierSku: l.supplierSku,
        qtyOrdered: l.qtyOrdered,
        unitCostMinor: l.unitCost?.amountMinor ?? ex.unitCostMinor,
      };
    });
  }

  // ---------- Transitions (PO2) ----------

  async order(actor: Actor, id: string, input: PurchaseOrderVersionInput, now = new Date()): Promise<PurchaseOrderDetail> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const po = await this.lockedPo(tx, id, input.version);
      if (po.status !== 'DRAFT') throw stateInvalid();
      if ((await tx.purchaseOrderLine.count({ where: { purchaseOrderId: id } })) === 0) throw apiError('PO_EMPTY');
      await tx.purchaseOrder.update({ where: { id }, data: { status: 'ORDERED', orderedAt: now, version: { increment: 1 } } });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'purchase_order.ordered', entityId: id, after: { number: po.number, supplierId: po.supplierId } });
      return poDetail(tx, id, shop, poViewer(actor.role), now);
    });
  }

  async cancel(actor: Actor, id: string, input: CancelPurchaseOrderData, now = new Date()): Promise<PurchaseOrderDetail> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const po = await this.lockedPo(tx, id, input.version);
      if (po.status !== 'DRAFT' && po.status !== 'ORDERED') throw stateInvalid();
      if ((await tx.purchaseOrderLine.count({ where: { purchaseOrderId: id, qtyReceived: { gt: 0 } } })) > 0) throw stateInvalid();
      await tx.purchaseOrder.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: now, version: { increment: 1 } } });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'purchase_order.cancelled',
        entityId: id,
        before: { status: po.status },
        after: { number: po.number, supplierId: po.supplierId, reasonGiven: !!input.reason },
      });
      return poDetail(tx, id, shop, poViewer(actor.role), now);
    });
  }

  /** C29 "Close without the rest": PARTIALLY_RECEIVED → RECEIVED with `closedShort`; open quantities stop counting as on order. */
  async close(actor: Actor, id: string, input: PurchaseOrderVersionInput, now = new Date()): Promise<PurchaseOrderDetail> {
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const po = await this.lockedPo(tx, id, input.version);
      if (po.status !== 'PARTIALLY_RECEIVED') throw stateInvalid();
      const lines = await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: id }, select: { qtyOrdered: true, qtyReceived: true } });
      const shortUnits = lines.reduce((n, l) => n + Math.max(l.qtyOrdered - l.qtyReceived, 0), 0);
      await tx.purchaseOrder.update({ where: { id }, data: { status: 'RECEIVED', closedShort: true, receivedAt: now, version: { increment: 1 } } });
      await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'purchase_order.closed', entityId: id, after: { number: po.number, supplierId: po.supplierId, shortUnits } });
      return poDetail(tx, id, shop, poViewer(actor.role), now);
    });
  }

  // ---------- Receive (PO3, R1, C26, C29, C30) ----------

  /**
   * One transaction, in the lock order: Idempotency-Key → PO → PO lines → receipt insert → products (tracking on) →
   * stock levels (`applyStockMovements`, which also moves the average cost). A repeat of the key returns the first
   * receipt (`created: false`).
   */
  async receive(
    actor: Actor,
    id: string,
    input: ReceivePurchaseOrderData,
    rawKey: string | undefined,
    now = new Date(),
  ): Promise<{ response: ReceivePurchaseOrderResponse; created: boolean }> {
    const key = checkIdempotencyKey(rawKey);
    const viewer = poViewer(actor.role);
    if (!viewer.canReceive) throw forbidden();
    return this.db(actor).tx(async (tx) => {
      if (key) {
        const prior = await claimIdempotencyKey(tx, actor, 'po.receipt', key, now);
        if (prior) return { response: await this.repeatReceipt(tx, id, prior, viewer, now), created: false };
      }
      const shop = await loadShopInfo(tx);
      if (!(await lockPurchaseOrder(tx, id))) throw notFound('This purchase order does not exist.');
      const po = await visiblePo(tx, id, viewer);
      const status = po.status as PurchaseOrderStatus;
      // Version first: a receipt that raced another one reloads (STALE_RECORD) and sees the new remaining quantities.
      if (po.version !== input.version) throw stale();
      if (status !== 'DRAFT' && status !== 'ORDERED' && status !== 'PARTIALLY_RECEIVED') throw stateInvalid();

      await lockPurchaseOrderLines(tx, id);
      const lines = await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: id }, orderBy: [{ position: 'asc' }, { id: 'asc' }] });
      const lineById = new Map(lines.map((l) => [l.id, l]));
      // Cost entered on the receipt: only managers who see costs (R1); everyone else receives at the line cost.
      const costAllowed = viewer.canManage && viewer.canViewCost;
      const issues: ApiIssue[] = [];
      const overIssues: ApiIssue[] = [];
      const take: { line: PurchaseOrderLine; quantity: number; unitCostMinor: number }[] = [];
      input.lines.forEach((r, i) => {
        const line = lineById.get(r.lineId);
        if (!line) {
          issues.push({ path: ['lines', i, 'lineId'], message: 'This line is not on the order' });
          return;
        }
        if (r.unitCost && costAllowed) this.checkCurrency(shop, ['lines', i, 'unitCost'], r.unitCost.currency);
        if (r.quantity === 0) return;
        const after = line.qtyReceived + r.quantity;
        if (after > MAX_QTY_RECEIVED) issues.push({ path: ['lines', i, 'quantity'], message: 'Too many units on this line' });
        if (after > line.qtyOrdered) overIssues.push({ path: ['lines', i, 'quantity'], message: `${after - line.qtyOrdered} more than ordered` });
        take.push({ line, quantity: r.quantity, unitCostMinor: costAllowed && r.unitCost ? r.unitCost.amountMinor : line.unitCostMinor });
      });
      if (issues.length) throw validationFailed(issues);
      if (take.length === 0) throw validationFailed([{ path: ['lines'], message: 'Enter a quantity to receive' }]);
      // PO3.2: receiving more than ordered needs a confirmation (receivers too, G4).
      if (overIssues.length && !input.confirmOver) throw new ApiException(409, 'CONFLICT', 'Some lines are more than ordered. Confirm to receive anyway.', overIssues);

      const last = await tx.purchaseOrderReceipt.findFirst({ where: { purchaseOrderId: id }, orderBy: { number: 'desc' }, select: { number: true } });
      const receipt = await tx.purchaseOrderReceipt.create({
        data: { shopId: actor.shopId, purchaseOrderId: id, number: (last?.number ?? 0) + 1, note: input.note, receivedByUserId: actor.userId, createdAt: now },
      });

      // Level 4f: tracking turns on with the first receipt (C19); the helper then re-locks the same rows.
      const productIds = [...new Set(take.map((t) => t.line.productId))];
      await lockProducts(tx, productIds);
      const untracked = await tx.product.findMany({ where: { id: { in: productIds }, trackStock: false }, select: { id: true } });
      if (untracked.length) {
        await tx.product.updateMany({ where: { id: { in: untracked.map((p) => p.id) } }, data: { trackStock: true, version: { increment: 1 } } });
      }
      const applied = await applyStockMovements(
        tx,
        { shopId: actor.shopId, userId: actor.userId },
        take.map((t) => ({
          productId: t.line.productId,
          kind: 'RECEIVE_PO' as const,
          quantity: t.quantity,
          unitCostMinor: t.unitCostMinor,
          purchaseOrderId: id,
          purchaseOrderLineId: t.line.id,
          receiptId: receipt.id,
        })),
      );
      for (const t of take) await tx.purchaseOrderLine.update({ where: { id: t.line.id }, data: { qtyReceived: { increment: t.quantity } } });
      const received = new Map(take.map((t) => [t.line.id, t.quantity]));
      const nextStatus = statusAfterReceipt(lines.map((l) => ({ qtyOrdered: l.qtyOrdered, qtyReceived: l.qtyReceived + (received.get(l.id) ?? 0) })));
      await tx.purchaseOrder.update({
        where: { id },
        data: {
          status: nextStatus,
          ...(status === 'DRAFT' ? { orderedAt: now } : {}),
          ...(nextStatus === 'RECEIVED' ? { receivedAt: now } : {}),
          version: { increment: 1 },
        },
      });
      // C29: receiving a DRAFT marks it ordered first.
      if (status === 'DRAFT') {
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'purchase_order.ordered', entityId: id, after: { number: po.number, supplierId: po.supplierId } });
      }
      const units = take.reduce((n, t) => n + t.quantity, 0);
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'purchase_order.received',
        entityId: id,
        before: { status },
        after: { number: po.number, supplierId: po.supplierId, receiptId: receipt.id, receiptNumber: receipt.number, lines: take.length, units, status: nextStatus },
      });
      if (key) await finishIdempotencyKey(tx, actor, 'po.receipt', key, receipt.id);

      const names = new Map(lines.map((l) => [l.productId, l.description]));
      const untrackedIds = new Set(untracked.map((p) => p.id));
      const warnings: StockWarning[] = [];
      for (const a of applied) {
        const name = names.get(a.productId) ?? '';
        if (untrackedIds.has(a.productId)) warnings.push({ code: 'TRACKING_TURNED_ON', productId: a.productId, name, onHandAfter: a.onHandAfter });
        if (a.unitCostMinor === 0 && a.avgCostBeforeMinor !== null && a.avgCostAfterMinor !== null && a.avgCostAfterMinor < a.avgCostBeforeMinor) {
          warnings.push({ code: 'ZERO_COST_RECEIPT', productId: a.productId, name, onHandAfter: a.onHandAfter });
        }
        if (a.onHandAfter < 0) warnings.push({ code: 'STOCK_NEGATIVE', productId: a.productId, name, onHandAfter: a.onHandAfter });
      }
      return { response: await this.receiptResponse(tx, id, receipt.id, viewer, now, warnings), created: true };
    });
  }

  private async repeatReceipt(tx: ScopedTx, poId: string, receiptId: string, viewer: PoViewer, now: Date): Promise<ReceivePurchaseOrderResponse> {
    const r = await tx.purchaseOrderReceipt.findFirst({ where: { id: receiptId }, select: { purchaseOrderId: true } });
    if (!r || r.purchaseOrderId !== poId) throw apiError('CONFLICT', undefined, 'This Idempotency-Key was used for another delivery.');
    return this.receiptResponse(tx, poId, receiptId, viewer, now, []);
  }

  private async receiptResponse(tx: ScopedTx, poId: string, receiptId: string, viewer: PoViewer, now: Date, warnings: StockWarning[]): Promise<ReceivePurchaseOrderResponse> {
    const purchaseOrder = await poDetail(tx, poId, await loadShopInfo(tx), viewer, now);
    const receipt = purchaseOrder.receipts.find((r) => r.id === receiptId)!;
    const qty = new Map<string, number>();
    for (const l of receipt.lines) qty.set(l.productId, (qty.get(l.productId) ?? 0) + l.quantity);
    return { purchaseOrder, receipt, labelItems: [...qty].map(([productId, quantity]) => ({ productId, quantity })), warnings };
  }

  // ---------- Create POs from low stock (LS4) ----------

  async fromLowStock(actor: Actor, input: FromLowStockData, rawKey: string | undefined, now = new Date()): Promise<{ response: FromLowStockResponse; created: boolean }> {
    const key = checkIdempotencyKey(rawKey);
    const makePreferred = input.groups.some((g) => g.makePreferred);
    if (makePreferred && !hasPermission(actor.role, 'inventory.manage')) throw forbidden('Changing the preferred supplier needs the inventory permission.');
    const seen = new Set<string>();
    input.groups.forEach((g, i) => {
      if (seen.has(g.supplierId)) throw validationFailed([{ path: ['groups', i, 'supplierId'], message: 'This supplier is listed twice' }]);
      seen.add(g.supplierId);
    });
    return this.db(actor).tx(async (tx) => {
      if (key) {
        const prior = await claimIdempotencyKey(tx, actor, 'po.from_low_stock', key, now);
        if (prior) return { response: JSON.parse(prior) as FromLowStockResponse, created: false };
      }
      // Lock order: suppliers (share) → draft POs → their lines → products → PO numbers (last).
      await shareSuppliers(
        tx,
        input.groups.map((g) => g.supplierId),
      );
      const suppliers = new Map<string, { id: string; name: string }>();
      for (const [i, g] of input.groups.entries()) suppliers.set(g.supplierId, await this.activeSupplier(tx, g.supplierId, ['groups', i, 'supplierId']));
      const addTo = input.groups.filter((g) => g.addToPoId).map((g) => g.addToPoId!);
      await lockPurchaseOrders(tx, addTo);
      const drafts = new Map((await tx.purchaseOrder.findMany({ where: { id: { in: addTo } } })).map((p) => [p.id, p]));
      for (const g of input.groups) {
        if (!g.addToPoId) continue;
        const d = drafts.get(g.addToPoId);
        if (!d) throw notFound('This purchase order does not exist.');
        if (d.status !== 'DRAFT' || d.supplierId !== g.supplierId) throw stateInvalid(`${formatPoNumber(d.number)} is no longer a draft for this supplier.`);
      }
      await lockLinesOf(tx, addTo);
      const existingLines = addTo.length ? await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: { in: addTo } } }) : [];

      const refs = input.groups.flatMap((g, gi) => g.lines.map((l, li) => ({ productId: l.productId, path: ['groups', gi, 'lines', li, 'productId'] as (string | number)[] })));
      const productIds = refs.map((r) => r.productId);
      if (makePreferred) await lockProducts(tx, productIds);
      else await shareProducts(tx, productIds);
      const products = await this.productsFor(tx, refs, true);

      const results: FromLowStockResponse['purchaseOrders'] = [];
      // Drafts first (no number needed), then the new POs in supplier-name order (gapless numbers, C28).
      for (const g of input.groups.filter((x) => x.addToPoId)) {
        const poId = g.addToPoId!;
        const lines = existingLines.filter((l) => l.purchaseOrderId === poId);
        const byProduct = new Map(lines.map((l) => [l.productId, l]));
        const fresh = g.lines.filter((l) => !byProduct.has(l.productId));
        if (lines.length + fresh.length > MAX_PO_LINES) throw apiError('PO_LINE_LIMIT');
        const costs = await defaultUnitCosts(
          tx,
          g.supplierId,
          fresh.map((l) => products.get(l.productId)!),
        );
        for (const l of g.lines) {
          const ex = byProduct.get(l.productId);
          if (!ex) continue;
          const qtyOrdered = ex.qtyOrdered + l.quantity;
          if (qtyOrdered > MAX_STOCK_QUANTITY) throw validationFailed([{ path: ['groups'], message: `${ex.description}: use 99,999 or less in total` }]);
          await tx.purchaseOrderLine.update({ where: { id: ex.id }, data: { qtyOrdered, lineTotalMinor: qtyOrdered * ex.unitCostMinor } });
        }
        const plans = fresh.map((l) => this.newLinePlan({ productId: l.productId, qtyOrdered: l.quantity, supplierSku: null }, products.get(l.productId)!, costs.get(l.productId) ?? 0));
        await this.insertLines(tx, actor, poId, plans, lines.length === 0 ? 0 : Math.max(...lines.map((l) => l.position)) + 1);
        const all = await tx.purchaseOrderLine.findMany({ where: { purchaseOrderId: poId } });
        const total = this.checkTotals(all.map((l) => ({ productId: l.productId, description: l.description, supplierSku: l.supplierSku, qtyOrdered: l.qtyOrdered, unitCostMinor: l.unitCostMinor })));
        await tx.purchaseOrder.update({ where: { id: poId }, data: { totalCostMinor: total, version: { increment: 1 } } });
        results.push({ id: poId, numberLabel: formatPoNumber(drafts.get(poId)!.number), created: false, lineCount: all.length });
      }
      const newGroups = input.groups
        .filter((g) => !g.addToPoId)
        .sort((a, b) => {
          const an = suppliers.get(a.supplierId)!.name.toLowerCase();
          const bn = suppliers.get(b.supplierId)!.name.toLowerCase();
          return an < bn ? -1 : an > bn ? 1 : a.supplierId < b.supplierId ? -1 : 1;
        });
      const planned = [];
      for (const g of newGroups) {
        const costs = await defaultUnitCosts(
          tx,
          g.supplierId,
          g.lines.map((l) => products.get(l.productId)!),
        );
        const plans = g.lines.map((l) => this.newLinePlan({ productId: l.productId, qtyOrdered: l.quantity, supplierSku: null }, products.get(l.productId)!, costs.get(l.productId) ?? 0));
        planned.push({ g, plans, total: this.checkTotals(plans) });
      }
      if (makePreferred) {
        for (const g of input.groups.filter((x) => x.makePreferred)) {
          const ids = g.lines.map((l) => l.productId);
          const before = await tx.product.findMany({ where: { id: { in: ids } }, select: { id: true, preferredSupplierId: true } });
          for (const p of before.filter((x) => x.preferredSupplierId !== g.supplierId)) {
            await tx.product.update({ where: { id: p.id }, data: { preferredSupplierId: g.supplierId, version: { increment: 1 } } });
            await writeAudit(tx, {
              shopId: actor.shopId,
              actorUserId: actor.userId,
              action: 'product.updated',
              entityId: p.id,
              before: { preferredSupplierId: p.preferredSupplierId },
              after: { preferredSupplierId: g.supplierId },
            });
          }
        }
      }
      for (const { g, plans, total } of planned) {
        const number = await nextPurchaseOrderNumber(tx, actor.shopId);
        const po = await tx.purchaseOrder.create({
          data: { shopId: actor.shopId, number, supplierId: g.supplierId, status: 'DRAFT', totalCostMinor: total, createdByUserId: actor.userId },
        });
        await this.insertLines(tx, actor, po.id, plans);
        await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'purchase_order.created', entityId: po.id, after: { number, supplierId: g.supplierId } });
        results.push({ id: po.id, numberLabel: formatPoNumber(number), created: true, lineCount: plans.length });
      }
      const response: FromLowStockResponse = { purchaseOrders: results };
      if (key) await finishIdempotencyKey(tx, actor, 'po.from_low_stock', key, JSON.stringify(response));
      return { response, created: true };
    });
  }
}
