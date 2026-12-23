import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  autoMapProductCsv,
  buildSearchText,
  type CurrencyCode,
  DEFAULT_SKU_PREFIX_ACCESSORY,
  DEFAULT_SKU_PREFIX_PART,
  formatCompatibleModelsCell,
  hasPermission,
  IMPORT_PREVIEW_TTL_MINUTES,
  normaliseModelKey,
  parseProductCsvRow,
  PRODUCT_CSV_COLUMNS,
  PRODUCT_CSV_EXPORT_ONLY_COLUMNS,
  PRODUCT_CSV_MAX_ROWS,
  PRODUCT_CSV_TEMPLATE_ROWS,
  type ProductCsvCellMessage,
  type ProductCsvColumn,
  ProductCsvMapping,
  type ProductCsvValue,
  productCsvMoney,
  type ProductImportCommitResponse,
  type ProductImportExistingMode,
  type ProductImportOutcome,
  type ProductImportPreviewResponse,
  type ProductImportPreviewRow,
  productsCsvFilename,
  suggestSku,
} from '@repairos/contracts';
import { applyStockMovements, Prisma, type ScopedTx, type StockMove } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { ApiException, apiError, notFound } from '../common/errors';
import { localDateOf } from '../common/time';
import { CsvError, csvDocument, decodeCsv, detectSeparator, parseCsv, unescapeCell } from '../catalog/csv';
import { RedisService } from '../files/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import { loadShopInfo } from '../repair/read';

/** `ShopCounter` name of the product catalogue version (story §10 IM1.9). */
export const PRODUCTS_COUNTER = 'products';
const OPENING_STOCK_NOTE = 'Opening stock (import)';
const STALE_MESSAGE = 'Products changed since this preview. Upload the file again.';

type Fieldable = Exclude<ProductCsvColumn, 'opening_stock'>;

interface ExistingProduct {
  id: string;
  sku: string;
  name: string;
  kind: 'PART' | 'ACCESSORY';
  categoryId: string | null;
  barcode: string | null;
  priceMinor: number;
  costMinor: number | null;
  taxClass: 'GOODS' | 'SERVICES' | 'EXEMPT';
  trackStock: boolean;
  reorderPoint: number | null;
  reorderQty: number | null;
  preferredSupplierId: string | null;
  supplierSku: string | null;
  archivedAt: Date | null;
  hasMovements: boolean;
  onOrder: number;
  compat: string;
}

interface StoredRow {
  rowNumber: number;
  outcome: ProductImportOutcome;
  productId: string | null;
  value: ProductCsvValue | null;
  /** Mapped columns with a non-empty cell (Update rows change only these). */
  present: ProductCsvColumn[];
  changedFields: string[];
  applyOpeningStock: boolean;
  errors: ProductCsvCellMessage[];
  warnings: ProductCsvCellMessage[];
  raw: string[];
}

/** What a preview stores (Redis, 30 min). */
interface StoredPreview {
  shopId: string;
  userId: string;
  version: number;
  importBatchId: string;
  header: string[];
  mappingProblems: string[];
  existing: ProductImportExistingMode;
  rows: StoredRow[];
  newSuppliers: string[];
  newCategories: string[];
  result: ProductImportCommitResponse | null;
}

const key = (shopId: string, previewId: string) => `products:import:${shopId}:${previewId}`;
const TTL = IMPORT_PREVIEW_TTL_MINUTES * 60;
const lc = (s: string) => s.trim().toLowerCase();

export async function productsVersion(tx: ScopedTx): Promise<number> {
  const row = await tx.shopCounter.findFirst({ where: { name: PRODUCTS_COUNTER }, select: { value: true } });
  return row?.value ?? 0;
}

/** Takes the `products` counter row lock (level 1b, first) and returns the version before the bump. */
export async function lockProducts(tx: ScopedTx, shopId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "shop_counters" ("id", "shopId", "name", "value") VALUES (gen_random_uuid()::text, ${shopId}, ${PRODUCTS_COUNTER}, 0)
    ON CONFLICT ("shopId", "name") DO UPDATE SET "value" = "shop_counters"."value"
    RETURNING "value"`;
  return Number(rows[0]!.value);
}

async function bumpProducts(tx: ScopedTx): Promise<number> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    UPDATE "shop_counters" SET "value" = "value" + 1 WHERE "name" = ${PRODUCTS_COUNTER} AND "shopId" = app_current_shop_id() RETURNING "value"`;
  return Number(rows[0]!.value);
}

/** Search text of a product (name, SKU, barcode, supplier SKU, compatible brands/models). */
export function productSearchText(p: { name: string; sku: string; barcode: string | null; supplierSku: string | null; compatibleModels: { brand: string | null; model: string | null }[] }): string {
  return buildSearchText([p.name, p.sku, p.barcode, p.supplierSku, ...p.compatibleModels.flatMap((m) => [m.brand, m.model])]);
}

/**
 * Product CSV import / export (story §10 IM1, IM2; C9, C34, C35). Same file rules and preview/commit flow as the price
 * list (PL3): Redis preview (30 min), commit in one transaction guarded by the `products` counter, error CSV.
 */
@Injectable()
export class ProductCsvService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  // ---------- Export & template ----------

  templateCsv(actor: Actor): string {
    const cols = this.importColumns(actor);
    return csvDocument(cols, PRODUCT_CSV_TEMPLATE_ROWS.map((r) => cols.map((c) => r[c])));
  }

  /** Import columns the caller may use: `cost` needs `inventory.view_cost` (IM2.2). */
  private importColumns(actor: Actor): ProductCsvColumn[] {
    const viewCost = hasPermission(actor.role, 'inventory.view_cost');
    return PRODUCT_CSV_COLUMNS.filter((c) => c !== 'cost' || viewCost);
  }

  /** IM2: every product (active and archived), import columns + export-only `on_hand`, `on_order`; `opening_stock` empty. */
  async exportCsv(actor: Actor, now = new Date()): Promise<{ filename: string; body: string }> {
    const cols = this.importColumns(actor);
    return this.db(actor).tx(async (tx) => {
      const shop = await loadShopInfo(tx);
      const products = await this.loadProducts(tx, actor.shopId);
      const [cats, sups, models, levels] = await Promise.all([
        tx.productCategory.findMany({ select: { id: true, name: true } }),
        tx.supplier.findMany({ select: { id: true, name: true } }),
        tx.productCompatibleModel.findMany({ orderBy: [{ productId: 'asc' }, { position: 'asc' }] }),
        tx.$queryRaw<{ productId: string; onHand: number }[]>`SELECT "productId", sum("onHand")::int AS "onHand" FROM "stock_levels" GROUP BY 1`,
      ]);
      const cat = new Map(cats.map((c) => [c.id, c.name]));
      const sup = new Map(sups.map((s) => [s.id, s.name]));
      const onHand = new Map(levels.map((l) => [l.productId, Number(l.onHand)]));
      const fits = new Map<string, { deviceType: string; brand: string; model: string | null }[]>();
      for (const m of models) fits.set(m.productId, [...(fits.get(m.productId) ?? []), { deviceType: m.deviceType, brand: m.brand ?? '', model: m.model }]);
      const yn = (b: boolean) => (b ? 'yes' : 'no');
      const rows = [...products.values()]
        .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id))
        .map((p) => {
          const cells: Record<ProductCsvColumn | 'on_hand' | 'on_order', string> = {
            sku: p.sku,
            name: p.name,
            kind: p.kind === 'ACCESSORY' ? 'accessory' : 'part',
            category: p.categoryId ? (cat.get(p.categoryId) ?? '') : '',
            barcode: p.barcode ?? '',
            price: productCsvMoney(p.priceMinor, shop.currency as CurrencyCode),
            cost: p.costMinor === null ? '' : productCsvMoney(p.costMinor, shop.currency as CurrencyCode),
            tax_class: p.taxClass.toLowerCase(),
            track_stock: yn(p.trackStock),
            reorder_point: p.reorderPoint === null ? '' : String(p.reorderPoint),
            reorder_qty: p.reorderQty === null ? '' : String(p.reorderQty),
            supplier: p.preferredSupplierId ? (sup.get(p.preferredSupplierId) ?? '') : '',
            supplier_sku: p.supplierSku ?? '',
            compatible_models: formatCompatibleModelsCell(fits.get(p.id) ?? []),
            opening_stock: '',
            active: yn(!p.archivedAt),
            on_hand: p.trackStock || onHand.has(p.id) ? String(onHand.get(p.id) ?? 0) : '',
            on_order: String(p.onOrder),
          };
          return [...cols, ...PRODUCT_CSV_EXPORT_ONLY_COLUMNS].map((c) => cells[c]);
        });
      return { filename: productsCsvFilename(localDateOf(now, shop.timezone)), body: csvDocument([...cols, ...PRODUCT_CSV_EXPORT_ONLY_COLUMNS], rows) };
    });
  }

  private async loadProducts(tx: ScopedTx, shopId: string): Promise<Map<string, ExistingProduct>> {
    const rows = await tx.$queryRaw<(Omit<ExistingProduct, 'compat' | 'onOrder'> & { onOrder: number })[]>`
      SELECT p."id", p."sku", p."name", p."kind"::text AS "kind", p."categoryId", p."barcode", p."priceMinor", p."costMinor",
             p."taxClass"::text AS "taxClass", p."trackStock", p."reorderPoint", p."reorderQty", p."preferredSupplierId",
             p."supplierSku", p."archivedAt",
             EXISTS (SELECT 1 FROM "stock_movements" m WHERE m."shopId" = p."shopId" AND m."productId" = p."id") AS "hasMovements",
             COALESCE((SELECT sum(GREATEST(pl."qtyOrdered" - pl."qtyReceived", 0))
                         FROM "purchase_order_lines" pl
                         JOIN "purchase_orders" po ON po."id" = pl."purchaseOrderId" AND po."shopId" = pl."shopId"
                        WHERE pl."shopId" = p."shopId" AND pl."productId" = p."id"
                          AND po."status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED') AND NOT po."closedShort"), 0)::int AS "onOrder"
        FROM "products" p WHERE p."shopId" = ${shopId}`;
    const models = await tx.productCompatibleModel.findMany({ orderBy: [{ productId: 'asc' }, { position: 'asc' }] });
    const compat = new Map<string, { deviceType: string; brand: string | null; model: string | null }[]>();
    for (const m of models) compat.set(m.productId, [...(compat.get(m.productId) ?? []), m]);
    return new Map(rows.map((r) => [r.id, { ...r, onOrder: Number(r.onOrder), compat: compatKey(compat.get(r.id) ?? []) }]));
  }

  // ---------- Preview ----------

  async preview(actor: Actor, file: Buffer, fields: { mapping?: string; existing: ProductImportExistingMode }, now = new Date()): Promise<ProductImportPreviewResponse> {
    let text: string;
    let parsed: { line: number; cells: string[] }[];
    let separator: ',' | ';';
    try {
      text = decodeCsv(file);
      separator = detectSeparator(text);
      parsed = parseCsv(text, separator);
    } catch (err) {
      throw csvInvalid(err);
    }
    const [headerRow, ...dataRows] = parsed;
    if (!headerRow || headerRow.cells.every((c) => !c.trim())) throw csvInvalid(new CsvError('the first row must contain column names'));
    if (dataRows.length === 0) throw csvInvalid(new CsvError('there are no rows to import'));
    if (dataRows.length > PRODUCT_CSV_MAX_ROWS) throw csvInvalid(new CsvError(`more than ${PRODUCT_CSV_MAX_ROWS.toLocaleString('en-US')} rows`));
    const header = headerRow.cells.map((h) => h.replace(/^\uFEFF/, '').trim());

    const mapping = this.mapping(fields.mapping, header);
    const allowed = new Set<string>(this.importColumns(actor));
    // `cost` without `inventory.view_cost` is ignored (O/M always have it; defence in depth).
    for (const m of mapping) if (m.target !== 'IGNORE' && m.target !== 'EXPORT_ONLY' && !allowed.has(m.target)) m.target = 'IGNORE';
    const check = ProductCsvMapping.safeParse(mapping);
    const mappingProblems = check.success ? [] : [...new Set(check.error.issues.map((i) => i.message))];
    const importBatchId = randomUUID();

    const stored: StoredPreview = await this.db(actor).tx(async (tx) => {
      const version = await productsVersion(tx);
      const base = { shopId: actor.shopId, userId: actor.userId, version, importBatchId, header, mappingProblems, existing: fields.existing, newSuppliers: [], newCategories: [], result: null };
      if (mappingProblems.length) return { ...base, rows: [] };
      const shop = await loadShopInfo(tx);
      return { ...base, ...(await this.evaluate(tx, actor.shopId, shop.currency as CurrencyCode, mapping, dataRows, fields.existing)) };
    });

    const previewId = randomUUID();
    await this.redis.setJson(key(actor.shopId, previewId), stored, TTL);
    const counts = { create: 0, update: 0, unchanged: 0, skip: 0, error: 0 };
    for (const r of stored.rows) counts[r.outcome.toLowerCase() as keyof typeof counts]++;
    return {
      previewId,
      expiresAt: new Date(now.getTime() + TTL * 1000).toISOString(),
      catalogueVersion: stored.version,
      separator,
      mapping: mapping.map((m) => ({
        ...m,
        samples: dataRows
          .map((r) => (r.cells[m.index] ?? '').trim())
          .filter(Boolean)
          .slice(0, 3)
          .map((s) => s.slice(0, 80)),
      })),
      mappingProblems,
      existing: stored.existing,
      counts,
      newSuppliers: stored.newSuppliers,
      newCategories: stored.newCategories,
      openingStockRows: stored.rows.filter((r) => r.applyOpeningStock).length,
      rows: stored.rows.map(previewRow),
    };
  }

  /** The requested mapping (JSON) or the auto-mapping; 400 IMPORT_MAPPING_INVALID for malformed input. */
  private mapping(raw: string | undefined, header: string[]): ProductCsvMapping {
    if (raw === undefined || raw.trim() === '') return autoMapProductCsv(header);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw apiError('IMPORT_MAPPING_INVALID', {}, 'The column matching could not be read. Match the columns again.');
    }
    const shape = ProductCsvMapping.innerType().safeParse(json);
    if (!shape.success) throw apiError('IMPORT_MAPPING_INVALID', {}, 'The column matching could not be read. Match the columns again.');
    const p = ProductCsvMapping.safeParse(shape.data);
    if (!p.success) throw apiError('IMPORT_MAPPING_INVALID', {}, p.error.issues[0]?.message ? `${p.error.issues[0].message}.` : undefined);
    if (p.data.some((m) => m.index >= header.length) || new Set(p.data.map((m) => m.index)).size !== p.data.length) {
      throw apiError('IMPORT_MAPPING_INVALID', {}, 'The column matching does not fit this file. Match the columns again.');
    }
    return p.data.map((m) => ({ ...m, header: header[m.index] ?? m.header }));
  }

  /** Parses, matches and classifies every row (IM1.5–IM1.8). Read-only. */
  private async evaluate(
    tx: ScopedTx,
    shopId: string,
    currency: CurrencyCode,
    mapping: ProductCsvMapping,
    dataRows: { line: number; cells: string[] }[],
    mode: ProductImportExistingMode,
  ): Promise<Pick<StoredPreview, 'rows' | 'newSuppliers' | 'newCategories'>> {
    const products = await this.loadProducts(tx, shopId);
    const [cats, sups] = await Promise.all([
      tx.productCategory.findMany({ select: { id: true, name: true } }),
      tx.supplier.findMany({ select: { id: true, name: true, archivedAt: true } }),
    ]);
    const catByName = new Map(cats.map((c) => [lc(c.name), c.id]));
    const activeSupByName = new Map(sups.filter((s) => !s.archivedAt).map((s) => [lc(s.name), s.id]));
    const supName = new Map(sups.map((s) => [s.id, s.name]));
    const bySku = new Map([...products.values()].map((p) => [lc(p.sku), p]));
    const byBarcode = new Map([...products.values()].filter((p) => p.barcode).map((p) => [lc(p.barcode!), p]));
    const byName = new Map<string, ExistingProduct[]>();
    for (const p of products.values()) if (!p.archivedAt) byName.set(lc(p.name), [...(byName.get(lc(p.name)) ?? []), p]);
    const mapped = mapping.filter((m) => m.target !== 'IGNORE' && m.target !== 'EXPORT_ONLY') as { index: number; target: ProductCsvColumn }[];

    const rows: StoredRow[] = dataRows.map((r) => {
      const cells: Partial<Record<ProductCsvColumn, string>> = {};
      for (const m of mapped) cells[m.target] = unescapeCell(r.cells[m.index] ?? '');
      const present = mapped.filter((m) => (cells[m.target] ?? '').trim() !== '').map((m) => m.target);
      const base = { rowNumber: r.line, productId: null, present, changedFields: [], applyOpeningStock: false, warnings: [], raw: r.cells };
      if (r.cells.every((c) => !c.trim())) return { ...base, outcome: 'ERROR' as const, value: null, errors: [{ column: null, message: `Row ${r.line}: the row is empty` }] };
      const p = parseProductCsvRow(r.line, cells, { currency });
      if (!p.ok) return { ...base, outcome: 'ERROR' as const, value: null, errors: p.errors };
      return { ...base, outcome: 'CREATE' as const, value: p.value, errors: [], warnings: [...p.warnings] };
    });

    const err = (row: StoredRow, column: ProductCsvColumn | null, message: string) => {
      row.outcome = 'ERROR';
      row.errors.push({ column, message: `Row ${row.rowNumber}: ${message}` });
    };
    // IM1.6: duplicates within the file make every row involved an error.
    const dupes = (keyOf: (v: ProductCsvValue) => string | null, column: ProductCsvColumn, label: string) => {
      const seen = new Map<string, StoredRow[]>();
      for (const row of rows) {
        const k = row.value ? keyOf(row.value) : null;
        if (k) seen.set(k, [...(seen.get(k) ?? []), row]);
      }
      for (const list of seen.values()) if (list.length > 1) for (const row of list) err(row, column, `${label} appears more than once in the file (rows ${list.map((x) => x.rowNumber).join(', ')})`);
    };
    dupes((v) => (v.sku ? lc(v.sku) : null), 'sku', 'this SKU');
    dupes((v) => (v.barcode ? lc(v.barcode) : null), 'barcode', 'this barcode');
    dupes((v) => (v.sku ? null : lc(v.name)), 'name', 'this product name (without a SKU)');

    const newSuppliers = new Map<string, string>();
    const newCategories = new Map<string, string>();
    for (const row of rows) {
      const v = row.value;
      if (!v || row.outcome === 'ERROR') continue;
      let match: ExistingProduct | null = null;
      if (v.sku) match = bySku.get(lc(v.sku)) ?? null;
      else {
        const named = byName.get(lc(v.name)) ?? [];
        if (named.length > 1) {
          err(row, 'name', `'${v.name}' matches ${named.length} products – add a sku column to say which`);
          continue;
        }
        match = named[0] ?? null;
      }
      if (v.barcode) {
        const other = byBarcode.get(lc(v.barcode));
        if (other && other.id !== match?.id) {
          err(row, 'barcode', `barcode '${v.barcode}' is already used by ${other.name} (${other.sku})`);
          continue;
        }
      }
      if (match && mode === 'skip') {
        row.outcome = 'SKIP';
        row.productId = match.id;
        continue;
      }
      const has = (c: ProductCsvColumn) => !match || row.present.includes(c);
      if (match && has('active') && !v.active && !match.archivedAt && match.onOrder > 0) {
        err(row, 'active', `${match.name} is on an open purchase order – receive or remove it before archiving`);
        continue;
      }
      // Supplier / category by name (created when missing). An export of a product whose supplier was archived
      // re-imports unchanged: the current (archived) supplier with that name is kept.
      let supplierId: string | null | undefined;
      if (v.supplier && has('supplier')) {
        const current = match?.preferredSupplierId ?? null;
        if (current && lc(supName.get(current) ?? '') === lc(v.supplier)) supplierId = current;
        else supplierId = activeSupByName.get(lc(v.supplier)) ?? null;
        if (!supplierId && !newSuppliers.has(lc(v.supplier))) {
          newSuppliers.set(lc(v.supplier), v.supplier);
          row.warnings.push({ column: 'supplier', message: `Row ${row.rowNumber}: New supplier: ${v.supplier}` });
        }
      }
      let categoryId: string | null | undefined;
      if (v.category && has('category')) {
        categoryId = catByName.get(lc(v.category)) ?? null;
        if (!categoryId && !newCategories.has(lc(v.category))) {
          newCategories.set(lc(v.category), v.category);
          row.warnings.push({ column: 'category', message: `Row ${row.rowNumber}: New category: ${v.category}` });
        }
      }

      const opening = (v.openingStock ?? 0) > 0;
      if (!match) {
        row.applyOpeningStock = opening;
        continue;
      }
      row.productId = match.id;
      row.changedFields = changedColumns(match, v, row.present, {
        supplierChanged: v.supplier ? (supplierId ?? null) !== match.preferredSupplierId : false,
        categoryChanged: v.category ? (categoryId ?? null) !== match.categoryId : false,
      });
      if (opening) {
        if (match.hasMovements) row.warnings.push({ column: 'opening_stock', message: `Row ${row.rowNumber}: opening_stock ignored: product already has stock history – use a stock take` });
        else {
          row.applyOpeningStock = true;
          row.changedFields.push('opening_stock');
        }
      }
      if (row.changedFields.includes('cost') && match.costMinor !== null && v.costMinor !== null) {
        row.warnings.push({ column: 'cost', message: `Row ${row.rowNumber}: cost changes average cost from ${productCsvMoney(match.costMinor, currency)} to ${productCsvMoney(v.costMinor, currency)}` });
      }
      row.outcome = row.changedFields.length ? 'UPDATE' : 'UNCHANGED';
    }
    return { rows, newSuppliers: [...newSuppliers.values()], newCategories: [...newCategories.values()] };
  }

  private async load(actor: Actor, previewId: string): Promise<StoredPreview> {
    if (!/^[0-9a-f-]{36}$/.test(previewId)) throw notFound();
    const p = await this.redis.getJson<StoredPreview>(key(actor.shopId, previewId));
    if (!p) throw apiError('IMPORT_PREVIEW_EXPIRED');
    if (p.userId !== actor.userId || p.shopId !== actor.shopId) throw notFound();
    return p;
  }

  // ---------- Commit ----------

  /**
   * IM1.9: applies the preview in one transaction. Lock order: `products` counter (1b) → suppliers / categories →
   * products → stock levels (`applyStockMovements`) → inventory settings (SKU counter, 6b). A repeated commit of the
   * same preview returns the first result; a concurrent one gets 409 STALE_RECORD (the counter moved).
   */
  async commit(actor: Actor, previewId: string): Promise<ProductImportCommitResponse> {
    const p = await this.load(actor, previewId);
    if (p.result) return p.result;
    if (p.mappingProblems.length) throw apiError('IMPORT_MAPPING_INVALID');
    let result: ProductImportCommitResponse;
    try {
      result = await this.db(actor).tx((tx) => this.apply(tx, actor, p, previewId), { timeout: 60_000, maxWait: 10_000 });
    } catch (err) {
      if (err instanceof ApiException && err.code === 'STALE_RECORD') {
        const again = await this.load(actor, previewId);
        if (again.result) return again.result;
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);
      throw err;
    }
    await this.redis.setJson(key(actor.shopId, previewId), { ...p, result }, TTL);
    return result;
  }

  private async apply(tx: ScopedTx, actor: Actor, p: StoredPreview, previewId: string): Promise<ProductImportCommitResponse> {
    const before = await lockProducts(tx, actor.shopId);
    if (before !== p.version) throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);
    const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0 };
    const work = p.rows.filter((r) => {
      if (r.outcome === 'ERROR') counts.errors++;
      else if (r.outcome === 'SKIP') counts.skipped++;
      else if (r.outcome === 'UNCHANGED') counts.unchanged++;
      return (r.outcome === 'CREATE' || r.outcome === 'UPDATE') && r.value;
    });

    // Suppliers and categories (created when missing; names as first written in the file).
    const sups = await tx.supplier.findMany({ select: { id: true, name: true, archivedAt: true } });
    const supByName = new Map(sups.filter((s) => !s.archivedAt).map((s) => [lc(s.name), s.id]));
    const supName = new Map(sups.map((s) => [s.id, s.name]));
    let newSuppliers = 0;
    for (const name of p.newSuppliers) {
      if (supByName.has(lc(name))) continue;
      const s = await tx.supplier.create({ data: { shopId: actor.shopId, name, createdByUserId: actor.userId }, select: { id: true } });
      supByName.set(lc(name), s.id);
      newSuppliers++;
    }
    const catByName = new Map((await tx.productCategory.findMany({ select: { id: true, name: true } })).map((c) => [lc(c.name), c.id]));
    let newCategories = 0;
    for (const name of p.newCategories) {
      if (catByName.has(lc(name))) continue;
      const c = await tx.productCategory.create({ data: { shopId: actor.shopId, name }, select: { id: true } });
      catByName.set(lc(name), c.id);
      newCategories++;
    }

    // Auto SKUs for new rows without one (PD3: the shared counter skips taken values; stored last).
    const settings = await tx.shopInventorySettings.findFirst({ select: { skuPrefixPart: true, skuPrefixAccessory: true, nextSkuNumber: true } });
    let nextSku = settings?.nextSkuNumber ?? 1;
    const taken = new Set((await tx.product.findMany({ select: { sku: true } })).map((x) => lc(x.sku)));
    for (const r of work) if (r.value?.sku) taken.add(lc(r.value.sku));
    let skuCounterUsed = false;

    const moves: StockMove[] = [];
    const now = new Date();
    for (const row of work) {
      const v = row.value!;
      const cur = row.outcome === 'UPDATE' ? await tx.product.findFirst({ where: { id: row.productId! } }) : null;
      if (row.outcome === 'UPDATE' && !cur) throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);
      // The product's current supplier is kept when the row names it (even archived: an export re-imports unchanged).
      const keep = cur?.preferredSupplierId && v.supplier && lc(supName.get(cur.preferredSupplierId) ?? '') === lc(v.supplier) ? cur.preferredSupplierId : null;
      const supplierId = v.supplier ? (keep ?? supByName.get(lc(v.supplier)) ?? null) : null;
      const categoryId = v.category ? (catByName.get(lc(v.category)) ?? null) : null;
      const compatibleModels = v.compatibleModels.map((m, position) => ({ shopId: actor.shopId, deviceType: m.deviceType, brand: m.brand, model: m.model, modelKey: normaliseModelKey(m.model), position }));
      const first = compatibleModels[0];
      const single = { deviceType: first?.deviceType ?? null, brand: first?.brand ?? null, model: first?.model ?? null, modelKey: first?.modelKey ?? null };
      let productId: string;
      let openingAllowed = row.applyOpeningStock;
      if (row.outcome === 'CREATE') {
        let sku = v.sku;
        if (!sku) {
          const s = suggestSku(v.kind === 'ACCESSORY' ? (settings?.skuPrefixAccessory ?? DEFAULT_SKU_PREFIX_ACCESSORY) : (settings?.skuPrefixPart ?? DEFAULT_SKU_PREFIX_PART), nextSku, (k) => taken.has(k));
          sku = s.sku;
          nextSku = s.nextNumber;
          skuCounterUsed = true;
          taken.add(lc(sku));
        }
        const created = await tx.product.create({
          data: {
            shopId: actor.shopId,
            kind: v.kind,
            name: v.name,
            sku,
            barcode: v.barcode,
            categoryId,
            priceMinor: v.priceMinor,
            costMinor: v.costMinor,
            taxClass: v.taxClass,
            trackStock: v.trackStock || (v.openingStock ?? 0) > 0,
            reorderPoint: v.reorderPoint,
            reorderQty: v.reorderQty,
            preferredSupplierId: supplierId,
            supplierSku: v.supplierSku,
            archivedAt: v.active ? null : now,
            createdByUserId: actor.userId,
            ...single,
            searchText: productSearchText({ name: v.name, sku, barcode: v.barcode, supplierSku: v.supplierSku, compatibleModels: v.compatibleModels }),
          },
          select: { id: true },
        });
        productId = created.id;
        if (compatibleModels.length) await tx.productCompatibleModel.createMany({ data: compatibleModels.map((m) => ({ ...m, productId })) });
        counts.created++;
      } else {
        if (!cur) throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);
        productId = cur.id;
        const has = (c: ProductCsvColumn) => row.present.includes(c);
        // A ticket may have used the product since the preview (movements do not move the counter).
        if (openingAllowed) openingAllowed = !(await tx.stockMovement.findFirst({ where: { productId }, select: { id: true } }));
        const data: Prisma.ProductUncheckedUpdateInput = {
          ...(has('name') ? { name: v.name } : {}),
          ...(has('kind') ? { kind: v.kind } : {}),
          ...(has('barcode') ? { barcode: v.barcode } : {}),
          ...(has('category') ? { categoryId } : {}),
          ...(has('price') ? { priceMinor: v.priceMinor } : {}),
          ...(has('cost') && !openingAllowed ? { costMinor: v.costMinor } : {}),
          ...(has('tax_class') ? { taxClass: v.taxClass } : {}),
          ...(has('track_stock') ? { trackStock: v.trackStock } : {}),
          ...(openingAllowed ? { trackStock: true } : {}),
          ...(has('reorder_point') ? { reorderPoint: v.reorderPoint } : {}),
          ...(has('reorder_qty') ? { reorderQty: v.reorderQty } : {}),
          ...(has('supplier') ? { preferredSupplierId: supplierId } : {}),
          ...(has('supplier_sku') ? { supplierSku: v.supplierSku } : {}),
          ...(has('active') ? { archivedAt: v.active ? null : (cur.archivedAt ?? now) } : {}),
          ...(has('compatible_models') ? single : {}),
        };
        const models = has('compatible_models') ? v.compatibleModels : (await tx.productCompatibleModel.findMany({ where: { productId }, orderBy: { position: 'asc' } })).map((m) => ({ brand: m.brand, model: m.model }));
        await tx.product.update({
          where: { id: productId },
          data: {
            ...data,
            version: { increment: 1 },
            searchText: productSearchText({
              name: has('name') ? v.name : cur.name,
              sku: cur.sku,
              barcode: has('barcode') ? v.barcode : cur.barcode,
              supplierSku: has('supplier_sku') ? v.supplierSku : cur.supplierSku,
              compatibleModels: models,
            }),
          },
        });
        if (has('compatible_models')) {
          await tx.productCompatibleModel.deleteMany({ where: { productId } });
          if (compatibleModels.length) await tx.productCompatibleModel.createMany({ data: compatibleModels.map((m) => ({ ...m, productId })) });
        }
        counts.updated++;
      }
      if (openingAllowed && (v.openingStock ?? 0) > 0) {
        moves.push({ productId, kind: 'IMPORT', quantity: v.openingStock!, unitCostMinor: v.costMinor, note: OPENING_STOCK_NOTE, importBatchId: p.importBatchId });
      }
    }

    // Stock levels (level 4g), then the SKU counter (6b, last).
    const applied = moves.length ? await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId }, moves) : [];
    if (skuCounterUsed) await tx.$executeRaw`UPDATE "shop_inventory_settings" SET "nextSkuNumber" = GREATEST("nextSkuNumber", ${nextSku}) WHERE "shopId" = ${actor.shopId}`;
    const version = await bumpProducts(tx);
    const summary = { ...counts, movements: applied.length, newSuppliers, newCategories, importBatchId: p.importBatchId };
    await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'products.imported', entityId: actor.shopId, after: summary });
    return {
      ...summary,
      errorCsvUrl: counts.errors > 0 ? `/api/products/import/${previewId}/errors.csv` : null,
      catalogueVersion: version,
    };
  }

  /** The ERROR rows as uploaded plus an `errors` column (IM1.9). */
  async errorsCsv(actor: Actor, previewId: string): Promise<string> {
    const p = await this.load(actor, previewId);
    return csvDocument(
      [...p.header, 'errors'],
      p.rows.filter((r) => r.outcome === 'ERROR').map((r) => [...p.header.map((_, i) => r.raw[i] ?? ''), r.errors.map((e) => e.message).join('; ')]),
    );
  }
}

function csvInvalid(err: unknown): ApiException {
  return apiError('CSV_INVALID', { reason: err instanceof CsvError ? err.message : 'the file could not be read' });
}

function previewRow(r: StoredRow): ProductImportPreviewRow {
  return {
    rowNumber: r.rowNumber,
    outcome: r.outcome,
    productId: r.outcome === 'CREATE' || r.outcome === 'ERROR' ? null : r.productId,
    name: r.value?.name ?? null,
    sku: r.value?.sku ?? null,
    changedFields: r.changedFields,
    errors: r.errors,
    warnings: r.warnings,
  };
}

function compatKey(models: readonly { deviceType: string; brand: string | null; model: string | null }[]): string {
  return models.map((m) => `${m.deviceType}:${lc(m.brand ?? '')}:${lc(m.model ?? '')}`).join(';');
}

/** CSV columns (present in the row) whose value differs from the stored product. */
function changedColumns(p: ExistingProduct, v: ProductCsvValue, present: ProductCsvColumn[], o: { supplierChanged: boolean; categoryChanged: boolean }): string[] {
  const checks: Record<Fieldable, () => boolean> = {
    sku: () => false,
    name: () => p.name !== v.name,
    kind: () => p.kind !== v.kind,
    category: () => o.categoryChanged,
    barcode: () => (p.barcode ?? '') !== (v.barcode ?? ''),
    price: () => p.priceMinor !== v.priceMinor,
    cost: () => p.costMinor !== v.costMinor,
    tax_class: () => p.taxClass !== v.taxClass,
    track_stock: () => p.trackStock !== v.trackStock,
    reorder_point: () => p.reorderPoint !== v.reorderPoint,
    reorder_qty: () => p.reorderQty !== v.reorderQty,
    supplier: () => o.supplierChanged,
    supplier_sku: () => (p.supplierSku ?? '') !== (v.supplierSku ?? ''),
    compatible_models: () => p.compat !== compatKey(v.compatibleModels),
    active: () => (p.archivedAt === null) !== v.active,
  };
  return present.filter((c): c is Fieldable => c !== 'opening_stock').filter((c) => checks[c]());
}
