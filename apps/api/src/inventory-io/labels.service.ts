import { Inject, Injectable } from '@nestjs/common';
import {
  barcodeFitsLabel,
  defaultShowPrice,
  hasPermission,
  type LabelSize,
  labelPriceSuffix,
  MAX_LABEL_COPIES,
  MAX_LABELS_PER_JOB,
  type ProductLabel,
  type ProductLabelsData,
  type ProductLabelsInput,
  type ReceiptLabelsInput,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { forbidden, notFound, validationFailed } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { loadShopInfo } from '../repair/read';

interface LabelProduct {
  id: string;
  name: string;
  sku: string;
  barcode: string | null;
  kind: 'PART' | 'ACCESSORY';
  priceMinor: number;
}

/**
 * Print data for product labels (story §6 LB1, C10, C27; spec §11). Read-only, not logged. Prices are the stored
 * selling price in the shop's display mode plus the §12 market suffix; costs never appear. Archived products print.
 */
@Injectable()
export class LabelsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  /** POST /api/products/labels/print-data (`inventory.view`). */
  async productLabels(actor: Actor, input: ProductLabelsInput, now = new Date()): Promise<ProductLabelsData> {
    return this.db(actor).tx(async (tx) => {
      const ids = [...new Set(input.items.map((i) => i.productId))];
      const products = await this.products(tx, ids);
      return this.build(tx, input.items.map((i) => ({ product: products.get(i.productId)!, copies: i.quantity })), input, now);
    });
  }

  /**
   * POST /api/purchase-orders/:id/receipts/:receiptId/labels/print-data (`inventory.view` or `purchasing.receive`):
   * one row per received product in PO line order, copies = units received on this receipt (≤ 100 each).
   */
  async receiptLabels(actor: Actor, purchaseOrderId: string, receiptId: string, input: ReceiptLabelsInput, now = new Date()): Promise<ProductLabelsData> {
    if (!hasPermission(actor.role, 'inventory.view') && !hasPermission(actor.role, 'purchasing.receive')) throw forbidden();
    return this.db(actor).tx(async (tx) => {
      const po = await tx.purchaseOrder.findFirst({ where: { id: purchaseOrderId }, select: { id: true, status: true } });
      // Receive-only users never see drafts (purchasing story §8 API); a draft has no receipts anyway.
      if (!po || (po.status === 'DRAFT' && !hasPermission(actor.role, 'purchasing.manage'))) throw notFound();
      const receipt = await tx.purchaseOrderReceipt.findFirst({ where: { id: receiptId, purchaseOrderId: po.id }, select: { id: true } });
      if (!receipt) throw notFound();
      const moved = await tx.$queryRaw<{ productId: string; quantity: number; position: number | null }[]>`
        SELECT m."productId", sum(m."quantity")::int AS "quantity", min(l."position") AS "position"
          FROM "stock_movements" m
          LEFT JOIN "purchase_order_lines" l ON l."id" = m."purchaseOrderLineId" AND l."shopId" = m."shopId"
         WHERE m."shopId" = ${actor.shopId} AND m."receiptId" = ${receipt.id} AND m."kind" = 'RECEIVE_PO'
         GROUP BY m."productId"
        HAVING sum(m."quantity") > 0
         ORDER BY min(l."position") NULLS LAST, m."productId"`;
      if (!moved.length) throw notFound('Nothing was received on this receipt');
      const rows = moved.map((m) => ({ productId: m.productId, copies: Math.min(Number(m.quantity), MAX_LABEL_COPIES) }));
      const total = rows.reduce((n, r) => n + r.copies, 0);
      if (total > MAX_LABELS_PER_JOB) {
        throw validationFailed([{ path: ['items'], message: `Print up to ${MAX_LABELS_PER_JOB} labels at a time` }], `This receipt needs ${total} labels; print up to ${MAX_LABELS_PER_JOB} at a time from the product list.`);
      }
      const products = await this.products(tx, rows.map((r) => r.productId));
      return this.build(tx, rows.map((r) => ({ product: products.get(r.productId)!, copies: r.copies })), input, now);
    });
  }

  private async products(tx: ScopedTx, ids: string[]): Promise<Map<string, LabelProduct>> {
    const rows = await tx.product.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, sku: true, barcode: true, kind: true, priceMinor: true },
    });
    const map = new Map(rows.map((p) => [p.id, p as LabelProduct]));
    if (ids.some((id) => !map.has(id))) throw notFound('Product not found');
    return map;
  }

  private async build(
    tx: ScopedTx,
    rows: { product: LabelProduct; copies: number }[],
    opts: { labelSize?: LabelSize; showPrice?: boolean },
    now: Date,
  ): Promise<ProductLabelsData> {
    const shop = await loadShopInfo(tx);
    let labelSize = opts.labelSize;
    if (!labelSize) {
      const settings = await tx.shopPrintSettings.findFirst({ select: { labelSize: true } });
      labelSize = settings?.labelSize === '51x25' ? '51x25' : '57x32';
    }
    const suffix = labelPriceSuffix(shop.country, shop.pricesIncludeTax);
    const labels: ProductLabel[] = rows.map(({ product: p, copies }) => {
      const barcodeValue = p.barcode ?? p.sku;
      const showPrice = opts.showPrice ?? defaultShowPrice(p.kind);
      return {
        productId: p.id,
        name: p.name,
        sku: p.sku,
        barcodeValue,
        barcodeSource: p.barcode ? 'barcode' : 'sku',
        barcodeFits: barcodeFitsLabel(barcodeValue, labelSize),
        price: showPrice ? { amountMinor: p.priceMinor, currency: shop.currency, suffix } : null,
        copies,
      };
    });
    return {
      document: 'product_labels',
      generatedAt: now.toISOString(),
      labelSize,
      shop: { name: shop.name, country: shop.country, locale: shop.locale, currency: shop.currency },
      labels,
      totalLabels: labels.reduce((n, l) => n + l.copies, 0),
    };
  }
}
