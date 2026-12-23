import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  autoMapProductCsv,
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
import { applyStockMovements, Prisma, type Product, type ScopedTx, type StockMove } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { type AuditEvent, writeAudit, writeAudits } from '../common/audit';
import { ApiException, apiError, notFound } from '../common/errors';
import { localDateOf } from '../common/time';
import { CsvError, csvDocument, decodeCsv, detectSeparator, parseCsv, unescapeCell } from '../catalog/csv';
import { RedisService } from '../files/redis.service';
import { bumpProductCatalogue, type CompatRow, lockProductCatalogue, productCatalogueVersion, productSearchText } from '../inventory/inventory-read';
import { PrismaService } from '../prisma/prisma.service';
import { poCoverageByProduct } from '../purchasing/po-read';
import { lockProducts } from '../repair/locks';
import { loadShopInfo } from '../repair/read';

const OPENING_STOCK_NOTE = 'Opening stock (import)';
const STALE_MESSAGE = 'Products changed since this preview. Upload the file again.';
/** Rows per multi-row INSERT / UPDATE statement of the commit (well under Postgres' 65,535 bind parameters). */
const CHUNK = 500;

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
  /**
   * Review S4-6: the matched product's fields that purchasing changes WITHOUT moving the catalogue counter (tracking
   * on at a PO receipt, preferred supplier from "Create POs from low stock", average cost at a receipt). The commit
   * fails a row that writes one of them when it moved since the preview.
   */
  base?: { trackStock: boolean; preferredSupplierId: string | null; costMinor: number | null } | null;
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
        tx.$queryRaw<{ productId: string; onHand: number }[]>`
          SELECT l."productId", l."onHand" FROM "stock_levels" l
            JOIN "locations" loc ON loc."id" = l."locationId" AND loc."shopId" = l."shopId" AND loc."isPrimary"
           WHERE l."shopId" = app_current_shop_id()`,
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
    const rows = await tx.$queryRaw<Omit<ExistingProduct, 'compat' | 'onOrder'>[]>`
      SELECT p."id", p."sku", p."name", p."kind"::text AS "kind", p."categoryId", p."barcode", p."priceMinor", p."costMinor",
             p."taxClass"::text AS "taxClass", p."trackStock", p."reorderPoint", p."reorderQty", p."preferredSupplierId",
             p."supplierSku", p."archivedAt",
             EXISTS (SELECT 1 FROM "stock_movements" m WHERE m."shopId" = p."shopId" AND m."productId" = p."id") AS "hasMovements"
        FROM "products" p WHERE p."shopId" = ${shopId}`;
    // Review S4-8: on order through the shared rule (po-read `poCoverageByProduct`).
    const coverage = await poCoverageByProduct(tx);
    const models = await tx.productCompatibleModel.findMany({ orderBy: [{ productId: 'asc' }, { position: 'asc' }] });
    const compat = new Map<string, { deviceType: string; brand: string | null; model: string | null }[]>();
    for (const m of models) compat.set(m.productId, [...(compat.get(m.productId) ?? []), m]);
    return new Map(rows.map((r) => [r.id, { ...r, onOrder: coverage.get(r.id)?.onOrder ?? 0, compat: compatKey(compat.get(r.id) ?? []) }]));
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
      const version = await productCatalogueVersion(tx);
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
      row.base = { trackStock: match.trackStock, preferredSupplierId: match.preferredSupplierId, costMinor: match.costMinor };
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
   * IM1.9: applies the preview in one transaction. Lock order: `products` counter (1b) → every Update row's product
   * (4f, one sorted statement, review S4-2) → stock levels (`applyStockMovements`, 4g) → inventory settings (SKU
   * counter, 6b). New suppliers / categories / products are inserts (no lock waits). A repeated commit of the same
   * preview returns the first result; a concurrent one gets 409 STALE_RECORD (the counter moved).
   *
   * Review S4-3: set-based (a 5,000-row file is a few dozen statements, not ~15k), one retry at most.
   */
  async commit(actor: Actor, previewId: string): Promise<ProductImportCommitResponse> {
    const p = await this.load(actor, previewId);
    if (p.result) return p.result;
    if (p.mappingProblems.length) throw apiError('IMPORT_MAPPING_INVALID');
    let out: { result: ProductImportCommitResponse; rows: StoredRow[] };
    try {
      out = await this.prisma
        .forShop({ shopId: actor.shopId, userId: actor.userId }, { maxRetries: 1 })
        .tx((tx) => this.apply(tx, actor, p, previewId), { timeout: 55_000, maxWait: 10_000 });
    } catch (err) {
      if (err instanceof ApiException && err.code === 'STALE_RECORD') {
        const again = await this.load(actor, previewId);
        if (again.result) return again.result;
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);
      throw err;
    }
    // Rows failed at commit (S4-6) join the error CSV.
    await this.redis.setJson(key(actor.shopId, previewId), { ...p, rows: out.rows, result: out.result }, TTL);
    return out.result;
  }

  private async apply(tx: ScopedTx, actor: Actor, p: StoredPreview, previewId: string): Promise<{ result: ProductImportCommitResponse; rows: StoredRow[] }> {
    const before = await lockProductCatalogue(tx, actor.shopId);
    if (before !== p.version) throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);
    const rows: StoredRow[] = p.rows.map((r) => ({ ...r, errors: [...r.errors] }));

    // Level 4f, once and sorted (S4-2): every product an Update row writes. Then read them under the lock.
    const updateIds = [...new Set(rows.filter((r) => r.outcome === 'UPDATE' && r.value && r.productId).map((r) => r.productId!))];
    await lockProducts(tx, updateIds);
    const current = new Map<string, Product>();
    for (const ids of chunks(updateIds, 5_000)) for (const row of await tx.product.findMany({ where: { id: { in: ids } } })) current.set(row.id, row);
    if (current.size !== updateIds.length) throw new ApiException(409, 'STALE_RECORD', STALE_MESSAGE);

    // S4-6: purchasing writes that do not move the counter. Re-check what they change for the rows that write it.
    const fail = (row: StoredRow, column: ProductCsvColumn, message: string) => {
      row.outcome = 'ERROR';
      row.errors.push({ column, message: `Row ${row.rowNumber}: ${message}` });
    };
    const archives = (row: StoredRow) => row.present.includes('active') && !row.value!.active && !current.get(row.productId!)!.archivedAt;
    const updates = rows.filter((r) => r.outcome === 'UPDATE' && r.value);
    const onOpenPo = await poCoverageByProduct(
      tx,
      updates.filter(archives).map((r) => r.productId!),
    );
    for (const row of updates) {
      const cur = current.get(row.productId!)!;
      const b = row.base;
      if (archives(row) && onOpenPo.get(cur.id)?.firstOpenPo) fail(row, 'active', `${cur.name} is on an open purchase order – receive or remove it before archiving`);
      else if (b && row.present.includes('track_stock') && cur.trackStock !== b.trackStock) fail(row, 'track_stock', `stock tracking of ${cur.name} changed since the preview – upload the file again`);
      else if (b && row.present.includes('supplier') && cur.preferredSupplierId !== b.preferredSupplierId) fail(row, 'supplier', `the preferred supplier of ${cur.name} changed since the preview – upload the file again`);
      else if (b && row.present.includes('cost') && cur.costMinor !== b.costMinor) fail(row, 'cost', `the average cost of ${cur.name} changed since the preview – upload the file again`);
    }

    const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0 };
    for (const r of rows) {
      if (r.outcome === 'ERROR') counts.errors++;
      else if (r.outcome === 'SKIP') counts.skipped++;
      else if (r.outcome === 'UNCHANGED') counts.unchanged++;
    }
    const work = rows.filter((r) => (r.outcome === 'CREATE' || r.outcome === 'UPDATE') && r.value);

    // Suppliers and categories (created when missing; names as first written in the file).
    const sups = await tx.supplier.findMany({ select: { id: true, name: true, archivedAt: true } });
    const supByName = new Map(sups.filter((s) => !s.archivedAt).map((s) => [lc(s.name), s.id]));
    const supName = new Map(sups.map((s) => [s.id, s.name]));
    const missingSups = [...new Map(p.newSuppliers.filter((n) => !supByName.has(lc(n))).map((n) => [lc(n), n])).values()];
    if (missingSups.length) {
      const made = await tx.supplier.createManyAndReturn({ data: missingSups.map((name) => ({ shopId: actor.shopId, name, createdByUserId: actor.userId })), select: { id: true, name: true } });
      for (const s of made) supByName.set(lc(s.name), s.id);
    }
    const catByName = new Map((await tx.productCategory.findMany({ select: { id: true, name: true } })).map((c) => [lc(c.name), c.id]));
    const missingCats = [...new Map(p.newCategories.filter((n) => !catByName.has(lc(n))).map((n) => [lc(n), n])).values()];
    if (missingCats.length) {
      const made = await tx.productCategory.createManyAndReturn({ data: missingCats.map((name) => ({ shopId: actor.shopId, name })), select: { id: true, name: true } });
      for (const c of made) catByName.set(lc(c.name), c.id);
    }

    // Auto SKUs for new rows without one (PD3: the shared counter skips taken values; stored last).
    const settings = await tx.shopInventorySettings.findFirst({ select: { skuPrefixPart: true, skuPrefixAccessory: true, nextSkuNumber: true } });
    let nextSku = settings?.nextSkuNumber ?? 1;
    const taken = new Set((await tx.product.findMany({ select: { sku: true } })).map((x) => lc(x.sku)));
    for (const r of work) if (r.value?.sku) taken.add(lc(r.value.sku));
    let skuCounterUsed = false;

    // A ticket or receipt may have moved an Update row's product since the preview (movements do not move the
    // counter): its opening stock is then ignored (one query for all of them).
    const openingIds = work.filter((r) => r.outcome === 'UPDATE' && r.applyOpeningStock).map((r) => r.productId!);
    const moved = new Set(
      openingIds.length
        ? (await tx.$queryRaw<{ productId: string }[]>`
            SELECT DISTINCT "productId" FROM "stock_movements" WHERE "shopId" = app_current_shop_id() AND "productId" = ANY(${openingIds}::text[])`).map((r) => r.productId)
        : [],
    );
    // Compatible models of Update rows that keep theirs (for the search text).
    const keepModelsIds = work.filter((r) => r.outcome === 'UPDATE' && !r.present.includes('compatible_models')).map((r) => r.productId!);
    const keptModels = new Map<string, CompatRow[]>();
    for (const ids of chunks(keepModelsIds, 5_000)) {
      for (const m of await tx.productCompatibleModel.findMany({ where: { productId: { in: ids } }, orderBy: [{ productId: 'asc' }, { position: 'asc' }] })) {
        keptModels.set(m.productId, [...(keptModels.get(m.productId) ?? []), { deviceType: m.deviceType as CompatRow['deviceType'], brand: m.brand, model: m.model }]);
      }
    }

    const now = new Date();
    const creates: { row: StoredRow; data: Prisma.ProductCreateManyInput }[] = [];
    const updated: UpdateRow[] = [];
    const compatWrites: { productId: string | null; sku: string; models: ProductCsvValue['compatibleModels'] }[] = [];
    const costAudits: AuditEvent[] = [];
    const moves: (StockMove & { sku: string })[] = [];
    for (const row of work) {
      const v = row.value!;
      const cur = row.outcome === 'UPDATE' ? current.get(row.productId!)! : null;
      // The product's current supplier is kept when the row names it (even archived: an export re-imports unchanged).
      const keep = cur?.preferredSupplierId && v.supplier && lc(supName.get(cur.preferredSupplierId) ?? '') === lc(v.supplier) ? cur.preferredSupplierId : null;
      const supplierId = v.supplier ? (keep ?? supByName.get(lc(v.supplier)) ?? null) : null;
      const categoryId = v.category ? (catByName.get(lc(v.category)) ?? null) : null;
      const first = v.compatibleModels[0];
      const single = { deviceType: first?.deviceType ?? null, brand: first?.brand ?? null, model: first?.model ?? null, modelKey: normaliseModelKey(first?.model ?? null) };
      if (!cur) {
        let sku = v.sku;
        if (!sku) {
          const s = suggestSku(v.kind === 'ACCESSORY' ? (settings?.skuPrefixAccessory ?? DEFAULT_SKU_PREFIX_ACCESSORY) : (settings?.skuPrefixPart ?? DEFAULT_SKU_PREFIX_PART), nextSku, (k) => taken.has(k));
          sku = s.sku;
          nextSku = s.nextNumber;
          skuCounterUsed = true;
          taken.add(lc(sku));
        }
        creates.push({
          row,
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
            searchText: productSearchText({ name: v.name, sku, barcode: v.barcode, supplierSku: v.supplierSku }, v.compatibleModels),
          },
        });
        if (v.compatibleModels.length) compatWrites.push({ productId: null, sku, models: v.compatibleModels });
        if (row.applyOpeningStock && (v.openingStock ?? 0) > 0) {
          moves.push({ sku, productId: '', kind: 'IMPORT', quantity: v.openingStock!, unitCostMinor: v.costMinor, note: OPENING_STOCK_NOTE, importBatchId: p.importBatchId });
        }
        counts.created++;
        continue;
      }
      const has = (c: ProductCsvColumn) => row.present.includes(c);
      const openingAllowed = row.applyOpeningStock && !moved.has(cur.id);
      const next: UpdateRow = {
        id: cur.id,
        name: has('name') ? v.name : cur.name,
        kind: has('kind') ? v.kind : cur.kind,
        barcode: has('barcode') ? v.barcode : cur.barcode,
        categoryId: has('category') ? categoryId : cur.categoryId,
        priceMinor: has('price') ? v.priceMinor : cur.priceMinor,
        costMinor: has('cost') && !openingAllowed ? v.costMinor : cur.costMinor,
        taxClass: has('tax_class') ? v.taxClass : cur.taxClass,
        trackStock: openingAllowed ? true : has('track_stock') ? v.trackStock : cur.trackStock,
        reorderPoint: has('reorder_point') ? v.reorderPoint : cur.reorderPoint,
        reorderQty: has('reorder_qty') ? v.reorderQty : cur.reorderQty,
        preferredSupplierId: has('supplier') ? supplierId : cur.preferredSupplierId,
        supplierSku: has('supplier_sku') ? v.supplierSku : cur.supplierSku,
        archivedAt: has('active') ? (v.active ? null : (cur.archivedAt ?? now)) : cur.archivedAt,
        ...(has('compatible_models') ? single : { deviceType: cur.deviceType, brand: cur.brand, model: cur.model, modelKey: cur.modelKey }),
        searchText: '',
      };
      next.searchText = productSearchText(
        { name: next.name, sku: cur.sku, barcode: next.barcode, supplierSku: next.supplierSku },
        has('compatible_models') ? v.compatibleModels : (keptModels.get(cur.id) ?? []),
      );
      updated.push(next);
      if (has('compatible_models')) compatWrites.push({ productId: cur.id, sku: cur.sku, models: v.compatibleModels });
      // Review S4-9: a cost changed by the file is audited like a hand correction, one `product.cost_changed` per
      // product (the `products.imported` summary below carries the batch id).
      if (next.costMinor !== cur.costMinor) {
        costAudits.push({
          shopId: actor.shopId,
          actorUserId: actor.userId,
          action: 'product.cost_changed',
          entityId: cur.id,
          before: { costMinor: cur.costMinor },
          after: { costMinor: next.costMinor, importBatchId: p.importBatchId },
        });
      }
      if (openingAllowed && (v.openingStock ?? 0) > 0) {
        moves.push({ sku: cur.sku, productId: cur.id, kind: 'IMPORT', quantity: v.openingStock!, unitCostMinor: v.costMinor, note: OPENING_STOCK_NOTE, importBatchId: p.importBatchId });
      }
      counts.updated++;
    }

    // Inserts (multi-row), then the set-based update of every Update row.
    const idBySku = new Map<string, string>();
    for (const part of chunks(creates, CHUNK)) {
      const made = await tx.product.createManyAndReturn({ data: part.map((c) => c.data), select: { id: true, sku: true } });
      for (const m of made) idBySku.set(lc(m.sku), m.id);
    }
    for (const part of chunks(updated, CHUNK)) await updateProducts(tx, part, now);
    const replaced = compatWrites.filter((c) => c.productId).map((c) => c.productId!);
    for (const ids of chunks(replaced, 5_000)) await tx.productCompatibleModel.deleteMany({ where: { productId: { in: ids } } });
    const compatRows = compatWrites.flatMap((c) => {
      const productId = c.productId ?? idBySku.get(lc(c.sku))!;
      return c.models.map((m, position) => ({ shopId: actor.shopId, productId, deviceType: m.deviceType, brand: m.brand, model: m.model, modelKey: normaliseModelKey(m.model), position }));
    });
    for (const part of chunks(compatRows, 2_000)) await tx.productCompatibleModel.createMany({ data: part });

    // Stock levels (level 4g), then the SKU counter (6b, last).
    const stockMoves: StockMove[] = moves.map(({ sku, ...m }) => ({ ...m, productId: m.productId || idBySku.get(lc(sku))! }));
    const applied = stockMoves.length ? await applyStockMovements(tx, { shopId: actor.shopId, userId: actor.userId }, stockMoves) : [];
    if (skuCounterUsed) await tx.$executeRaw`UPDATE "shop_inventory_settings" SET "nextSkuNumber" = GREATEST("nextSkuNumber", ${nextSku}) WHERE "shopId" = ${actor.shopId}`;
    const version = await bumpProductCatalogue(tx);
    const summary = {
      ...counts,
      movements: applied.length,
      newSuppliers: missingSups.length,
      newCategories: missingCats.length,
      importBatchId: p.importBatchId,
    };
    await writeAudits(tx, costAudits);
    await writeAudit(tx, { shopId: actor.shopId, actorUserId: actor.userId, action: 'products.imported', entityId: actor.shopId, after: summary });
    return {
      rows,
      result: {
        ...summary,
        errorCsvUrl: counts.errors > 0 ? `/api/products/import/${previewId}/errors.csv` : null,
        catalogueVersion: version,
      },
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

/** The full next state of an Update row's product (every column the import may write). */
interface UpdateRow {
  id: string;
  name: string;
  kind: string;
  barcode: string | null;
  categoryId: string | null;
  priceMinor: number;
  costMinor: number | null;
  taxClass: string;
  trackStock: boolean;
  reorderPoint: number | null;
  reorderQty: number | null;
  preferredSupplierId: string | null;
  supplierSku: string | null;
  archivedAt: Date | null;
  deviceType: string | null;
  brand: string | null;
  model: string | null;
  modelKey: string | null;
  searchText: string;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** One UPDATE … FROM (VALUES …) for these rows (their product rows are already locked); `version` +1 each. */
async function updateProducts(tx: ScopedTx, rows: readonly UpdateRow[], now: Date): Promise<void> {
  if (rows.length === 0) return;
  const values = rows.map(
    (r) => Prisma.sql`(${r.id}::text, ${r.name}::text, ${r.kind}::"ProductKind", ${r.barcode}::text, ${r.categoryId}::text, ${r.priceMinor}::int,
      ${r.costMinor}::int, ${r.taxClass}::"TaxClass", ${r.trackStock}::boolean, ${r.reorderPoint}::int, ${r.reorderQty}::int,
      ${r.preferredSupplierId}::text, ${r.supplierSku}::text, ${iso(r.archivedAt)}::timestamp, ${r.deviceType}::"DeviceType", ${r.brand}::text,
      ${r.model}::text, ${r.modelKey}::text, ${r.searchText}::text)`,
  );
  await tx.$executeRaw`
    UPDATE "products" AS p SET
      "name" = v."name", "kind" = v."kind", "barcode" = v."barcode", "categoryId" = v."categoryId", "priceMinor" = v."priceMinor",
      "costMinor" = v."costMinor", "taxClass" = v."taxClass", "trackStock" = v."trackStock", "reorderPoint" = v."reorderPoint",
      "reorderQty" = v."reorderQty", "preferredSupplierId" = v."preferredSupplierId", "supplierSku" = v."supplierSku",
      "archivedAt" = v."archivedAt", "deviceType" = v."deviceType", "brand" = v."brand", "model" = v."model", "modelKey" = v."modelKey",
      "searchText" = v."searchText", "version" = p."version" + 1, "updatedAt" = ${now.toISOString()}::timestamp
    FROM (VALUES ${Prisma.join(values)}) AS v("id", "name", "kind", "barcode", "categoryId", "priceMinor", "costMinor", "taxClass", "trackStock",
      "reorderPoint", "reorderQty", "preferredSupplierId", "supplierSku", "archivedAt", "deviceType", "brand", "model", "modelKey", "searchText")
    WHERE p."id" = v."id" AND p."shopId" = app_current_shop_id()`;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
