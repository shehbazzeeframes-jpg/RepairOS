import { z } from 'zod';
import { IsoDateTime } from './common';
import { DEVICE_TYPES } from './device-catalogue';
import { barcodeSpreadsheetProblem } from './inventory-helpers';
import { MAX_COMPATIBLE_MODELS, MAX_STOCK_QUANTITY } from './inventory';
import type { CurrencyCode } from './markets';
import { WHOLE_UNIT_CURRENCIES, parseMajorAmount } from './money';
import { ProductKind, Sku } from './pricing';
import { MAX_UNIT_PRICE_MINOR, TaxClass } from './tax-engine';

/**
 * Product CSV import/export (story §10, C9, C34, C35). Same file rules as the price list (PL3): UTF-8 (BOM ok), `,` or
 * `;`, RFC 4180, ≤ 2 MB, ≤ 5,000 data rows, CSV-injection escaping with `csvCell` on export.
 */

export const PRODUCT_CSV_COLUMNS = [
  'sku',
  'name',
  'kind',
  'category',
  'barcode',
  'price',
  'cost',
  'tax_class',
  'track_stock',
  'reorder_point',
  'reorder_qty',
  'supplier',
  'supplier_sku',
  'compatible_models',
  'opening_stock',
  'active',
] as const;
export type ProductCsvColumn = (typeof PRODUCT_CSV_COLUMNS)[number];

/** Export-only columns (IM2.1): the import ignores them and the Match step shows "Export only – ignored". */
export const PRODUCT_CSV_EXPORT_ONLY_COLUMNS = ['on_hand', 'on_order'] as const;
export type ProductCsvExportOnlyColumn = (typeof PRODUCT_CSV_EXPORT_ONLY_COLUMNS)[number];

export const PRODUCT_CSV_REQUIRED_COLUMNS: readonly ProductCsvColumn[] = ['name', 'price'];
export const PRODUCT_CSV_MAX_BYTES = 2 * 1024 * 1024;
export const PRODUCT_CSV_MAX_ROWS = 5000;

/**
 * Header synonyms (IM1.4), compared after `normaliseCsvHeader`. Covers common spreadsheet wording and the public
 * export headers of RepairDesk, RepairShopr and Square (e.g. "Item Name", "Price Point", "Default Unit Cost",
 * "Current Quantity", "UPC", "Vendor").
 */
export const PRODUCT_CSV_HEADER_SYNONYMS: Record<ProductCsvColumn | ProductCsvExportOnlyColumn, readonly string[]> = {
  sku: ['sku', 'item code', 'product code', 'code', 'item sku', 'part number', 'part no', 'product sku', 'variation sku'],
  name: ['name', 'product name', 'item name', 'item', 'product', 'title', 'description', 'part name'],
  kind: ['kind', 'type', 'product type', 'item type'],
  category: ['category', 'categories', 'product category', 'category name', 'reporting category', 'group'],
  barcode: ['barcode', 'upc', 'ean', 'gtin', 'upc code', 'bar code', 'ean13', 'upc ean', 'gtin upc ean'],
  price: ['price', 'retail price', 'sell price', 'selling price', 'sale price', 'unit price', 'price point', 'retail'],
  cost: ['cost', 'cost price', 'unit cost', 'purchase price', 'default unit cost', 'average cost', 'buy price', 'cost per item'],
  tax_class: ['tax class', 'tax category', 'tax type', 'taxable'],
  track_stock: ['track stock', 'track inventory', 'stock tracked', 'manage stock', 'track'],
  reorder_point: ['reorder point', 'reorder level', 'min stock', 'minimum stock', 'stock alert', 'low stock alert', 'alert quantity', 'stock warning'],
  reorder_qty: ['reorder qty', 'reorder quantity', 'order quantity', 'restock quantity'],
  supplier: ['supplier', 'vendor', 'default vendor', 'vendor name', 'supplier name', 'manufacturer'],
  supplier_sku: ['supplier sku', 'vendor sku', 'vendor code', 'supplier code', 'manufacturer part number', 'mpn'],
  compatible_models: ['compatible models', 'compatible devices', 'fits', 'compatibility', 'models'],
  opening_stock: ['opening stock', 'stock', 'qty', 'quantity', 'on hand', 'in stock', 'current quantity', 'stock quantity', 'inventory', 'qty on hand'],
  active: ['active', 'enabled', 'status', 'visible'],
  on_hand: [],
  on_order: ['on order'],
};

/** Lower-case, accents removed, every run of non-alphanumerics → one space, trimmed ("Item_Code " → "item code"). */
export function normaliseCsvHeader(h: string): string {
  return h
    .replace(/^\uFEFF/, '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export const ProductCsvTarget = z.union([z.enum(PRODUCT_CSV_COLUMNS), z.literal('IGNORE'), z.literal('EXPORT_ONLY')]);
export type ProductCsvTarget = z.infer<typeof ProductCsvTarget>;

/** One file column → a RepairOS field (or Ignore). `index` is the 0-based column position in the file. */
export const ProductCsvMapping = z
  .array(z.object({ index: z.number().int().min(0), header: z.string(), target: ProductCsvTarget }).strict())
  .superRefine((cols, ctx) => {
    const used = new Map<string, number>();
    cols.forEach((c, i) => {
      if (c.target === 'IGNORE' || c.target === 'EXPORT_ONLY') return;
      if (used.has(c.target)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, 'target'], message: `Two columns are matched to ${c.target}` });
      used.set(c.target, i);
    });
    for (const req of PRODUCT_CSV_REQUIRED_COLUMNS) {
      if (!used.has(req)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: `Match a column to ${req === 'name' ? 'Name' : 'Price'} to continue` });
    }
  });
export type ProductCsvMapping = z.infer<typeof ProductCsvMapping>;

/**
 * Auto-matches file headers (IM1.4): exact column name first, then synonyms, first header wins per field; an export-only
 * header maps to EXPORT_ONLY; anything else to IGNORE. Pure; the result may still fail `ProductCsvMapping` (missing
 * name/price) and the UI asks the user to fix it.
 */
export function autoMapProductCsv(headers: readonly string[]): ProductCsvMapping {
  const used = new Set<string>();
  const norm = headers.map(normaliseCsvHeader);
  const out: { index: number; header: string; target: ProductCsvTarget }[] = headers.map((header, index) => ({ index, header, target: 'IGNORE' }));
  const pass = (match: (n: string, col: ProductCsvColumn) => boolean) => {
    norm.forEach((n, i) => {
      if (out[i]!.target !== 'IGNORE') return;
      for (const col of PRODUCT_CSV_COLUMNS) {
        if (!used.has(col) && match(n, col)) {
          out[i]!.target = col;
          used.add(col);
          return;
        }
      }
    });
  };
  pass((n, col) => n === col.replace(/_/g, ' '));
  norm.forEach((n, i) => {
    if (out[i]!.target === 'IGNORE' && PRODUCT_CSV_EXPORT_ONLY_COLUMNS.some((c) => n === c.replace(/_/g, ' ') || PRODUCT_CSV_HEADER_SYNONYMS[c].includes(n))) {
      out[i]!.target = 'EXPORT_ONLY';
    }
  });
  pass((n, col) => PRODUCT_CSV_HEADER_SYNONYMS[col].includes(n));
  return out;
}

/** Template rows (IM1.2). */
export const PRODUCT_CSV_TEMPLATE_ROWS: readonly Record<ProductCsvColumn, string>[] = [
  { sku: 'P-00001', name: 'iPhone 13 screen (OLED)', kind: 'part', category: 'Screens', barcode: '', price: '129.00', cost: '58.00', tax_class: 'goods', track_stock: 'yes', reorder_point: '2', reorder_qty: '5', supplier: 'Mobile Parts Co', supplier_sku: 'MP-IP13-OLED', compatible_models: 'PHONE:Apple:iPhone 13', opening_stock: '4', active: 'yes' },
  { sku: 'A-00001', name: 'USB-C cable 1 m', kind: 'accessory', category: 'Cables', barcode: '0194252707234', price: '9.99', cost: '2.10', tax_class: 'goods', track_stock: 'yes', reorder_point: '5', reorder_qty: '20', supplier: '', supplier_sku: '', compatible_models: '', opening_stock: '25', active: 'yes' },
  { sku: '', name: 'Screen adhesive strips', kind: 'part', category: '', barcode: '', price: '0', cost: '', tax_class: 'goods', track_stock: 'no', reorder_point: '', reorder_qty: '', supplier: '', supplier_sku: '', compatible_models: 'PHONE:Apple;PHONE:Samsung', opening_stock: '', active: 'yes' },
];

/** One parsed row. null = cell empty (Update rows keep the current value for empty optional cells). */
export interface ProductCsvValue {
  sku: string | null;
  name: string;
  kind: ProductKind;
  category: string | null;
  barcode: string | null;
  priceMinor: number;
  costMinor: number | null;
  taxClass: TaxClass;
  trackStock: boolean;
  reorderPoint: number | null;
  reorderQty: number | null;
  supplier: string | null;
  supplierSku: string | null;
  compatibleModels: { deviceType: (typeof DEVICE_TYPES)[number]; brand: string; model: string | null }[];
  openingStock: number | null;
  active: boolean;
}

export interface ProductCsvCellMessage {
  column: ProductCsvColumn | null;
  message: string;
}

const YES = ['yes', 'y', 'true', '1', 'active'];
const NO = ['no', 'n', 'false', '0', 'inactive', 'archived'];

/** Money cell in major units. PKR decimals are rounded half-up to whole rupees with a warning (IM1.7). */
function parseMoneyCell(raw: string, currency: CurrencyCode): { minor: number | null; rounded: boolean; error: string | null } {
  const s = raw.replace(/[\s,]/g, '').replace(/^(Rs\.?|PKR|\$|£)/i, '');
  if (!/^\d{1,7}(\.\d{1,4})?$/.test(s)) return { minor: null, rounded: false, error: 'is not a number' };
  const minor = parseMajorAmount(s, currency);
  if (minor === null || minor > MAX_UNIT_PRICE_MINOR) return { minor: null, rounded: false, error: 'is more than 1,000,000' };
  const rounded = WHOLE_UNIT_CURRENCIES.includes(currency) && /\.\d*[1-9]/.test(s);
  return { minor, rounded, error: null };
}

/**
 * Validates one data row (`rowNumber` = 1-based file line incl. header). `cells` holds the mapped cells (unmapped
 * optional columns = ""). Pure: matching (Create/Update/Unchanged/Skip), duplicates in the file, barcode/SKU
 * clashes with other products, "opening_stock ignored" and "cost changes average" warnings are the API's job.
 */
export function parseProductCsvRow(
  rowNumber: number,
  cells: Partial<Record<ProductCsvColumn, string>>,
  ctx: { currency: CurrencyCode },
): { ok: true; value: ProductCsvValue; warnings: ProductCsvCellMessage[] } | { ok: false; errors: ProductCsvCellMessage[] } {
  const errors: ProductCsvCellMessage[] = [];
  const warnings: ProductCsvCellMessage[] = [];
  const err = (column: ProductCsvColumn | null, m: string) => errors.push({ column, message: `Row ${rowNumber}: ${m}` });
  const warn = (column: ProductCsvColumn | null, m: string) => warnings.push({ column, message: `Row ${rowNumber}: ${m}` });
  const cell = (c: ProductCsvColumn) => (cells[c] ?? '').trim();
  const opt = (c: ProductCsvColumn) => cell(c) || null;

  const sku = opt('sku');
  if (sku && !Sku.safeParse(sku).success) err('sku', `sku '${sku}' – use up to 40 letters, numbers and - _ . /`);
  const name = cell('name');
  if (!name) err('name', 'name is empty');
  else if (name.length > 120) err('name', 'name is longer than 120 characters');

  const kindRaw = cell('kind').toLowerCase();
  let kind: ProductKind = 'PART';
  if (kindRaw) {
    if (kindRaw === 'part' || kindRaw === 'parts') kind = 'PART';
    else if (kindRaw === 'accessory' || kindRaw === 'accessories') kind = 'ACCESSORY';
    else err('kind', `kind '${cell('kind')}' – use part or accessory`);
  }

  const category = opt('category');
  if (category && category.length > 40) err('category', 'category is longer than 40 characters');

  const barcodeRaw = cell('barcode');
  let barcode: string | null = null;
  if (barcodeRaw) {
    const problem = barcodeSpreadsheetProblem(barcodeRaw);
    if (problem?.level === 'error') err('barcode', problem.message);
    else if (!/^[\x20-\x7E]{1,48}$/.test(barcodeRaw)) err('barcode', 'barcode must be 1–48 letters, numbers or symbols');
    else {
      barcode = barcodeRaw;
      if (problem) warn('barcode', problem.message);
    }
  }

  let priceMinor = 0;
  const priceRaw = cell('price');
  if (!priceRaw) err('price', 'price is empty');
  else {
    const p = parseMoneyCell(priceRaw, ctx.currency);
    if (p.error) err('price', `price '${priceRaw}' ${p.error}`);
    else {
      priceMinor = p.minor!;
      if (p.rounded) warn('price', 'price rounded to whole rupees');
    }
  }
  let costMinor: number | null = null;
  const costRaw = cell('cost');
  if (costRaw) {
    const c = parseMoneyCell(costRaw, ctx.currency);
    if (c.error) err('cost', `cost '${costRaw}' ${c.error}`);
    else {
      costMinor = c.minor;
      if (c.rounded) warn('cost', 'cost rounded to whole rupees');
    }
  }

  const classRaw = cell('tax_class').toUpperCase();
  let taxClass: TaxClass = 'GOODS';
  if (classRaw) {
    const t = TaxClass.safeParse(classRaw);
    if (t.success) taxClass = t.data;
    else err('tax_class', `tax_class '${cell('tax_class')}' – use goods, services or exempt`);
  }

  const bool = (c: ProductCsvColumn, dflt: boolean): boolean => {
    const raw = cell(c).toLowerCase();
    if (!raw) return dflt;
    if (YES.includes(raw)) return true;
    if (NO.includes(raw)) return false;
    err(c, `${c} '${cell(c)}' – use yes or no`);
    return dflt;
  };
  const trackStock = bool('track_stock', true);
  const active = bool('active', true);

  const int = (c: ProductCsvColumn, min: number, max: number): number | null => {
    const raw = cell(c);
    if (!raw) return null;
    if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
      err(c, `${c} '${raw}' – use a whole number from ${min} to ${max.toLocaleString('en-US')}`);
      return null;
    }
    return Number(raw);
  };
  const reorderPoint = int('reorder_point', 0, MAX_STOCK_QUANTITY);
  const reorderQty = int('reorder_qty', 1, MAX_STOCK_QUANTITY);
  const openingStock = int('opening_stock', 0, MAX_STOCK_QUANTITY);
  if (openingStock && !trackStock) err('opening_stock', 'opening_stock needs track_stock = yes');

  const supplier = opt('supplier');
  if (supplier && supplier.length > 80) err('supplier', 'supplier is longer than 80 characters');
  const supplierSku = opt('supplier_sku');
  if (supplierSku && supplierSku.length > 40) err('supplier_sku', 'supplier_sku is longer than 40 characters');

  const compatibleModels: ProductCsvValue['compatibleModels'] = [];
  const cmRaw = cell('compatible_models');
  if (cmRaw) {
    const entries = cmRaw.split(';').map((s) => s.trim()).filter(Boolean);
    if (entries.length > MAX_COMPATIBLE_MODELS) err('compatible_models', `compatible_models has more than ${MAX_COMPATIBLE_MODELS} models`);
    for (const entry of entries) {
      const [type = '', brand = '', ...rest] = entry.split(':').map((s) => s.trim());
      const model = rest.join(':').trim() || null;
      const t = type.toUpperCase();
      if (!(DEVICE_TYPES as readonly string[]).includes(t) || !brand || brand.length > 40 || (model?.length ?? 0) > 60) {
        err('compatible_models', `compatible model '${entry}' – use TYPE:Brand:Model (${DEVICE_TYPES.join(', ')})`);
        continue;
      }
      compatibleModels.push({ deviceType: t as ProductCsvValue['compatibleModels'][number]['deviceType'], brand, model });
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: { sku, name, kind, category, barcode, priceMinor, costMinor, taxClass, trackStock, reorderPoint, reorderQty, supplier, supplierSku, compatibleModels, openingStock, active },
    warnings,
  };
}

/** `compatible_models` cell of an export ("PHONE:Apple:iPhone 13;PHONE:Samsung"). */
export function formatCompatibleModelsCell(models: readonly { deviceType: string; brand: string; model: string | null }[]): string {
  return models.map((m) => [m.deviceType, m.brand, m.model].filter((x) => x !== null && x !== '').join(':')).join(';');
}

/** Money cell of an export (major units with `.`; PKR whole rupees; costs keep paisa only when the average has them). */
export function productCsvMoney(minor: number, currency: CurrencyCode): string {
  return WHOLE_UNIT_CURRENCIES.includes(currency) && minor % 100 === 0 ? String(minor / 100) : (minor / 100).toFixed(2);
}

export function productsCsvFilename(localDate: string): string {
  return `products-${localDate}.csv`;
}

export const ProductImportExistingMode = z.enum(['update', 'skip']);
export type ProductImportExistingMode = z.infer<typeof ProductImportExistingMode>;

export const ProductImportOutcome = z.enum(['CREATE', 'UPDATE', 'UNCHANGED', 'SKIP', 'ERROR']);
export type ProductImportOutcome = z.infer<typeof ProductImportOutcome>;

export const ProductImportPreviewRow = z.object({
  rowNumber: z.number().int().min(2),
  outcome: ProductImportOutcome,
  productId: z.string().nullable(),
  name: z.string().nullable(),
  sku: z.string().nullable(),
  /** UPDATE: changed CSV column names. */
  changedFields: z.array(z.string()),
  errors: z.array(z.object({ column: z.string().nullable(), message: z.string() })),
  /** Non-blocking ("opening_stock ignored…", "cost changes average cost from 12.00 to 14.00", "New supplier: X"). */
  warnings: z.array(z.object({ column: z.string().nullable(), message: z.string() })),
});
export type ProductImportPreviewRow = z.infer<typeof ProductImportPreviewRow>;

/**
 * POST /api/products/import/preview · multipart `file` + optional `mapping` (JSON `ProductCsvMapping`) + `existing`
 * (`update` | `skip`, default update) · `inventory.manage` → 200 `ProductImportPreviewResponse`. Nothing is written.
 * Without `mapping` the response carries the auto-mapping; when it lacks name/price the rows are empty and
 * `mappingProblems` says why. Errors: 400 CSV_INVALID, 400 IMPORT_MAPPING_INVALID, 413 FILE_TOO_LARGE.
 */
export const ProductImportPreviewResponse = z.object({
  previewId: z.string(),
  expiresAt: IsoDateTime,
  /** `products` ShopCounter value the preview was computed against. */
  catalogueVersion: z.number().int().min(0),
  separator: z.enum([',', ';']),
  mapping: z.array(z.object({ index: z.number().int(), header: z.string(), target: ProductCsvTarget, samples: z.array(z.string()).max(3) })),
  mappingProblems: z.array(z.string()),
  existing: ProductImportExistingMode,
  counts: z.object({ create: z.number().int(), update: z.number().int(), unchanged: z.number().int(), skip: z.number().int(), error: z.number().int() }),
  newSuppliers: z.array(z.string()),
  newCategories: z.array(z.string()),
  /** Rows that will write an IMPORT movement. */
  openingStockRows: z.number().int(),
  rows: z.array(ProductImportPreviewRow),
});
export type ProductImportPreviewResponse = z.infer<typeof ProductImportPreviewResponse>;

/**
 * POST /api/products/import/:previewId/commit · `inventory.manage` → 200 `ProductImportCommitResponse`. One
 * transaction (lock order: `products` counter → suppliers/categories → products → stock levels → settings). 409
 * STALE_RECORD when the catalogue changed after the preview; 410 IMPORT_PREVIEW_EXPIRED. Audit `products.imported`.
 */
export const ProductImportCommitResponse = z.object({
  created: z.number().int().min(0),
  updated: z.number().int().min(0),
  unchanged: z.number().int().min(0),
  skipped: z.number().int().min(0),
  errors: z.number().int().min(0),
  movements: z.number().int().min(0),
  newSuppliers: z.number().int().min(0),
  newCategories: z.number().int().min(0),
  importBatchId: z.string(),
  errorCsvUrl: z.string().nullable(),
  catalogueVersion: z.number().int().min(0),
});
export type ProductImportCommitResponse = z.infer<typeof ProductImportCommitResponse>;
