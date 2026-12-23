import { z } from 'zod';
import { LabelSize } from './print';
import { ProductImportExistingMode } from './product-csv';

/**
 * Sprint 4 integrations endpoints that are not in `inventory.ts` / `purchasing.ts`: labels for a PO receipt and the
 * multipart fields of the product CSV preview. (Product labels, CSV import/export: see `inventory-print.ts`,
 * `product-csv.ts`; paths in `INVENTORY_PATHS`.)
 */

/**
 * POST /api/purchase-orders/:id/receipts/:receiptId/labels/print-data · `inventory.view` or `purchasing.receive` →
 * 200 `ProductLabelsData` (LB1.1 "on a PO receipt"): one label row per received product, copies = the quantity
 * received (capped at 100 per product). 400 VALIDATION_FAILED when that is more than 500 labels in all (print from the
 * product list instead). `purchasing.receive`-only callers never see a DRAFT PO's receipts (there are none). Unknown
 * PO/receipt (or another shop's) → 404.
 */
export const ReceiptLabelsInput = z
  .object({
    labelSize: LabelSize.optional(),
    /** Omitted → per product: on for accessories, off for parts (as `ProductLabelsInput`). */
    showPrice: z.boolean().optional(),
  })
  .strict();
export type ReceiptLabelsInput = z.infer<typeof ReceiptLabelsInput>;

/**
 * Multipart text fields of POST /api/products/import/preview (next to `file`). `mapping` is a JSON string of
 * `ProductCsvMapping` (the API parses it: bad JSON, an unknown column index or a mapping without name/price →
 * 400 IMPORT_MAPPING_INVALID); omitted or empty → the auto-mapping (`autoMapProductCsv`). `existing` defaults to
 * `update`.
 */
export const ProductImportPreviewFields = z.object({
  mapping: z.string().max(50_000).optional(),
  existing: ProductImportExistingMode.default('update'),
});
export type ProductImportPreviewFields = z.infer<typeof ProductImportPreviewFields>;

export const INVENTORY_IO_PATHS = {
  receiptLabelsPrintData: '/api/purchase-orders/:id/receipts/:receiptId/labels/print-data',
} as const;
