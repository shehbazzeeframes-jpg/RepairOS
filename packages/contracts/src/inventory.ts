import { z } from 'zod';
import { CursorQuery, IdParam, IsoDateTime, LocalDate, RecordVersion, UserRef } from './common';
import { DEVICE_TYPES } from './device-catalogue';
import { StockFilter, StockStatus } from './inventory-helpers';
import { CurrencyCode } from './markets';
import { ArchivedFilter, PriceInput, ProductKind, ServiceMatchGroup, Sku } from './pricing';
import { TaxClass } from './tax-engine';
import { optionalText } from './validators';

/**
 * Sprint 4 inventory contracts (docs/stories/sprint4-inventory.md §1–§6, §9): products as Inventory sees them,
 * categories, compatible models, stock levels and the movement ledger, adjustments, manual receive, stock takes,
 * Settings → Inventory, the summary tile and scan lookup.
 *
 * Cost stripping (C18): every field documented "cost" is OMITTED (absent, not null) unless the caller has
 * `inventory.view_cost`. The schemas mark them `.optional()` for that reason; a per-route API test asserts absence.
 * Quantities are integers; on-hand may be negative (C3). Costs are excluding tax (C16), integer minor units.
 */

const DeviceTypeEnum = z.enum(DEVICE_TYPES);

// ---------- Limits ----------

/** Quantity bound for adjust, receive, opening stock, counts, PO lines, reorder settings. */
export const MAX_STOCK_QUANTITY = 99_999;
export const MAX_COMPATIBLE_MODELS = 20;
export const MAX_PRODUCT_CATEGORIES = 200;
export const MAX_STOCK_COUNT_LINES = 5_000;
export const MAX_LABEL_COPIES = 100;
export const MAX_LABELS_PER_JOB = 500;

const StockQty = z.number().int().min(1, 'Use 1 or more').max(MAX_STOCK_QUANTITY, 'Use 99,999 or less');
const StockQtyOrZero = z.number().int().min(0, 'Use 0 or more').max(MAX_STOCK_QUANTITY, 'Use 99,999 or less');
/** Movement/adjustment note: optional 3–200 chars (required for some reasons). */
const MovementNote = z.string().trim().min(3, 'Use at least 3 characters').max(200, 'Use 200 characters or fewer');

// ---------- Field schemas ----------

/** BC1: 1–48 printable ASCII after trimming. `null`/"" = no barcode. Unique per shop case-insensitively. */
export const Barcode = z
  .string()
  .trim()
  .min(1, 'Enter a barcode')
  .max(48, 'Use 48 characters or fewer')
  .regex(/^[\x20-\x7E]+$/, 'Use letters, numbers and symbols a scanner can read (no accents or emoji)');

/** Settings → Inventory SKU prefix: 0–6 of `[A-Z0-9-]` (PD3.1). */
export const SkuPrefix = z
  .string()
  .trim()
  .max(6, 'Use 6 characters or fewer')
  .regex(/^[A-Z0-9-]*$/, 'Use capital letters, numbers and -');

export const ReorderPoint = z.number().int().min(0).max(MAX_STOCK_QUANTITY);
export const ReorderQty = z.number().int().min(1).max(MAX_STOCK_QUANTITY);

// ---------- Categories (PD5) ----------

export const CategoryName = z.string().trim().min(1, 'Enter a name').max(40, 'Use 40 characters or fewer');

export const ProductCategory = z.object({
  id: z.string(),
  name: z.string(),
  /** Products (active and archived) in the category. */
  productCount: z.number().int().min(0),
  createdAt: IsoDateTime,
});
export type ProductCategory = z.infer<typeof ProductCategory>;

/**
 * GET /api/product-categories · `inventory.view` → 200 `ProductCategoryListResponse` (by name).
 * POST · `inventory.manage` `CreateCategoryInput` → 201 `ProductCategory`; audit `product_category.created`.
 * PATCH /:id · `inventory.manage` `UpdateCategoryInput` → 200; audit `product_category.updated`.
 * DELETE /:id?moveProducts=true · `inventory.manage` → 204. A category in use needs `moveProducts=true` (its products
 * move to "No category"); otherwise 409 CONFLICT with `{ productCount }`. Audit `product_category.deleted`.
 * Errors: 409 CATEGORY_DUPLICATE (case-insensitive), 409 CATEGORY_LIMIT_REACHED (200).
 */
export const CreateCategoryInput = z.object({ name: CategoryName }).strict();
export type CreateCategoryInput = z.infer<typeof CreateCategoryInput>;
export const UpdateCategoryInput = z.object({ name: CategoryName }).strict();
export type UpdateCategoryInput = z.infer<typeof UpdateCategoryInput>;
export const DeleteCategoryQuery = z.object({
  moveProducts: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === true || v === 'true' || v === '1'),
});
export type DeleteCategoryQuery = z.infer<typeof DeleteCategoryQuery>;
export const ProductCategoryListResponse = z.object({ items: z.array(ProductCategory) });
export type ProductCategoryListResponse = z.infer<typeof ProductCategoryListResponse>;

// ---------- Compatible models (PD2, C36) ----------

/** One "fits" row: type + brand (+ model). Matched with contracts `normaliseModelKey`. */
export const CompatibleModel = z.object({
  deviceType: DeviceTypeEnum,
  brand: z.string(),
  model: z.string().nullable(),
});
export type CompatibleModel = z.infer<typeof CompatibleModel>;

export const CompatibleModelInput = z
  .object({
    deviceType: DeviceTypeEnum,
    brand: z.string().trim().min(1, 'Enter a brand').max(40, 'Use 40 characters or fewer'),
    model: optionalText(60),
  })
  .strict();
export type CompatibleModelInput = z.input<typeof CompatibleModelInput>;

export const CompatibleModelsInput = z.array(CompatibleModelInput).max(MAX_COMPATIBLE_MODELS, `Use up to ${MAX_COMPATIBLE_MODELS} models`);

// ---------- Stock on a product ----------

/** Stock block of a product. `onHand` is null while tracking is off (frozen and hidden, PD4.3). */
export const ProductStock = z.object({
  trackStock: z.boolean(),
  onHand: z.number().int().nullable(),
  status: StockStatus,
  /** `isLowStock` (negative counts as low, C22). */
  isLow: z.boolean(),
  onOrder: z.number().int().min(0),
  reorderPoint: z.number().int().nullable(),
  reorderQty: z.number().int().nullable(),
  /** LS4 `suggestReorderQty().quantity` while low; null when not low (spec G22). */
  suggestedReorderQty: z.number().int().min(1).nullable(),
  /**
   * LS1.3 / G22: the first open PO (oldest) with an unreceived line for a LOW product whose on-hand + on order > reorder
   * point ("Covered by PO-0007"); null otherwise.
   */
  coveredByPoId: z.string().nullable(),
  coveredByPoNumber: z.string().nullable(),
  lastMovementAt: IsoDateTime.nullable(),
});
export type ProductStock = z.infer<typeof ProductStock>;

export const SupplierRef = z.object({ id: z.string(), name: z.string(), archived: z.boolean() });
export type SupplierRef = z.infer<typeof SupplierRef>;

/**
 * A product as Inventory returns it (list row and detail). Supersedes the Sprint 3 `Product` DTO once the catalog
 * routes move (the Sprint 3 picker shape stays a subset: id, kind, name, sku, priceMinor, currency, taxClass).
 * Cost fields (`costMinor` = average cost, `stockValueMinor`) only with `inventory.view_cost`.
 */
export const InventoryProduct = z.object({
  id: z.string(),
  kind: ProductKind,
  name: z.string(),
  sku: z.string(),
  barcode: z.string().nullable(),
  category: z.object({ id: z.string(), name: z.string() }).nullable(),
  /** In the shop's display mode (`pricesIncludeTax`). */
  priceMinor: z.number().int().min(0),
  currency: CurrencyCode,
  taxClass: TaxClass,
  /** cost: average cost (C4), minor-unit precision (PKR may hold paisa; display with `displayAverageCost`). */
  costMinor: z.number().int().min(0).nullable().optional(),
  /** cost: max(onHand, 0) × average; null = unknown cost or untracked. */
  stockValueMinor: z.number().int().nullable().optional(),
  stock: ProductStock,
  /** Visible with `inventory.view` (SU1.5, G3); the UI links it only for `purchasing.manage`. */
  preferredSupplier: SupplierRef.nullable(),
  /** = `preferredSupplier?.name ?? null` (spec §22.1). */
  preferredSupplierName: z.string().nullable(),
  supplierSku: z.string().nullable(),
  compatibleModels: z.array(CompatibleModel),
  notes: z.string().nullable(),
  /**
   * Sprint 5 (WA1.1): 0–730 days; null = the shop's default for parts and accessories
   * (`ShopSalesSettings.defaultProductWarrantyDays`). Optional until the API fills it.
   */
  warrantyDays: z.number().int().min(0).max(730).nullable().optional(),
  /** False until the first movement; the CSV import applies opening stock only when false (C34). */
  hasMovements: z.boolean(),
  archivedAt: IsoDateTime.nullable(),
  version: RecordVersion,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type InventoryProduct = z.infer<typeof InventoryProduct>;

/** A list/picker row: the product plus the Sprint 3 ranking fields (only meaningful with `deviceId`). */
export const InventoryProductRow = InventoryProduct.extend({ rankGroup: ServiceMatchGroup, isSuggested: z.boolean() });
export type InventoryProductRow = z.infer<typeof InventoryProductRow>;

/** Detail adds the open PO lines for the product (Purchase orders tab, PD2.5 archive check). */
export const InventoryProductDetail = InventoryProduct.extend({
  openPurchaseOrderLines: z.array(
    z.object({
      purchaseOrderId: z.string(),
      numberLabel: z.string(),
      status: z.enum(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED']),
      qtyOrdered: z.number().int(),
      qtyReceived: z.number().int(),
      expectedAt: LocalDate.nullable(),
    }),
  ),
});
export type InventoryProductDetail = z.infer<typeof InventoryProductDetail>;

export const ProductSort = z.enum(['name', 'on_hand', 'last_movement']);
export type ProductSort = z.infer<typeof ProductSort>;

/**
 * GET /api/products?q&categoryId&kind&stock&supplierId&archived&sort&deviceId&cursor&limit · `inventory.view`
 * → 200 `InventoryProductListResponse`.
 * - `q` (trigram on searchText: name, SKU, barcode, supplier SKU, compatible models; any word order).
 * - `stock` = `StockFilter` ("low" includes negative). `supplierId` needs `purchasing.manage` (ignored otherwise).
 * - `deviceId` ranks the part picker as in Sprint 3 (all compatible models), parts before accessories, in-stock first
 *   within equal ranks (TP1.1). p95 < 200 ms at 10,000 products.
 * `categoryId=none` filters "No category".
 */
export const InventoryProductListQuery = z.object({
  q: z.string().trim().min(1).max(100).optional(),
  categoryId: z.union([IdParam, z.literal('none')]).optional(),
  kind: ProductKind.optional(),
  stock: StockFilter.optional(),
  supplierId: IdParam.optional(),
  archived: ArchivedFilter.default('active'),
  sort: ProductSort.default('name'),
  deviceId: IdParam.optional(),
  /** Sprint 6 (screen spec §4.4): `missing` = parts and accessories without a cost (`costMinor` null). */
  cost: z.enum(['missing']).optional(),
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type InventoryProductListQuery = z.infer<typeof InventoryProductListQuery>;

export const InventoryProductListResponse = z.object({ items: z.array(InventoryProductRow), nextCursor: z.string().nullable(), hasAny: z.boolean().optional() });
export type InventoryProductListResponse = z.infer<typeof InventoryProductListResponse>;

const productWriteFields = {
  name: z.string().trim().min(1, 'Enter a name').max(120, 'Use 120 characters or fewer'),
  kind: ProductKind,
  sku: Sku,
  barcode: Barcode.nullish(),
  categoryId: IdParam.nullish(),
  price: PriceInput,
  taxClass: TaxClass,
  trackStock: z.boolean(),
  reorderPoint: ReorderPoint.nullish(),
  reorderQty: ReorderQty.nullish(),
  /** Needs `purchasing.manage` to change (403 FORBIDDEN at `preferredSupplierId`). */
  preferredSupplierId: IdParam.nullish(),
  supplierSku: optionalText(40),
  compatibleModels: CompatibleModelsInput,
  notes: optionalText(500),
  /** Sprint 5 (WA1.1): 0–730; null/omitted = the shop default. */
  warrantyDays: z.number().int().min(0, 'Use 0 or more').max(730, 'Use 730 days or fewer').nullish(),
};

/**
 * POST /api/products · `inventory.manage` (+ `inventory.view_cost` for `cost`) → 201 `InventoryProductDetail`.
 * - `sku` omitted → the next `suggestSku` value for the kind (reserved on save, PD3.2).
 * - `openingStock` (tracked products only) writes an IMPORT movement "Opening stock" at `cost` (sets the average).
 * - Audits `product.created`. `Idempotency-Key` honoured when `openingStock` > 0 (C26).
 * Errors: 400 VALIDATION_FAILED, 403 FORBIDDEN, 404 NOT_FOUND (category/supplier), 409 PRODUCT_SKU_TAKEN,
 * 409 PRODUCT_BARCODE_TAKEN (`{ productId, name, sku }` of the other product), 409 SUPPLIER_ARCHIVED.
 */
export const CreateInventoryProductInput = z
  .object({
    ...productWriteFields,
    kind: ProductKind.default('PART'),
    sku: Sku.optional(),
    taxClass: TaxClass.default('GOODS'),
    trackStock: z.boolean().default(true),
    compatibleModels: CompatibleModelsInput.default([]),
    /** Requires `inventory.view_cost`. Becomes the average cost (§2.3). */
    cost: PriceInput.nullish(),
    openingStock: StockQtyOrZero.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.openingStock && v.trackStock === false) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['openingStock'], message: 'Turn on stock tracking to enter opening stock' });
    }
  });
export type CreateInventoryProductInput = z.input<typeof CreateInventoryProductInput>;

/**
 * PATCH /api/products/:id · `inventory.manage` → 200 `InventoryProductDetail`. Partial; `version` required.
 * - The average cost is NOT editable here (use POST /api/products/:id/cost).
 * - `trackStock: true` on an untracked product may carry `currentStock` (PD4.2 "Enter current stock"): an
 *   ADJUSTMENT (reason CORRECTION, note `MOVEMENT_NOTES.trackingOn`) to that quantity. (COUNT rows need a stock take:
 *   `stock_movements_count_check`.) `trackStock: false` freezes on-hand (PD4.3).
 * - Price/tax class changes never touch existing ticket lines (B8). Audits `product.updated` (before/after of price,
 *   tax class, barcode, SKU, tracking, reorder point/qty, supplier; no free text).
 * Errors: as create, plus 409 STALE_RECORD, 409 PRODUCT_ARCHIVED.
 *
 * POST /api/products/:id/archive · `inventory.manage`, body `{ version }` → 200. 409 PRODUCT_ON_OPEN_PO while an open
 * PO has an unreceived line for it. POST /api/products/:id/restore → 200 (409 PRODUCT_SKU_TAKEN / BARCODE_TAKEN).
 */
export const UpdateInventoryProductInput = z
  .object({
    version: RecordVersion,
    name: productWriteFields.name.optional(),
    kind: ProductKind.optional(),
    sku: Sku.optional(),
    barcode: Barcode.nullable().optional(),
    categoryId: IdParam.nullable().optional(),
    price: PriceInput.optional(),
    taxClass: TaxClass.optional(),
    trackStock: z.boolean().optional(),
    currentStock: StockQtyOrZero.optional(),
    reorderPoint: ReorderPoint.nullable().optional(),
    reorderQty: ReorderQty.nullable().optional(),
    preferredSupplierId: IdParam.nullable().optional(),
    supplierSku: optionalText(40).optional(),
    compatibleModels: CompatibleModelsInput.optional(),
    notes: optionalText(500).optional(),
    warrantyDays: z.number().int().min(0, 'Use 0 or more').max(730, 'Use 730 days or fewer').nullable().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.currentStock !== undefined && v.trackStock !== true) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['currentStock'], message: 'Current stock can be entered only when turning tracking on' });
    }
  });
export type UpdateInventoryProductInput = z.input<typeof UpdateInventoryProductInput>;

export const ArchiveProductInput = z.object({ version: RecordVersion }).strict();
export type ArchiveProductInput = z.infer<typeof ArchiveProductInput>;

/**
 * POST /api/products/:id/cost · `inventory.manage` + `inventory.view_cost` → 200 `InventoryProductDetail`.
 * §2.3.4: corrects the average cost by hand (null = unknown). Required note. Audits `product.cost_changed`
 * (before/after `{ costMinor }`, no note). Writes NO movement. Errors: 403, 404, 409 STALE_RECORD.
 */
export const SetAverageCostInput = z.object({ version: RecordVersion, cost: PriceInput.nullable(), note: MovementNote }).strict();
export type SetAverageCostInput = z.infer<typeof SetAverageCostInput>;

/** GET /api/products/sku-suggestion?kind= · `inventory.manage` → 200 `{ sku }` (not reserved until saved). */
export const SkuSuggestionQuery = z.object({ kind: ProductKind.default('PART') });
export type SkuSuggestionQuery = z.infer<typeof SkuSuggestionQuery>;
export const SkuSuggestionResponse = z.object({ sku: z.string() });
export type SkuSuggestionResponse = z.infer<typeof SkuSuggestionResponse>;

/**
 * GET /api/products/lookup?code= · `inventory.view` → 200 `ProductLookupResponse`.
 * `code` is normalised (`normaliseBarcode`); tries `barcodeVariants` against barcodes, then the code against SKUs,
 * exact and case-insensitive (BC1.2, C25). Archived products are returned (the UI says "This product is archived").
 */
export const ProductLookupQuery = z.object({ code: z.string().min(1).max(100) });
export type ProductLookupQuery = z.infer<typeof ProductLookupQuery>;
export const ProductLookupResponse = z.object({
  product: InventoryProduct.nullable(),
  matchedBy: z.enum(['barcode', 'sku']).nullable(),
  /** "This product is archived" (+ Restore for `inventory.manage`). false when nothing matched. */
  isArchived: z.boolean(),
});
export type ProductLookupResponse = z.infer<typeof ProductLookupResponse>;

/** Global search `products[]` row (BC2.1). `exact` = barcode/SKU hit (shown first; Enter opens it). */
export const SearchProductResult = z.object({
  id: z.string(),
  name: z.string(),
  sku: z.string(),
  barcode: z.string().nullable(),
  status: StockStatus,
  onHand: z.number().int().nullable(),
  archived: z.boolean(),
  isExactMatch: z.boolean(),
});
export type SearchProductResult = z.infer<typeof SearchProductResult>;

// ---------- Product page tabs (spec G7) ----------

/**
 * GET /api/products/:id/tickets?cursor&limit · `inventory.view` (+ `tickets.view`) → 200 `ProductTicketUsageResponse`:
 * tickets that used the product, newest first, net quantity from its TICKET_USE/TICKET_RETURN movements (a fully
 * returned ticket shows net 0). The Purchase orders tab uses GET /api/purchase-orders?productId= (hidden for T).
 */
export const ProductTicketUsage = z.object({
  ticket: z.object({ id: z.string(), numberLabel: z.string(), statusName: z.string(), closed: z.boolean() }),
  netQuantity: z.number().int(),
  lastMovementAt: IsoDateTime,
});
export type ProductTicketUsage = z.infer<typeof ProductTicketUsage>;
export const ProductTicketUsageQuery = z.object({ cursor: CursorQuery, limit: z.coerce.number().int().min(1).max(100).default(25) });
export type ProductTicketUsageQuery = z.infer<typeof ProductTicketUsageQuery>;
export const ProductTicketUsageResponse = z.object({ items: z.array(ProductTicketUsage), nextCursor: z.string().nullable() });
export type ProductTicketUsageResponse = z.infer<typeof ProductTicketUsageResponse>;

// ---------- Movements (SL1, §2.4) ----------

/** Every kind. SALE/SALE_RETURN (Sprint 5) and TRANSFER_* (Phase 2) are reserved and never created in Sprint 4. */
export const STOCK_MOVEMENT_KINDS = [
  'RECEIVE_PO',
  'MANUAL_RECEIVE',
  'TICKET_USE',
  'TICKET_RETURN',
  'ADJUSTMENT',
  'COUNT',
  'IMPORT',
  'SALE',
  'SALE_RETURN',
  'TRANSFER_OUT',
  'TRANSFER_IN',
] as const;
export const StockMovementKind = z.enum(STOCK_MOVEMENT_KINDS);
export type StockMovementKind = z.infer<typeof StockMovementKind>;

/** Kinds Sprint 4 writes. */
export const SPRINT4_MOVEMENT_KINDS = ['RECEIVE_PO', 'MANUAL_RECEIVE', 'TICKET_USE', 'TICKET_RETURN', 'ADJUSTMENT', 'COUNT', 'IMPORT'] as const satisfies readonly StockMovementKind[];

/** Sign rule per kind (`applyStockMovements` refuses a quantity of the wrong sign). `any` = ±, never 0. */
export const MOVEMENT_KIND_SIGN: Record<StockMovementKind, 'in' | 'out' | 'any'> = {
  RECEIVE_PO: 'in',
  MANUAL_RECEIVE: 'in',
  TICKET_USE: 'out',
  TICKET_RETURN: 'in',
  ADJUSTMENT: 'any',
  COUNT: 'any',
  IMPORT: 'in',
  SALE: 'out',
  SALE_RETURN: 'in',
  TRANSFER_OUT: 'out',
  TRANSFER_IN: 'in',
};

/** Receipts that update the weighted average (§2.3.1). Everything else records the current average. */
export const COSTING_MOVEMENT_KINDS = ['RECEIVE_PO', 'MANUAL_RECEIVE', 'IMPORT'] as const satisfies readonly StockMovementKind[];

export const STOCK_MOVEMENT_KIND_LABELS: Record<StockMovementKind, string> = {
  RECEIVE_PO: 'Received (PO)',
  MANUAL_RECEIVE: 'Received',
  TICKET_USE: 'Used on ticket',
  TICKET_RETURN: 'Returned from ticket',
  ADJUSTMENT: 'Adjustment',
  COUNT: 'Count',
  IMPORT: 'Opening stock',
  SALE: 'Sold',
  SALE_RETURN: 'Sale returned',
  TRANSFER_OUT: 'Transferred out',
  TRANSFER_IN: 'Transferred in',
};

/** AD1.1 adjustment reasons. */
export const AdjustmentReason = z.enum(['DAMAGED', 'LOST_STOLEN', 'RETURNED_TO_SUPPLIER', 'USED_IN_SHOP', 'FOUND', 'CORRECTION', 'OTHER']);
export type AdjustmentReason = z.infer<typeof AdjustmentReason>;
export const ADJUSTMENT_REASON_LABELS: Record<AdjustmentReason, string> = {
  DAMAGED: 'Damaged',
  LOST_STOLEN: 'Lost/stolen',
  RETURNED_TO_SUPPLIER: 'Returned to supplier',
  USED_IN_SHOP: 'Used in shop',
  FOUND: 'Found',
  CORRECTION: 'Correction',
  OTHER: 'Other',
};
export const REMOVE_REASONS = ['DAMAGED', 'LOST_STOLEN', 'RETURNED_TO_SUPPLIER', 'USED_IN_SHOP', 'CORRECTION', 'OTHER'] as const satisfies readonly AdjustmentReason[];
export const ADD_REASONS = ['FOUND', 'CORRECTION', 'OTHER'] as const satisfies readonly AdjustmentReason[];
/** AD1.2: a note (3–200) is required for these. */
export const NOTE_REQUIRED_REASONS = ['OTHER', 'CORRECTION'] as const satisfies readonly AdjustmentReason[];
/** Screen-spec name for `NOTE_REQUIRED_REASONS`. */
export const ADJUSTMENT_REASONS_NEEDING_NOTE = NOTE_REQUIRED_REASONS;

export const PRODUCT_KIND_LABELS: Record<ProductKind, string> = { PART: 'Part', ACCESSORY: 'Accessory' };

/** Movement notes written by the system. */
export const MOVEMENT_NOTES = {
  openingStock: 'Opening stock',
  ticketReopened: 'Ticket reopened',
  trackingOn: 'Current stock when tracking was turned on',
} as const;

/** Sprint 5 (SA1.7): `invoice` (SALE / void SALE_RETURN) and `credit_note` (refund SALE_RETURN) link the sale documents. */
export const StockMovementRefType = z.enum(['ticket', 'purchase_order', 'stock_count', 'import', 'invoice', 'credit_note', 'none']);
export type StockMovementRefType = z.infer<typeof StockMovementRefType>;

/** Reference column (spec §22.3): `type` + display `label` ("T-1042", "PO-0007 · Receipt 2", "Count #3") + ids. */
export const StockMovementRef = z.object({
  type: StockMovementRefType,
  label: z.string().nullable(),
  ticket: z.object({ id: z.string(), numberLabel: z.string() }).nullable(),
  ticketItemId: z.string().nullable(),
  purchaseOrder: z.object({ id: z.string(), numberLabel: z.string() }).nullable(),
  /** 1..n per PO ("Receipt 2"). */
  receiptNumber: z.number().int().nullable(),
  /** "Count #3" / its name. */
  stockCount: z.object({ id: z.string(), label: z.string() }).nullable(),
  importBatchId: z.string().nullable(),
  /** Sprint 5: label "INV-00042" / "CN-00007"; optional so Sprint 4 producers stay valid. */
  invoice: z.object({ id: z.string(), numberDisplay: z.string() }).nullable().optional(),
  invoiceLineId: z.string().nullable().optional(),
  creditNote: z.object({ id: z.string(), numberDisplay: z.string() }).nullable().optional(),
});
export type StockMovementRef = z.infer<typeof StockMovementRef>;

export const StockMovement = z.object({
  id: z.string(),
  product: z.object({ id: z.string(), name: z.string(), sku: z.string() }),
  kind: StockMovementKind,
  /** Signed, ≠ 0. */
  quantity: z.number().int(),
  onHandAfter: z.number().int(),
  /** cost: the receipt cost (receipts) or the average at that moment (others); null = unknown. */
  unitCostMinor: z.number().int().nullable().optional(),
  /** cost: quantity × unit cost (signed). */
  valueMinor: z.number().int().nullable().optional(),
  /** cost */
  avgCostAfterMinor: z.number().int().nullable().optional(),
  reason: AdjustmentReason.nullable(),
  note: z.string().nullable(),
  ref: StockMovementRef,
  /** null = system. */
  createdBy: UserRef.nullable(),
  createdAt: IsoDateTime,
});
export type StockMovement = z.infer<typeof StockMovement>;

/**
 * GET /api/stock-movements?productId&kind&userId&from&to&cursor&limit · `inventory.view` → 200
 * `StockMovementListResponse`, newest first. `from`/`to` inclusive shop-local dates.
 * GET /api/stock-movements/export.csv (same filters) → CSV, cost columns only with `inventory.view_cost`.
 */
export const StockMovementListQuery = z.object({
  productId: IdParam.optional(),
  kind: StockMovementKind.optional(),
  userId: IdParam.optional(),
  from: LocalDate.optional(),
  to: LocalDate.optional(),
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type StockMovementListQuery = z.infer<typeof StockMovementListQuery>;
export const StockMovementListResponse = z.object({ items: z.array(StockMovement), nextCursor: z.string().nullable(), hasAny: z.boolean().optional() });
export type StockMovementListResponse = z.infer<typeof StockMovementListResponse>;

export const STOCK_MOVEMENT_CSV_COLUMNS = ['date', 'product', 'sku', 'kind', 'quantity', 'on_hand_after', 'reference', 'user', 'reason', 'note'] as const;
/** Appended only with `inventory.view_cost`. */
export const STOCK_MOVEMENT_CSV_COST_COLUMNS = ['unit_cost', 'value'] as const;

// ---------- Warnings on stock-changing writes ----------

/**
 * Non-blocking notes on a write response (toast; screen spec §22.7). STOCK_NEGATIVE: "iPhone 13 screen: stock is now
 * −1. Order more?"; TRACKING_TURNED_ON: "Stock tracking turned on for iPhone 13 screen"; ZERO_COST_RECEIPT: a receipt
 * at cost 0 lowered the average (PO3 edge case).
 */
export const StockWarning = z.object({
  code: z.enum(['STOCK_NEGATIVE', 'TRACKING_TURNED_ON', 'ZERO_COST_RECEIPT']),
  productId: z.string(),
  name: z.string(),
  onHandAfter: z.number().int(),
});
export type StockWarning = z.infer<typeof StockWarning>;

/**
 * 409 INSUFFICIENT_STOCK details (TP1.4, spec §22.7): the first short product and every short part of the add
 * (a service's included parts are refused together).
 */
export const InsufficientStockDetail = z.object({
  productId: z.string(),
  available: z.number().int(),
  shortParts: z.array(z.object({ productId: z.string(), name: z.string(), available: z.number().int(), requested: z.number().int() })),
});
export type InsufficientStockDetail = z.infer<typeof InsufficientStockDetail>;

/** 409 ADJUSTMENT_BELOW_ZERO details. */
export const AdjustmentBelowZeroDetail = z.object({ available: z.number().int() });
export type AdjustmentBelowZeroDetail = z.infer<typeof AdjustmentBelowZeroDetail>;

/** `QuoteSummary.margin` (TP4, G23), cost roles only. Values of `ticketMargin`. */
export const QuoteMargin = z.object({
  partsCostMinor: z.number().int(),
  marginMinor: z.number().int(),
  /** Basis points of the net total; null when the net total is 0. */
  marginBp: z.number().int().nullable(),
  unknownCostLines: z.number().int().min(0),
});
export type QuoteMargin = z.infer<typeof QuoteMargin>;

// ---------- Adjust and manual receive (AD1, AD2) ----------

/**
 * POST /api/products/:id/adjust · `inventory.adjust` · `Idempotency-Key` → 200 `StockWriteResponse`.
 * ADD/REMOVE write an ADJUSTMENT (REMOVE never below zero → 409 ADJUSTMENT_BELOW_ZERO `{ available }`); SET writes an
 * ADJUSTMENT (reason CORRECTION) of counted − current (variance 0 → no movement, `movement: null`, "Stock already
 * matches"). COUNT movements belong to stock takes only (`stock_movements_count_check` needs `stockCountId`). Audits
 * `stock.adjusted` (product, kind, quantity, reason code). Errors: 400, 403, 404 PRODUCT_NOT_FOUND, 409.
 */
export const AdjustStockInput = z
  .discriminatedUnion('mode', [
    z.object({ mode: z.literal('ADD'), quantity: StockQty, reason: z.enum(ADD_REASONS), note: MovementNote.nullish() }).strict(),
    z.object({ mode: z.literal('REMOVE'), quantity: StockQty, reason: z.enum(REMOVE_REASONS), note: MovementNote.nullish() }).strict(),
    z.object({ mode: z.literal('SET'), countedQuantity: StockQtyOrZero, note: MovementNote.nullish() }).strict(),
  ])
  .superRefine((v, ctx) => {
    if (v.mode !== 'SET' && (NOTE_REQUIRED_REASONS as readonly string[]).includes(v.reason) && !v.note) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'Add a note (at least 3 characters)' });
    }
  });
export type AdjustStockInput = z.input<typeof AdjustStockInput>;

/**
 * POST /api/products/:id/receive · `inventory.adjust` · `Idempotency-Key` → 200 `StockWriteResponse`.
 * MANUAL_RECEIVE; `unitCost` optional (excl. tax; requires `inventory.view_cost`, else 403) updates the average,
 * omitted keeps it. Turns tracking on. Audits `stock.received_manual`. `supplierId` is recorded in the audit only.
 */
export const ManualReceiveInput = z
  .object({ quantity: StockQty, unitCost: PriceInput.nullish(), supplierId: IdParam.nullish(), note: MovementNote.nullish() })
  .strict();
export type ManualReceiveInput = z.input<typeof ManualReceiveInput>;

export const StockWriteResponse = z.object({
  product: InventoryProductDetail,
  /** null when nothing changed (SET with zero variance). */
  movement: StockMovement.nullable(),
  warnings: z.array(StockWarning),
});
export type StockWriteResponse = z.infer<typeof StockWriteResponse>;

// ---------- Stock take (AD3, C24) ----------

export const StockCountScope = z.enum(['ALL', 'CATEGORY', 'LOW', 'SELECTED']);
export type StockCountScope = z.infer<typeof StockCountScope>;
export const STOCK_COUNT_SCOPE_LABELS: Record<StockCountScope, string> = {
  ALL: 'All tracked products',
  CATEGORY: 'A category',
  LOW: 'Low and negative only',
  SELECTED: 'Selected products',
};
export const StockCountStatus = z.enum(['OPEN', 'POSTED', 'CANCELLED']);
export type StockCountStatus = z.infer<typeof StockCountStatus>;

/**
 * POST /api/stock-counts · `inventory.adjust` → 201 `StockCountDetail`. One OPEN count per shop (409 STOCK_COUNT_OPEN
 * `{ countId }`). Max 5,000 lines (400 VALIDATION_FAILED). CATEGORY needs `categoryId`, SELECTED needs `productIds`.
 */
export const CreateStockCountInput = z
  .object({
    name: optionalText(60),
    scope: StockCountScope,
    categoryId: IdParam.nullish(),
    productIds: z.array(IdParam).max(MAX_STOCK_COUNT_LINES).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.scope === 'CATEGORY' && !v.categoryId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['categoryId'], message: 'Choose a category' });
    if (v.scope === 'SELECTED' && !v.productIds?.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['productIds'], message: 'Select at least one product' });
  });
export type CreateStockCountInput = z.input<typeof CreateStockCountInput>;

export const StockCountSummary = z.object({
  id: z.string(),
  /** "Count #3" when unnamed (number = position among the shop's counts). */
  label: z.string(),
  name: z.string().nullable(),
  scope: StockCountScope,
  categoryId: z.string().nullable(),
  status: StockCountStatus,
  lineCount: z.number().int(),
  countedCount: z.number().int(),
  createdBy: UserRef.nullable(),
  postedBy: UserRef.nullable(),
  postedAt: IsoDateTime.nullable(),
  cancelledAt: IsoDateTime.nullable(),
  version: RecordVersion,
  createdAt: IsoDateTime,
});
export type StockCountSummary = z.infer<typeof StockCountSummary>;

/** One count-sheet line. `expectedAtCount`/`variance`/`currentOnHand` are hidden by the UI until "Show expected". */
export const StockCountLine = z.object({
  productId: z.string(),
  name: z.string(),
  sku: z.string(),
  barcode: z.string().nullable(),
  category: z.string().nullable(),
  archived: z.boolean(),
  /** On-hand when the line was last saved; null until counted. */
  expectedAtCount: z.number().int().nullable(),
  countedQty: z.number().int().nullable(),
  countedAt: IsoDateTime.nullable(),
  countedBy: UserRef.nullable(),
  /** counted − expectedAtCount; null until counted. */
  variance: z.number().int().nullable(),
  /** cost: variance × average. */
  varianceValueMinor: z.number().int().nullable().optional(),
  /** Current on-hand (for "Stock changed by −1 since this was counted"). */
  currentOnHand: z.number().int(),
  changedSinceCount: z.number().int().nullable(),
});
export type StockCountLine = z.infer<typeof StockCountLine>;

export const StockCountDetail = StockCountSummary.extend({
  lines: z.array(StockCountLine),
  totals: z.object({
    counted: z.number().int(),
    uncounted: z.number().int(),
    varianceUnits: z.number().int(),
    /** cost */
    varianceValueMinor: z.number().int().optional(),
  }),
});
export type StockCountDetail = z.infer<typeof StockCountDetail>;

/** GET /api/stock-counts?status&cursor · `inventory.adjust` → 200 `StockCountListResponse` (newest first). */
export const StockCountListQuery = z.object({ status: StockCountStatus.optional(), cursor: CursorQuery, limit: z.coerce.number().int().min(1).max(100).default(25) });
export type StockCountListQuery = z.infer<typeof StockCountListQuery>;
export const StockCountListResponse = z.object({ items: z.array(StockCountSummary), nextCursor: z.string().nullable(), hasAny: z.boolean().optional() });
export type StockCountListResponse = z.infer<typeof StockCountListResponse>;

/**
 * PUT /api/stock-counts/:id/lines/:productId · `inventory.adjust` → 200 `StockCountLine`. Either the counted
 * quantity, or `add` (scan: +1; adds the product to the count when outside the scope). Stores `expectedAtCount` =
 * on-hand now. Last write per line wins. Errors: 409 STOCK_COUNT_NOT_OPEN (`{ postedBy }`), 404, 400 (5,000 lines).
 */
/** 409 STOCK_COUNT_NOT_OPEN / STOCK_COUNT_OPEN details (G15): "This count was posted by Sara". */
export const StockCountConflictDetail = z.object({
  countId: z.string(),
  status: StockCountStatus,
  postedByName: z.string().nullable(),
});
export type StockCountConflictDetail = z.infer<typeof StockCountConflictDetail>;

export const SaveStockCountLineInput = z.union([
  z.object({ countedQty: StockQtyOrZero }).strict(),
  z.object({ add: z.number().int().min(1).max(MAX_STOCK_QUANTITY) }).strict(),
]);
export type SaveStockCountLineInput = z.infer<typeof SaveStockCountLineInput>;

/**
 * POST /api/stock-counts/:id/post · `inventory.adjust` → 200 `StockCountDetail`. One COUNT movement per line with
 * counted − expectedAtCount ≠ 0 (C24); uncounted lines skipped unless `setUncountedToZero` (expected = on-hand at
 * post). Turns tracking on for untracked lines. Audits `stock_count.posted`. Errors: 409 STOCK_COUNT_NOT_OPEN,
 * 409 STALE_RECORD.
 * POST /api/stock-counts/:id/cancel · body `{ version }` → 200; audit `stock_count.cancelled`; nothing else written.
 */
export const PostStockCountInput = z.object({ version: RecordVersion, setUncountedToZero: z.boolean().default(false) }).strict();
export type PostStockCountInput = z.input<typeof PostStockCountInput>;
export const CancelStockCountInput = z.object({ version: RecordVersion }).strict();
export type CancelStockCountInput = z.infer<typeof CancelStockCountInput>;

export function stockCountLabel(c: { name: string | null; number: number }): string {
  return c.name ?? `Count #${c.number}`;
}

// ---------- Settings → Inventory ----------

/** GET /api/shop/inventory-settings · `settings.view` → 200. PATCH · `settings.manage` → 200; audit `shop.inventory_settings_updated`. */
export const InventorySettings = z.object({
  preventNegativeStock: z.boolean(),
  lowStockDigestEnabled: z.boolean(),
  skuPrefixPart: z.string(),
  skuPrefixAccessory: z.string(),
  version: RecordVersion,
  updatedAt: IsoDateTime,
});
export type InventorySettings = z.infer<typeof InventorySettings>;

export const UpdateInventorySettingsInput = z
  .object({
    version: RecordVersion,
    preventNegativeStock: z.boolean().optional(),
    lowStockDigestEnabled: z.boolean().optional(),
    skuPrefixPart: SkuPrefix.optional(),
    skuPrefixAccessory: SkuPrefix.optional(),
  })
  .strict();
export type UpdateInventorySettingsInput = z.infer<typeof UpdateInventorySettingsInput>;

/**
 * PATCH /api/me/memberships/:id · the member themself (own membership only, else 404) → 200 `MembershipPreferences`
 * (LS3.6, spec G6). `lowStockDigest` only matters for Owners and Managers; the `/profile` Email card shows it to them.
 */
export const UpdateMembershipPreferencesInput = z.object({ lowStockDigest: z.boolean() }).strict();
export type UpdateMembershipPreferencesInput = z.infer<typeof UpdateMembershipPreferencesInput>;
export const MembershipPreferences = z.object({ membershipId: z.string(), shopId: z.string(), lowStockDigest: z.boolean() });
export type MembershipPreferences = z.infer<typeof MembershipPreferences>;

// ---------- Summary tile (LS2, PD1.4) ----------

/**
 * GET /api/inventory/summary · `inventory.view` → 200 (PD1.4, LS2, spec G11). Counts over ACTIVE products.
 * `byStatus.low` includes negative (C22); `out` = onHand 0 only; `untracked` = `untrackedCount`.
 * `valueMinor` (Σ max(onHand,0) × avg over tracked active products) only with `inventory.view_cost`.
 * The dashboard tile hides when `trackedCount` is 0; the "23 parts don't track stock yet" banner uses `untrackedCount`.
 */
export const InventorySummary = z.object({
  currency: CurrencyCode,
  trackedCount: z.number().int(),
  untrackedCount: z.number().int(),
  byStatus: z.object({ in: z.number().int(), low: z.number().int(), out: z.number().int(), negative: z.number().int(), untracked: z.number().int() }),
  /** Tracked active products with unknown cost ("12 products have no cost"). A count, not a cost, so always present. */
  unknownCostCount: z.number().int(),
  /** cost */
  valueMinor: z.number().int().optional(),
});
export type InventorySummary = z.infer<typeof InventorySummary>;

// ---------- Low stock (LS1, LS4) ----------

/** A low-stock row (product list Low filter, LS4 dialog, digest). No cost. */
export const LowStockItem = z.object({
  productId: z.string(),
  name: z.string(),
  sku: z.string(),
  onHand: z.number().int(),
  reorderPoint: z.number().int().nullable(),
  reorderQty: z.number().int().nullable(),
  onOrder: z.number().int(),
  /** `suggestReorderQty().quantity`. */
  suggestedQty: z.number().int().min(1),
  /** needed ≤ 0: starts unticked ("Covered by open POs"). */
  covered: z.boolean(),
  coveredByPoId: z.string().nullable(),
  coveredByPoNumber: z.string().nullable(),
  preferredSupplier: SupplierRef.nullable(),
});
export type LowStockItem = z.infer<typeof LowStockItem>;

// ---------- Ticket part lines (§3) ----------

/** Sprint 4 ticket line stock state (C14: no RESERVED). */
export const TicketLineStockState = z.enum(['NOT_TRACKED', 'CONSUMED', 'RETURNED']);
export type TicketLineStockState = z.infer<typeof TicketLineStockState>;

/** `TicketItem.stock`: what the line took out of stock. `productOnHand` for the "Not in stock" badge (tracked parts). */
export const TicketItemStock = z.object({
  state: TicketLineStockState,
  /** Always the quantity currently out of stock for this line (TP2.4). */
  stockedQuantity: z.number().int().min(0),
  productOnHand: z.number().int().nullable().optional(),
});
export type TicketItemStock = z.infer<typeof TicketItemStock>;

/** "Not in stock" badge: a consumed line whose product is negative. */
export function lineNotInStock(stock: TicketItemStock): boolean {
  return stock.state === 'CONSUMED' && stock.productOnHand !== undefined && stock.productOnHand !== null && stock.productOnHand < 0;
}

/** "−1 from stock" / "1 returned to stock" / "not returned" (TP1.5, TP2.2). */
export function stockTimelineText(delta: number, notReturned = false): string {
  if (notReturned) return 'not returned to stock';
  if (delta < 0) return `−${-delta} from stock`;
  return `${delta} returned to stock`;
}

// ---------- Paths ----------

export const INVENTORY_PATHS = {
  products: '/api/products',
  product: '/api/products/:id',
  productArchive: '/api/products/:id/archive',
  productRestore: '/api/products/:id/restore',
  productCost: '/api/products/:id/cost',
  productAdjust: '/api/products/:id/adjust',
  productReceive: '/api/products/:id/receive',
  skuSuggestion: '/api/products/sku-suggestion',
  lookup: '/api/products/lookup',
  labelsPrintData: '/api/products/labels/print-data',
  importTemplate: '/api/products/import-template.csv',
  export: '/api/products/export.csv',
  importPreview: '/api/products/import/preview',
  importCommit: '/api/products/import/:previewId/commit',
  importErrors: '/api/products/import/:previewId/errors.csv',
  categories: '/api/product-categories',
  category: '/api/product-categories/:id',
  movements: '/api/stock-movements',
  movementsExport: '/api/stock-movements/export.csv',
  stockCounts: '/api/stock-counts',
  stockCount: '/api/stock-counts/:id',
  stockCountLine: '/api/stock-counts/:id/lines/:productId',
  stockCountPost: '/api/stock-counts/:id/post',
  stockCountCancel: '/api/stock-counts/:id/cancel',
  settings: '/api/shop/inventory-settings',
  summary: '/api/inventory/summary',
  lowStock: '/api/inventory/low-stock',
  membershipPreferences: '/api/me/memberships/:id',
  productTickets: '/api/products/:id/tickets',
  taxModeNotice: '/api/shop/tax-mode-notice',
  taxModeNoticeDismiss: '/api/shop/tax-mode-notice/dismiss',
} as const;
