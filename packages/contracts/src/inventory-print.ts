import { z } from 'zod';
import { IdParam, IsoDateTime } from './common';
import { MAX_LABEL_COPIES, MAX_LABELS_PER_JOB } from './inventory';
import { CountryCode, CurrencyCode } from './markets';
import { LabelSize } from './print';

/**
 * Product labels (story §6 LB1, C10, C27). Rendered by `@repairos/print` `renderProductLabels(items, { size })` at
 * `/print/products/labels` (ids and quantities in session storage or the query, never prices in the URL). Not logged.
 */

/**
 * POST /api/products/labels/print-data · `inventory.view` → 200 `ProductLabelsData`. `items` in print order, quantity
 * 1–100 each, ≤ 500 labels in all (400 VALIDATION_FAILED). `showPrice` omitted → per product: on for accessories,
 * off for parts. `labelSize` omitted → Settings → Receipts & printing. Archived products print. 404 for unknown ids.
 */
export const ProductLabelsInput = z
  .object({
    items: z.array(z.object({ productId: IdParam, quantity: z.number().int().min(1).max(MAX_LABEL_COPIES) }).strict()).min(1).max(MAX_LABELS_PER_JOB),
    labelSize: LabelSize.optional(),
    showPrice: z.boolean().optional(),
  })
  .strict()
  .refine((v) => v.items.reduce((n, i) => n + i.quantity, 0) <= MAX_LABELS_PER_JOB, { message: `Print up to ${MAX_LABELS_PER_JOB} labels at a time`, path: ['items'] });
export type ProductLabelsInput = z.input<typeof ProductLabelsInput>;

export const ProductLabel = z.object({
  productId: z.string(),
  /** Max 2 lines with ellipsis (template). */
  name: z.string(),
  sku: z.string(),
  /** Code 128 value: the barcode, else the SKU (BC1.2). */
  barcodeValue: z.string(),
  barcodeSource: z.enum(['barcode', 'sku']),
  /** `barcodeFitsLabel`; false → the label prints "Barcode too long for this label size". */
  barcodeFits: z.boolean(),
  /** null = Show price off. */
  price: z.object({ amountMinor: z.number().int().min(0), currency: CurrencyCode, suffix: z.string().nullable() }).nullable(),
  copies: z.number().int().min(1).max(MAX_LABEL_COPIES),
});
export type ProductLabel = z.infer<typeof ProductLabel>;

export const ProductLabelsData = z.object({
  document: z.literal('product_labels'),
  generatedAt: IsoDateTime,
  labelSize: LabelSize,
  shop: z.object({ name: z.string(), country: CountryCode, locale: z.string(), currency: CurrencyCode }),
  labels: z.array(ProductLabel),
  totalLabels: z.number().int().min(1).max(MAX_LABELS_PER_JOB),
});
export type ProductLabelsData = z.infer<typeof ProductLabelsData>;

/**
 * §12 price suffix where the shop's mode is not the market default: US incl → "incl. tax"; GB excl → "excl. VAT"
 * (Price Marking Order: UK consumer labels must show the VAT-inclusive price, so an exclusive shop says so);
 * PK excl → "+ tax" ("Rs 2,500 + tax"). Otherwise null.
 */
export function labelPriceSuffix(country: CountryCode, pricesIncludeTax: boolean): string | null {
  switch (country) {
    case 'US':
      return pricesIncludeTax ? 'incl. tax' : null;
    case 'GB':
      return pricesIncludeTax ? null : 'excl. VAT';
    case 'PK':
      return pricesIncludeTax ? null : '+ tax';
  }
}

/** LB1.1: Show price defaults on for accessories, off for parts. */
export function defaultShowPrice(kind: 'PART' | 'ACCESSORY'): boolean {
  return kind === 'ACCESSORY';
}

/** Price 0 prints "Free" (§6 edge cases). */
export const FREE_PRICE_LABEL = 'Free';
