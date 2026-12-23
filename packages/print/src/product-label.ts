import { toSVG } from 'bwip-js';
import { code128, QUIET_ZONE_MODULES } from './barcode';
import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatMoney } from './format';
import type { ContractLabelSize, ProductLabelItem, ProductLabelsOptions } from './inventory-types';
import type { LabelSize } from './types';

/**
 * Product labels (story §6 LB1, C10): name (2 lines max), Code 128 of the barcode or SKU, the SKU in text and, with
 * "Show price", the price in the shop's display mode with its market suffix. One label per page (`@page` = the label,
 * margin 0), `copies` pages per product, at most 500 labels per print.
 */

export const MAX_PRODUCT_LABELS_PER_PRINT = 500;
export const MAX_PRODUCT_LABEL_COPIES = 100;
/** Narrowest bar scanners read reliably on thermal labels (LB1.5, contracts MIN_BARCODE_MODULE_MM). */
export const PRODUCT_LABEL_MIN_MODULE_MM = 0.25;
export const BARCODE_TOO_LONG_TEXT = 'Barcode too long for this label size';
export const FREE_PRICE_TEXT = 'Free';

/**
 * Width available to the symbol including both quiet zones: label width − 2 × 2 mm side padding. Same numbers as
 * contracts `LABEL_PRINTABLE_WIDTH_MM`, so the API's `barcodeFits` flag and this renderer agree.
 */
export const PRODUCT_LABEL_PRINTABLE_WIDTH_MM: Record<LabelSize, number> = { '57x32mm': 53, '2x1in': 46.8 };

const CODE128_TEXT = /^[\x20-\x7e]{1,48}$/;

/** Contract sizes ('57x32' / '51x25') → print sizes ('57x32mm' / '2x1in'); print sizes pass through. */
export function toPrintLabelSize(size: LabelSize | ContractLabelSize): LabelSize {
  if (size === '57x32' || size === '57x32mm') return '57x32mm';
  if (size === '51x25' || size === '2x1in') return '2x1in';
  throw new Error(`Unknown label size ${String(size)}`);
}

/** Bars + spaces of the Code 128 symbol bwip-js draws for `value` (quiet zones excluded). */
export function code128SymbolModules(value: string): number {
  if (!CODE128_TEXT.test(value)) throw new Error('Barcode value must be 1-48 printable ASCII characters');
  const svg = toSVG({ bcid: 'code128', text: value, height: 5, scale: 1, includetext: false, paddingwidth: 0, paddingheight: 0 });
  const modules = Number(/viewBox="0 0 (\d+(?:\.\d+)?) /.exec(svg)?.[1] ?? 0);
  if (!modules) throw new Error('bwip-js returned an SVG without a viewBox');
  return modules;
}

/**
 * LB1.5 / spec G18: whether `code` fits the label at the minimum module size (0.25 mm) with a 10-module quiet zone
 * on each side. Pure and cheap (no DOM); the label dialog calls it before printing. A value Code 128 cannot encode
 * (non-ASCII, empty, > 48 characters) never fits.
 */
export function barcodeFits(code: string, size: LabelSize | ContractLabelSize): boolean {
  if (!CODE128_TEXT.test(code)) return false;
  const total = code128SymbolModules(code) + 2 * QUIET_ZONE_MODULES;
  return total * PRODUCT_LABEL_MIN_MODULE_MM <= PRODUCT_LABEL_PRINTABLE_WIDTH_MM[toPrintLabelSize(size)] + 1e-9;
}

const LABEL_CSS: Record<LabelSize, string> = {
  '2x1in': `
.plabel{width:50.8mm;height:25.4mm;padding:1.2mm 2mm 1mm;display:flex;flex-direction:column;overflow:hidden}
.pname{font-size:6.6pt;font-weight:700;line-height:1.15;max-height:2.3em}
.pbc{margin:.6mm 0 .4mm;height:8mm;display:flex;align-items:center}
.pmeta{font-size:6.6pt;line-height:1.15}
.pprice{font-size:8pt}
.ptoolong{font-size:6pt;height:8mm}
`,
  '57x32mm': `
.plabel{width:57mm;height:32mm;padding:1.6mm 2mm 1.3mm;display:flex;flex-direction:column;overflow:hidden}
.pname{font-size:7.6pt;font-weight:700;line-height:1.15;max-height:2.3em}
.pbc{margin:.9mm 0 .6mm;height:11mm;display:flex;align-items:center}
.pmeta{font-size:7.4pt;line-height:1.2}
.pprice{font-size:10pt}
.ptoolong{font-size:7pt;height:11mm}
`,
};

const COMMON_CSS = `
body{font-size:7pt}
.plabel{break-after:page;page-break-after:always}
.plabel:last-child{break-after:auto;page-break-after:auto}
.pname{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pbc .barcode{flex:none}
.pmeta{display:flex;justify-content:space-between;align-items:baseline;gap:1.5mm;margin-top:auto;white-space:nowrap}
.psku{min-width:0;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.pprice{flex:none;font-weight:800}
.psuffix{font-size:.72em;font-weight:600;margin-left:.6mm}
.ptoolong{display:flex;align-items:center;justify-content:center;text-align:center;border:.6pt dashed #000;border-radius:.6mm;font-weight:700;line-height:1.15;padding:0 1mm}
@media screen{html{background:#e6e8ec}.plabel{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}
`;

const BAR_HEIGHT_MM: Record<LabelSize, number> = { '2x1in': 7.4, '57x32mm': 10 };

function priceHtml(price: ProductLabelItem['price'], locale: string): string {
  if (!price) return '';
  const amount = price.amountMinor === 0 ? FREE_PRICE_TEXT : formatMoney(price.amountMinor, price.currency, locale);
  const suffix = price.amountMinor !== 0 && price.suffix ? `<span class="psuffix">${e(price.suffix)}</span>` : '';
  return `<span class="pprice num">${e(amount)}${suffix}</span>`;
}

function labelHtml(item: ProductLabelItem, size: LabelSize, locale: string): string {
  const fits = barcodeFits(item.barcodeValue, size);
  const bc = fits
    ? code128(item.barcodeValue, {
        heightMm: BAR_HEIGHT_MM[size],
        availableWidthMm: PRODUCT_LABEL_PRINTABLE_WIDTH_MM[size],
        moduleMm: 0.4,
        minModuleMm: PRODUCT_LABEL_MIN_MODULE_MM,
      }).html
    : `<div class="ptoolong" role="note">${e(BARCODE_TOO_LONG_TEXT)}</div>`;
  return `<div class="plabel" data-fits="${fits ? 'yes' : 'no'}">
<div class="pname">${e(item.name)}</div>
<div class="pbc">${bc}</div>
<div class="pmeta"><span class="psku">${e(item.sku)}</span>${priceHtml(item.price, locale)}</div>
</div>`;
}

/**
 * Renders the labels as one self-contained HTML document (one label per page). Throws RangeError for an empty job,
 * copies outside 1–100 or more than 500 labels in all (the API refuses the same).
 */
export function renderProductLabels(items: readonly ProductLabelItem[], options: ProductLabelsOptions): string {
  const size = toPrintLabelSize(options.size);
  const locale = options.locale ?? 'en-US';
  if (items.length === 0) throw new RangeError('No labels to print');
  let total = 0;
  for (const item of items) {
    if (!Number.isInteger(item.copies) || item.copies < 1 || item.copies > MAX_PRODUCT_LABEL_COPIES) {
      throw new RangeError(`Copies must be 1–${MAX_PRODUCT_LABEL_COPIES}`);
    }
    total += item.copies;
  }
  if (total > MAX_PRODUCT_LABELS_PER_PRINT) throw new RangeError(`Print up to ${MAX_PRODUCT_LABELS_PER_PRINT} labels at a time`);
  const body = items
    .map((item) => {
      const one = labelHtml(item, size, locale);
      return Array.from({ length: item.copies }, () => one).join('\n');
    })
    .join('\n');
  return htmlDocument({
    title: options.title ?? `Product labels (${total})`,
    lang: langOf(locale),
    paper: size,
    css: `${LABEL_CSS[size]}${COMMON_CSS}`,
    body,
  });
}
