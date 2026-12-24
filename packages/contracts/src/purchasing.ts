import { z } from 'zod';
import { CursorQuery, EmailAddress, IdParam, IsoDateTime, LocalDate, RecordVersion, UserRef } from './common';
import { LowStockItem, MAX_STOCK_QUANTITY, StockWarning, SupplierRef } from './inventory';
import { CurrencyCode } from './markets';
import { PriceInput } from './pricing';
import { optionalText } from './validators';

/**
 * Sprint 4 suppliers, purchase orders and receiving (story §7, §8, §9 LS4; C8, C16, C28–C30, R1).
 * - POs are excluding tax with no tax, shipping or discounts (C16); money is shop currency minor units.
 * - `purchasing.manage` (O/M): everything. `purchasing.receive` (O/M/FD, R1): list/detail of non-DRAFT POs WITHOUT
 *   cost fields (unless also `inventory.view_cost`) and receiving; the receipt `unitCost` is honoured only with
 *   `purchasing.manage` + `inventory.view_cost` (otherwise the line cost is used).
 * - Cost fields (marked "cost") are OMITTED without `inventory.view_cost` (C18).
 */

export const MAX_PO_LINES = 200;
export const PO_NUMBER_PREFIX = 'PO-';

/** C28: `PO-` + 4-digit zero-padded number (wider numbers are not truncated). */
export function formatPoNumber(n: number): string {
  return `${PO_NUMBER_PREFIX}${String(n).padStart(4, '0')}`;
}

// ---------- Suppliers (SU1) ----------

export const SupplierName = z.string().trim().min(1, 'Enter a name').max(80, 'Use 80 characters or fewer');

/** Contact details are business data (outside customer GDPR export/erase). Never in audit payloads. */
export const Supplier = z.object({
  id: z.string(),
  name: z.string(),
  contactName: z.string().nullable(),
  email: z.string().nullable(),
  /** E.164 */
  phone: z.string().nullable(),
  website: z.string().nullable(),
  address: z.string().nullable(),
  accountNumber: z.string().nullable(),
  leadTimeDays: z.number().int().nullable(),
  notes: z.string().nullable(),
  openPoCount: z.number().int().min(0),
  preferredProductCount: z.number().int().min(0),
  archivedAt: IsoDateTime.nullable(),
  version: RecordVersion,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Supplier = z.infer<typeof Supplier>;

const supplierFields = {
  name: SupplierName,
  contactName: optionalText(80),
  email: EmailAddress.nullish(),
  /** Normalised with the shop's country as default region; international numbers allowed. */
  phone: optionalText(30),
  website: optionalText(200),
  address: optionalText(300),
  accountNumber: optionalText(40),
  leadTimeDays: z.number().int().min(0).max(180).nullish(),
  notes: optionalText(500),
};

/**
 * POST /api/suppliers · `purchasing.manage` → 201 `Supplier`; audit `supplier.created`.
 * PATCH /api/suppliers/:id (version) → 200; `supplier.updated`. POST /:id/archive · /:id/restore (body `{ version }`)
 * → 200; `supplier.archived` / `supplier.restored`. Errors: 409 SUPPLIER_DUPLICATE (active names, case-insensitive),
 * 409 STALE_RECORD, 400 VALIDATION_FAILED (phone).
 */
export const CreateSupplierInput = z.object(supplierFields).strict();
export type CreateSupplierInput = z.input<typeof CreateSupplierInput>;
export const UpdateSupplierInput = z
  .object({
    version: RecordVersion,
    name: SupplierName.optional(),
    contactName: supplierFields.contactName.optional(),
    email: EmailAddress.nullable().optional(),
    phone: supplierFields.phone.optional(),
    website: supplierFields.website.optional(),
    address: supplierFields.address.optional(),
    accountNumber: supplierFields.accountNumber.optional(),
    leadTimeDays: z.number().int().min(0).max(180).nullable().optional(),
    notes: supplierFields.notes.optional(),
  })
  .strict();
export type UpdateSupplierInput = z.input<typeof UpdateSupplierInput>;
export const SupplierVersionInput = z.object({ version: RecordVersion }).strict();
export type SupplierVersionInput = z.infer<typeof SupplierVersionInput>;

/**
 * GET /api/suppliers?q&archived&cursor&limit · `purchasing.manage` → 200 `SupplierListResponse`.
 * GET /api/suppliers?names=1 · `inventory.view` → 200 `SupplierNamesResponse` (active suppliers, id + name only).
 */
export const SupplierListQuery = z.object({
  q: z.string().trim().min(1).max(100).optional(),
  archived: z.enum(['active', 'archived', 'all']).default('active'),
  names: z
    .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
    .optional()
    .transform((v) => v === true || v === 'true' || v === '1'),
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type SupplierListQuery = z.infer<typeof SupplierListQuery>;
export const SupplierListResponse = z.object({ items: z.array(Supplier), nextCursor: z.string().nullable(), hasAny: z.boolean().optional() });
export type SupplierListResponse = z.infer<typeof SupplierListResponse>;
export const SupplierNamesResponse = z.object({ items: z.array(SupplierRef) });
export type SupplierNamesResponse = z.infer<typeof SupplierNamesResponse>;

// ---------- Purchase orders (PO1–PO5) ----------

export const PurchaseOrderStatus = z.enum(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED']);
export type PurchaseOrderStatus = z.infer<typeof PurchaseOrderStatus>;
export const PURCHASE_ORDER_STATUS_LABELS: Record<PurchaseOrderStatus, string> = {
  DRAFT: 'Draft',
  ORDERED: 'Ordered',
  PARTIALLY_RECEIVED: 'Partly received',
  RECEIVED: 'Received',
  CANCELLED: 'Cancelled',
};
export const OPEN_PO_STATUSES = ['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED'] as const satisfies readonly PurchaseOrderStatus[];

export const PurchaseOrderAction = z.enum(['order', 'cancel', 'receive', 'close', 'edit']);
export type PurchaseOrderAction = z.infer<typeof PurchaseOrderAction>;

/**
 * PO2 state machine. `receive` goes to PARTIALLY_RECEIVED or RECEIVED depending on the lines (`statusAfterReceipt`);
 * a DRAFT is marked ordered first. `cancel` also needs nothing received; `order` needs ≥ 1 line (PO_EMPTY).
 */
export function canPurchaseOrder(status: PurchaseOrderStatus, action: PurchaseOrderAction, opts: { anyReceived?: boolean; lineCount?: number } = {}): boolean {
  switch (action) {
    case 'order':
      return status === 'DRAFT' && (opts.lineCount ?? 1) > 0;
    case 'cancel':
      return (status === 'DRAFT' || status === 'ORDERED') && !opts.anyReceived;
    case 'receive':
      return (OPEN_PO_STATUSES as readonly string[]).includes(status);
    case 'close':
      return status === 'PARTIALLY_RECEIVED';
    case 'edit':
      return (OPEN_PO_STATUSES as readonly string[]).includes(status);
  }
}

/** Status after a receipt: RECEIVED when every line has received ≥ ordered, else PARTIALLY_RECEIVED. */
export function statusAfterReceipt(lines: readonly { qtyOrdered: number; qtyReceived: number }[]): 'PARTIALLY_RECEIVED' | 'RECEIVED' {
  return lines.every((l) => l.qtyReceived >= l.qtyOrdered) ? 'RECEIVED' : 'PARTIALLY_RECEIVED';
}

/** Overdue (PO5.1): expected date passed (shop-local) and not fully received. */
export function isPurchaseOrderOverdue(po: { status: PurchaseOrderStatus; expectedAt: string | null }, todayLocal: string): boolean {
  return po.expectedAt !== null && po.expectedAt < todayLocal && (OPEN_PO_STATUSES as readonly string[]).includes(po.status);
}

export const PurchaseOrderLine = z.object({
  id: z.string(),
  position: z.number().int().min(0),
  product: z.object({ id: z.string(), name: z.string(), sku: z.string(), barcode: z.string().nullable(), archived: z.boolean() }),
  /** Snapshot of the product name when added. */
  description: z.string(),
  supplierSku: z.string().nullable(),
  qtyOrdered: z.number().int().min(1),
  qtyReceived: z.number().int().min(0),
  /** cost */
  unitCostMinor: z.number().int().min(0).optional(),
  /** cost */
  lineTotalMinor: z.number().int().min(0).optional(),
});
export type PurchaseOrderLine = z.infer<typeof PurchaseOrderLine>;

export const PurchaseOrderReceipt = z.object({
  id: z.string(),
  number: z.number().int().min(1),
  note: z.string().nullable(),
  receivedBy: UserRef.nullable(),
  createdAt: IsoDateTime,
  lines: z.array(
    z.object({
      purchaseOrderLineId: z.string(),
      productId: z.string(),
      productName: z.string(),
      sku: z.string(),
      quantity: z.number().int().min(1),
      /** cost */
      unitCostMinor: z.number().int().min(0).nullable().optional(),
    }),
  ),
});
export type PurchaseOrderReceipt = z.infer<typeof PurchaseOrderReceipt>;

export const PurchaseOrderSummary = z.object({
  id: z.string(),
  number: z.number().int(),
  numberLabel: z.string(),
  /** Embedded because receive-only users have no supplier read access (G9). */
  supplier: SupplierRef,
  supplierName: z.string(),
  status: PurchaseOrderStatus,
  orderedAt: IsoDateTime.nullable(),
  expectedAt: LocalDate.nullable(),
  isOverdue: z.boolean(),
  lineCount: z.number().int(),
  unitsOrdered: z.number().int(),
  unitsReceived: z.number().int(),
  currency: CurrencyCode,
  /** cost */
  totalCostMinor: z.number().int().min(0).optional(),
  closedShort: z.boolean(),
  version: RecordVersion,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PurchaseOrderSummary = z.infer<typeof PurchaseOrderSummary>;

export const PurchaseOrderDetail = PurchaseOrderSummary.extend({
  receivedAt: IsoDateTime.nullable(),
  cancelledAt: IsoDateTime.nullable(),
  supplierNote: z.string().nullable(),
  /** Absent for receive-only users (G8: it may discuss prices). */
  internalNote: z.string().nullable().optional(),
  createdBy: UserRef.nullable(),
  lines: z.array(PurchaseOrderLine),
  receipts: z.array(PurchaseOrderReceipt),
  /** Actions this viewer may take now (from `canPurchaseOrder` and permissions). */
  allowed: z.object({ edit: z.boolean(), order: z.boolean(), receive: z.boolean(), close: z.boolean(), cancel: z.boolean(), print: z.boolean() }),
});
export type PurchaseOrderDetail = z.infer<typeof PurchaseOrderDetail>;

/**
 * GET /api/purchase-orders?status&supplierId&q&from&to&cursor&limit · `purchasing.manage` or `purchasing.receive` →
 * 200 `PurchaseOrderListResponse`. `status` default `open` (DRAFT/ORDERED/PARTIALLY_RECEIVED); receive-only users never
 * see DRAFT. `q` = PO number or product name/SKU. GET /api/purchase-orders/:id → `PurchaseOrderDetail` (404 for a
 * DRAFT to receive-only users).
 */
export const PurchaseOrderListQuery = z.object({
  status: z.union([PurchaseOrderStatus, z.literal('open'), z.literal('all')]).default('open'),
  supplierId: IdParam.optional(),
  /** Product page "Purchase orders" tab (G7): POs with a line for this product. */
  productId: IdParam.optional(),
  q: z.string().trim().min(1).max(100).optional(),
  from: LocalDate.optional(),
  to: LocalDate.optional(),
  cursor: CursorQuery,
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type PurchaseOrderListQuery = z.infer<typeof PurchaseOrderListQuery>;
export const PurchaseOrderListResponse = z.object({ items: z.array(PurchaseOrderSummary), nextCursor: z.string().nullable(), hasAny: z.boolean().optional() });
export type PurchaseOrderListResponse = z.infer<typeof PurchaseOrderListResponse>;

const PoQty = z.number().int().min(1, 'Use 1 or more').max(MAX_STOCK_QUANTITY, 'Use 99,999 or less');

export const PurchaseOrderLineInput = z
  .object({
    /** Existing line (edit); omitted = new line. */
    id: IdParam.optional(),
    productId: IdParam,
    qtyOrdered: PoQty,
    /** Excl. tax; omitted on a new line → the product's last PO unit cost from this supplier, else the average, else 0. */
    unitCost: PriceInput.optional(),
    supplierSku: optionalText(40),
  })
  .strict();
export type PurchaseOrderLineInput = z.input<typeof PurchaseOrderLineInput>;

const poHeader = {
  expectedAt: LocalDate.nullish(),
  supplierNote: optionalText(1000),
  internalNote: optionalText(1000),
};

const noDuplicateProducts = (lines: readonly { productId: string }[] | undefined, ctx: z.RefinementCtx) => {
  if (!lines) return;
  const seen = new Set<string>();
  lines.forEach((l, i) => {
    if (seen.has(l.productId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'productId'], message: 'This product is already on the order' });
    seen.add(l.productId);
  });
};

/**
 * POST /api/purchase-orders · `purchasing.manage` → 201 `PurchaseOrderDetail` (DRAFT, next gapless number, taken
 * last in the transaction). Supplier must be active (409 SUPPLIER_ARCHIVED). Lines 0–200, one per product
 * (409 PO_LINE_DUPLICATE / PO_LINE_LIMIT); archived products → 409 PRODUCT_ARCHIVED. Audit `purchase_order.created`.
 */
export const CreatePurchaseOrderInput = z
  .object({ supplierId: IdParam, ...poHeader, lines: z.array(PurchaseOrderLineInput).max(MAX_PO_LINES).default([]) })
  .strict()
  .superRefine((v, ctx) => noDuplicateProducts(v.lines, ctx));
export type CreatePurchaseOrderInput = z.input<typeof CreatePurchaseOrderInput>;

/**
 * PATCH /api/purchase-orders/:id · `purchasing.manage` → 200 `PurchaseOrderDetail`. `version` required. `lines`, when
 * given, is the complete new line list. DRAFT: everything; ORDERED/PARTIALLY_RECEIVED: add lines, change quantities
 * (≥ received, else 400), remove unreceived lines, change costs of unreceived quantity, dates/notes; supplier fixed
 * once ordered. RECEIVED/CANCELLED → 409 PO_STATE_INVALID.
 */
export const UpdatePurchaseOrderInput = z
  .object({
    version: RecordVersion,
    supplierId: IdParam.optional(),
    expectedAt: LocalDate.nullable().optional(),
    supplierNote: poHeader.supplierNote.optional(),
    internalNote: poHeader.internalNote.optional(),
    lines: z.array(PurchaseOrderLineInput).max(MAX_PO_LINES).optional(),
  })
  .strict()
  .superRefine((v, ctx) => noDuplicateProducts(v.lines, ctx));
export type UpdatePurchaseOrderInput = z.input<typeof UpdatePurchaseOrderInput>;

/**
 * POST /api/purchase-orders/:id/order (`{ version }`) · /cancel (`{ version, reason? }`) · /close (`{ version }`)
 * · `purchasing.manage` → 200 `PurchaseOrderDetail`. Audits `purchase_order.ordered` / `.cancelled` / `.closed`.
 * Errors: 409 PO_STATE_INVALID, 409 PO_EMPTY (order without lines), 409 STALE_RECORD.
 */
export const PurchaseOrderVersionInput = z.object({ version: RecordVersion }).strict();
export type PurchaseOrderVersionInput = z.infer<typeof PurchaseOrderVersionInput>;
export const CancelPurchaseOrderInput = z.object({ version: RecordVersion, reason: optionalText(200) }).strict();
export type CancelPurchaseOrderInput = z.input<typeof CancelPurchaseOrderInput>;

/**
 * POST /api/purchase-orders/:id/receipts · `purchasing.manage` or `purchasing.receive` · `Idempotency-Key` →
 * 201 `ReceivePurchaseOrderResponse` (a repeated key returns the same receipt, 200).
 * One transaction: receipt (next number per PO), one RECEIVE_PO movement per line with quantity > 0 at the receipt
 * cost (average updated), tracking auto-on, `qtyReceived`, status (`statusAfterReceipt`; a DRAFT is ordered first),
 * audit `purchase_order.received`. Over-receiving needs `confirmOver: true` (else 409 CONFLICT `{ overLines }`).
 * `unitCost` honoured only with `purchasing.manage` + `inventory.view_cost`. Receive-only users (R4/G4) may
 * over-receive after the same confirmation but cannot add lines (lines not on the PO → 400). Errors: 409 PO_STATE_INVALID,
 * 409 STALE_RECORD (version), 400 (no quantity > 0, unknown line).
 */
export const ReceivePurchaseOrderInput = z
  .object({
    version: RecordVersion,
    lines: z
      .array(z.object({ lineId: IdParam, quantity: z.number().int().min(0).max(MAX_STOCK_QUANTITY), unitCost: PriceInput.optional() }).strict())
      .min(1)
      .max(MAX_PO_LINES),
    note: optionalText(200),
    confirmOver: z.boolean().default(false),
  })
  .strict()
  .refine((v) => v.lines.some((l) => l.quantity > 0), { message: 'Enter a quantity to receive', path: ['lines'] })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.lines.forEach((l, i) => {
      if (seen.has(l.lineId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['lines', i, 'lineId'], message: 'Line listed twice' });
      seen.add(l.lineId);
    });
  });
export type ReceivePurchaseOrderInput = z.input<typeof ReceivePurchaseOrderInput>;

export const ReceivePurchaseOrderResponse = z.object({
  purchaseOrder: PurchaseOrderDetail,
  receipt: PurchaseOrderReceipt,
  /** "Print labels for 14 received items": product ids and received quantities. */
  labelItems: z.array(z.object({ productId: z.string(), quantity: z.number().int().min(1) })),
  warnings: z.array(StockWarning),
});
export type ReceivePurchaseOrderResponse = z.infer<typeof ReceivePurchaseOrderResponse>;

// ---------- Create POs from low stock (LS4) ----------

/** GET /api/inventory/low-stock · `inventory.view` → the low list grouped by preferred supplier (null = "No supplier"). */
export const LowStockGroup = z.object({
  supplier: SupplierRef.nullable(),
  /** The newest DRAFT PO of this supplier ("Add to PO-0012 (draft)"); null when none. Only with `purchasing.manage`. */
  existingDraft: z.object({ purchaseOrderId: z.string(), numberLabel: z.string() }).nullable(),
  items: z.array(LowStockItem),
});
export type LowStockGroup = z.infer<typeof LowStockGroup>;
export const LowStockResponse = z.object({ groups: z.array(LowStockGroup), lowCount: z.number().int(), negativeCount: z.number().int() });
export type LowStockResponse = z.infer<typeof LowStockResponse>;

/**
 * POST /api/purchase-orders/from-low-stock · `purchasing.manage` → 201 `FromLowStockResponse`. One transaction; new
 * POs get gapless numbers in supplier-name order. `addToPoId` (a DRAFT of that supplier) adds lines / increases
 * existing lines. `makePreferred` sets the group's supplier as preferred for its products (needs `inventory.manage`).
 * Unit costs default as in PO1.2.
 */
export const FromLowStockInput = z
  .object({
    groups: z
      .array(
        z
          .object({
            supplierId: IdParam,
            addToPoId: IdParam.nullish(),
            makePreferred: z.boolean().default(false),
            lines: z.array(z.object({ productId: IdParam, quantity: PoQty }).strict()).min(1).max(MAX_PO_LINES),
          })
          .strict()
          .superRefine((g, ctx) => noDuplicateProducts(g.lines, ctx)),
      )
      .min(1)
      .max(50),
  })
  .strict();
export type FromLowStockInput = z.input<typeof FromLowStockInput>;
export const FromLowStockResponse = z.object({
  purchaseOrders: z.array(z.object({ id: z.string(), numberLabel: z.string(), created: z.boolean(), lineCount: z.number().int() })),
});
export type FromLowStockResponse = z.infer<typeof FromLowStockResponse>;

// ---------- PO form prefill (Sprint 6 IR2.3, G21) ----------

/** Lines in a prefill link, capped (G21). */
export const PO_PREFILL_MAX_LINES = 100;

/**
 * `lines=productId:qty,productId:qty` (the web route `/inventory/purchase-orders/new?supplierId=&lines=…` passes it
 * through). Duplicate products are summed; quantities are clamped to 1–99,999.
 */
export const PoPrefillLines = z
  .string()
  .trim()
  .max(8_000)
  .transform((v, ctx) => {
    const out = new Map<string, number>();
    for (const part of v.split(',').filter(Boolean)) {
      const m = /^([A-Za-z0-9_-]{1,64}):(\d{1,6})$/.exec(part.trim());
      if (!m) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use productId:quantity pairs' });
        return z.NEVER;
      }
      out.set(m[1]!, Math.min(MAX_STOCK_QUANTITY, Math.max(1, (out.get(m[1]!) ?? 0) + Number(m[2]))));
    }
    if (out.size > PO_PREFILL_MAX_LINES) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Use ${PO_PREFILL_MAX_LINES} lines or fewer` });
      return z.NEVER;
    }
    return [...out.entries()].map(([productId, quantity]) => ({ productId, quantity }));
  });

/**
 * GET /api/purchase-orders/prefill?supplierId&lines · `purchasing.manage` → 200 `PurchaseOrderPrefill`: what the new-PO
 * form shows for "Low stock → Create purchase order" (IR2.3). Nothing is created. Unknown, other-shop and archived
 * products and an unknown/archived supplier are dropped silently (`skipped` counts lines), never confirming they
 * exist. `unitCost` (the PO1.2 default: last cost from this supplier, else the product cost) only with
 * `inventory.view_cost`; the form leaves it blank otherwise and the API fills the default on save.
 */
export const PurchaseOrderPrefillQuery = z.object({ supplierId: IdParam.optional(), lines: PoPrefillLines.default('') });
export type PurchaseOrderPrefillQuery = z.infer<typeof PurchaseOrderPrefillQuery>;
export const PurchaseOrderPrefill = z.object({
  supplier: SupplierRef.nullable(),
  lines: z.array(
    z.object({
      productId: z.string(),
      name: z.string(),
      sku: z.string(),
      supplierSku: z.string().nullable(),
      quantity: z.number().int().min(1),
      unitCost: z.object({ amountMinor: z.number().int(), currency: CurrencyCode }).optional(),
    }),
  ),
  skipped: z.number().int().min(0),
});
export type PurchaseOrderPrefill = z.infer<typeof PurchaseOrderPrefill>;
export const PURCHASE_ORDER_PREFILL_PATH = '/api/purchase-orders/prefill';

// ---------- PO print data (PO4) ----------

/**
 * GET /api/purchase-orders/:id/print-data · `purchasing.manage` → 200 `PurchaseOrderPrintData` (`Cache-Control:
 * no-store`). Rendered by `@repairos/print` `renderPurchaseOrder()` at `/print/purchase-orders/[id]`.
 */
export const PurchaseOrderPrintData = z.object({
  document: z.literal('purchase_order'),
  generatedAt: IsoDateTime,
  paperSize: z.enum(['A4', 'LETTER']),
  shop: z.object({
    name: z.string(),
    country: z.enum(['US', 'GB', 'PK']),
    currency: CurrencyCode,
    locale: z.string(),
    timezone: z.string(),
    /** Signed URL (5 min) or null. */
    logoUrl: z.string().url().nullable(),
    addressLines: z.array(z.string()),
    phone: z.string().nullable(),
    vatNumber: z.string().nullable(),
    ntn: z.string().nullable(),
    strn: z.string().nullable(),
  }),
  /** "Purchase order PO-0007". */
  title: z.string(),
  numberLabel: z.string(),
  status: PurchaseOrderStatus,
  /** DRAFT → watermark "DRAFT" and "Draft" instead of the order date. */
  isDraft: z.boolean(),
  orderedAt: IsoDateTime.nullable(),
  expectedAt: LocalDate.nullable(),
  supplier: z.object({
    name: z.string(),
    contactName: z.string().nullable(),
    email: z.string().nullable(),
    phone: z.string().nullable(),
    address: z.string().nullable(),
    accountNumber: z.string().nullable(),
  }),
  lines: z.array(
    z.object({
      supplierSku: z.string().nullable(),
      sku: z.string(),
      description: z.string(),
      quantity: z.number().int(),
      unitCostMinor: z.number().int(),
      lineTotalMinor: z.number().int(),
    }),
  ),
  totalMinor: z.number().int(),
  /** Always "Prices exclude tax" (C16). */
  taxNote: z.string(),
  supplierNote: z.string().nullable(),
});
export type PurchaseOrderPrintData = z.infer<typeof PurchaseOrderPrintData>;
export const PO_PRINT_TAX_NOTE = 'Prices exclude tax';

export const PURCHASING_PATHS = {
  suppliers: '/api/suppliers',
  supplier: '/api/suppliers/:id',
  supplierArchive: '/api/suppliers/:id/archive',
  supplierRestore: '/api/suppliers/:id/restore',
  purchaseOrders: '/api/purchase-orders',
  purchaseOrder: '/api/purchase-orders/:id',
  order: '/api/purchase-orders/:id/order',
  cancel: '/api/purchase-orders/:id/cancel',
  close: '/api/purchase-orders/:id/close',
  receipts: '/api/purchase-orders/:id/receipts',
  printData: '/api/purchase-orders/:id/print-data',
  fromLowStock: '/api/purchase-orders/from-low-stock',
} as const;
