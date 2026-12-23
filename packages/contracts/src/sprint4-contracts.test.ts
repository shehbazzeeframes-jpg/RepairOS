import { describe, expect, it } from 'vitest';
import {
  API_ERROR_STATUS,
  AdjustStockInput,
  CancelTicketInput,
  CreateInventoryProductInput,
  CreatePurchaseOrderInput,
  CreateStockCountInput,
  MOVEMENT_KIND_SIGN,
  PRODUCT_CSV_COLUMNS,
  ProductCsvMapping,
  ProductLabelsInput,
  ReceivePurchaseOrderInput,
  RemoveTicketItemInput,
  STOCK_MOVEMENT_KINDS,
  UpdateInventoryProductInput,
  UpdateTicketItemInput,
  autoMapProductCsv,
  canPurchaseOrder,
  formatCompatibleModelsCell,
  formatPoNumber,
  isPurchaseOrderOverdue,
  labelPriceSuffix,
  normaliseCsvHeader,
  parseProductCsvRow,
  statusAfterReceipt,
} from './index';

const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });

describe('Sprint 4 error codes', () => {
  it('have statuses', () => {
    expect(API_ERROR_STATUS.INSUFFICIENT_STOCK).toBe(409);
    expect(API_ERROR_STATUS.PRODUCT_NOT_FOUND).toBe(404);
    expect(API_ERROR_STATUS.IMPORT_MAPPING_INVALID).toBe(400);
    expect(API_ERROR_STATUS.PO_STATE_INVALID).toBe(409);
  });
});

describe('product inputs', () => {
  it('create defaults: PART, GOODS, tracked; opening stock needs tracking; barcode is printable ASCII', () => {
    const v = CreateInventoryProductInput.parse({ name: 'Screen', price: usd(100) });
    expect(v).toMatchObject({ kind: 'PART', taxClass: 'GOODS', trackStock: true, compatibleModels: [] });
    expect(CreateInventoryProductInput.safeParse({ name: 'S', price: usd(1), trackStock: false, openingStock: 3 }).success).toBe(false);
    expect(CreateInventoryProductInput.safeParse({ name: 'S', price: usd(1), barcode: 'ÄBC' }).success).toBe(false);
    expect(CreateInventoryProductInput.parse({ name: 'S', price: usd(1), barcode: ' 0194252707234 ' }).barcode).toBe('0194252707234');
    expect(CreateInventoryProductInput.safeParse({ name: 'S', price: { amountMinor: 150, currency: 'PKR' } }).success).toBe(false);
    expect(
      CreateInventoryProductInput.safeParse({ name: 'S', price: usd(1), compatibleModels: Array.from({ length: 21 }, () => ({ deviceType: 'PHONE', brand: 'Apple' })) }).success,
    ).toBe(false);
  });
  it('update: currentStock only when turning tracking on', () => {
    expect(UpdateInventoryProductInput.safeParse({ version: 1, currentStock: 3 }).success).toBe(false);
    expect(UpdateInventoryProductInput.safeParse({ version: 1, trackStock: true, currentStock: 3 }).success).toBe(true);
  });
});

describe('adjust stock (AD1)', () => {
  it('reasons per mode and the note rule', () => {
    expect(AdjustStockInput.safeParse({ mode: 'REMOVE', quantity: 1, reason: 'DAMAGED' }).success).toBe(true);
    expect(AdjustStockInput.safeParse({ mode: 'ADD', quantity: 1, reason: 'DAMAGED' }).success).toBe(false);
    expect(AdjustStockInput.safeParse({ mode: 'ADD', quantity: 1, reason: 'OTHER' }).success).toBe(false);
    expect(AdjustStockInput.safeParse({ mode: 'ADD', quantity: 1, reason: 'CORRECTION', note: 'PO-3 typo' }).success).toBe(true);
    expect(AdjustStockInput.safeParse({ mode: 'SET', countedQuantity: 0 }).success).toBe(true);
    expect(AdjustStockInput.safeParse({ mode: 'ADD', quantity: 100_000, reason: 'FOUND' }).success).toBe(false);
  });
  it('every movement kind has a sign rule', () => {
    for (const k of STOCK_MOVEMENT_KINDS) expect(MOVEMENT_KIND_SIGN[k]).toBeDefined();
    expect(MOVEMENT_KIND_SIGN.TICKET_USE).toBe('out');
  });
});

describe('stock count, labels', () => {
  it('scope needs its target', () => {
    expect(CreateStockCountInput.safeParse({ scope: 'CATEGORY' }).success).toBe(false);
    expect(CreateStockCountInput.safeParse({ scope: 'SELECTED', productIds: [] }).success).toBe(false);
    expect(CreateStockCountInput.safeParse({ scope: 'ALL' }).success).toBe(true);
  });
  it('labels: ≤ 100 per product, ≤ 500 per job', () => {
    expect(ProductLabelsInput.safeParse({ items: [{ productId: 'p', quantity: 101 }] }).success).toBe(false);
    expect(ProductLabelsInput.safeParse({ items: Array.from({ length: 6 }, (_, i) => ({ productId: `p${i}`, quantity: 100 })) }).success).toBe(false);
    expect(ProductLabelsInput.safeParse({ items: Array.from({ length: 5 }, (_, i) => ({ productId: `p${i}`, quantity: 100 })) }).success).toBe(true);
  });
  it('label price suffix by market (§12)', () => {
    expect(labelPriceSuffix('US', false)).toBeNull();
    expect(labelPriceSuffix('GB', false)).toBe('excl. VAT');
    expect(labelPriceSuffix('PK', false)).toBe('+ tax');
    expect(labelPriceSuffix('GB', true)).toBeNull();
  });
});

describe('purchase orders (PO2)', () => {
  it('numbers and state machine', () => {
    expect(formatPoNumber(7)).toBe('PO-0007');
    expect(formatPoNumber(12345)).toBe('PO-12345');
    expect(canPurchaseOrder('DRAFT', 'order', { lineCount: 0 })).toBe(false);
    expect(canPurchaseOrder('DRAFT', 'order', { lineCount: 1 })).toBe(true);
    expect(canPurchaseOrder('ORDERED', 'cancel', { anyReceived: false })).toBe(true);
    expect(canPurchaseOrder('PARTIALLY_RECEIVED', 'cancel')).toBe(false);
    expect(canPurchaseOrder('ORDERED', 'cancel', { anyReceived: true })).toBe(false);
    expect(canPurchaseOrder('DRAFT', 'receive')).toBe(true);
    expect(canPurchaseOrder('RECEIVED', 'receive')).toBe(false);
    expect(canPurchaseOrder('PARTIALLY_RECEIVED', 'close')).toBe(true);
    expect(canPurchaseOrder('ORDERED', 'close')).toBe(false);
    expect(canPurchaseOrder('CANCELLED', 'edit')).toBe(false);
    expect(statusAfterReceipt([{ qtyOrdered: 2, qtyReceived: 3 }, { qtyOrdered: 1, qtyReceived: 1 }])).toBe('RECEIVED');
    expect(statusAfterReceipt([{ qtyOrdered: 2, qtyReceived: 1 }])).toBe('PARTIALLY_RECEIVED');
    expect(isPurchaseOrderOverdue({ status: 'ORDERED', expectedAt: '2026-12-01' }, '2026-12-02')).toBe(true);
    expect(isPurchaseOrderOverdue({ status: 'RECEIVED', expectedAt: '2026-12-01' }, '2026-12-02')).toBe(false);
  });
  it('one line per product; receipts need a quantity', () => {
    expect(CreatePurchaseOrderInput.safeParse({ supplierId: 's', lines: [{ productId: 'p', qtyOrdered: 1 }, { productId: 'p', qtyOrdered: 2 }] }).success).toBe(false);
    expect(ReceivePurchaseOrderInput.safeParse({ version: 1, lines: [{ lineId: 'l', quantity: 0 }] }).success).toBe(false);
    expect(ReceivePurchaseOrderInput.parse({ version: 1, lines: [{ lineId: 'l', quantity: 2 }] }).confirmOver).toBe(false);
  });
});

describe('ticket stock choices (TP2, TP3)', () => {
  it('returnToStock defaults to true; returnLineIds optional', () => {
    expect(RemoveTicketItemInput.parse({ itemsVersion: 1 })).toEqual({ itemsVersion: 1, returnToStock: true });
    expect(UpdateTicketItemInput.parse({ itemsVersion: 1, quantity: 1 }).returnToStock).toBe(true);
    expect(UpdateTicketItemInput.safeParse({ itemsVersion: 1, returnToStock: false }).success).toBe(false);
    expect(CancelTicketInput.parse({ reason: 'DUPLICATE', returnLineIds: [] }).returnLineIds).toEqual([]);
  });
});

describe('product CSV (§10)', () => {
  it('normalises headers and auto-maps synonyms (first wins, export-only recognised)', () => {
    expect(normaliseCsvHeader('\uFEFFItem_Code ')).toBe('item code');
    const m = autoMapProductCsv(['Item Code', 'Product Name', 'UPC', 'Retail Price', 'Unit Cost', 'Qty', 'on_hand', 'Colour']);
    expect(m.map((c) => c.target)).toEqual(['sku', 'name', 'barcode', 'price', 'cost', 'opening_stock', 'EXPORT_ONLY', 'IGNORE']);
    expect(ProductCsvMapping.safeParse(m).success).toBe(true);
    expect(ProductCsvMapping.safeParse(autoMapProductCsv(['sku', 'name'])).success).toBe(false);
    const own = autoMapProductCsv([...PRODUCT_CSV_COLUMNS, 'on_hand', 'on_order']);
    expect(own.slice(0, PRODUCT_CSV_COLUMNS.length).map((c) => c.target)).toEqual([...PRODUCT_CSV_COLUMNS]);
    expect(own.slice(-2).map((c) => c.target)).toEqual(['EXPORT_ONLY', 'EXPORT_ONLY']);
  });
  it('parses a full row', () => {
    const r = parseProductCsvRow(
      2,
      { sku: 'P-1', name: 'Screen', kind: 'Accessory', price: '12.50', cost: '4', tax_class: 'exempt', track_stock: 'no', compatible_models: 'phone:Apple:iPhone 13;PHONE:Samsung', active: 'inactive' },
      { currency: 'USD' },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toMatchObject({ kind: 'ACCESSORY', priceMinor: 1250, costMinor: 400, taxClass: 'EXEMPT', trackStock: false, active: false });
      expect(formatCompatibleModelsCell(r.value.compatibleModels)).toBe('PHONE:Apple:iPhone 13;PHONE:Samsung');
    }
  });
  it('PKR rounding warning; errors for Excel barcodes, decimals in stock, opening stock without tracking', () => {
    const pk = parseProductCsvRow(3, { name: 'Glass', price: '2499.6' }, { currency: 'PKR' });
    expect(pk.ok && pk.value.priceMinor).toBe(250_000);
    expect(pk.ok && pk.warnings.map((w) => w.message)).toEqual(['Row 3: price rounded to whole rupees']);
    const bad = parseProductCsvRow(4, { name: 'X', price: 'abc', barcode: '1.94253E+11', opening_stock: '1.5' }, { currency: 'USD' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors.map((e) => e.column)).toEqual(['barcode', 'price', 'opening_stock']);
    const nt = parseProductCsvRow(5, { name: 'X', price: '1', track_stock: 'no', opening_stock: '3' }, { currency: 'USD' });
    expect(nt.ok).toBe(false);
  });
});
