import { code128 } from './barcode';
import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatMoney } from './format';
import type { LabelSize } from './types';

/**
 * Product shelf/bag labels (Sprint 4 LB1): name (max 2 lines), Code 128 of the barcode or SKU, the code in text, and
 * optionally the price. One page per label copy. Pure HTML/CSS; no network.
 */
export interface ProductLabelInput {
  name: string;
  sku: string;
  /** The barcode, else the SKU. */
  barcodeValue: string;
  barcodeSource: 'barcode' | 'sku';
  /** false → "Barcode too long for this label size" instead of bars. */
  barcodeFits: boolean;
  /** null = no price. Price 0 prints "Free". */
  price: { amountMinor: number; currency: string; suffix: string | null } | null;
  copies: number;
}

export interface ProductLabelsInput {
  shop: { name: string; locale: string };
  labels: readonly ProductLabelInput[];
}

const CSS: Record<LabelSize, string> = {
  '2x1in': `
.label{width:50.8mm;height:25.4mm;padding:1.2mm 2.2mm 1mm;display:flex;flex-direction:column;overflow:hidden;page-break-after:always;break-after:page}
.name{font-size:7pt;font-weight:700;line-height:1.15;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.bc{margin:.6mm 0 .3mm}
.row{display:flex;justify-content:space-between;align-items:baseline;gap:1mm;margin-top:auto}
.code{font-size:6pt;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.price{font-size:9pt;font-weight:800;white-space:nowrap}
.sfx{font-size:5.5pt;font-weight:600}
.toolong{font-size:6pt;font-weight:700;border:.5pt solid #000;padding:.5mm;margin:.6mm 0}
`,
  '57x32mm': `
.label{width:57mm;height:32mm;padding:1.6mm 2.6mm 1.3mm;display:flex;flex-direction:column;overflow:hidden;page-break-after:always;break-after:page}
.name{font-size:8pt;font-weight:700;line-height:1.15;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.bc{margin:.8mm 0 .4mm}
.row{display:flex;justify-content:space-between;align-items:baseline;gap:1.5mm;margin-top:auto}
.code{font-size:6.8pt;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.price{font-size:11pt;font-weight:800;white-space:nowrap}
.sfx{font-size:6pt;font-weight:600}
.toolong{font-size:6.6pt;font-weight:700;border:.5pt solid #000;padding:.6mm;margin:.8mm 0}
`,
};

const BARCODE: Record<LabelSize, { heightMm: number; availableWidthMm: number; moduleMm: number }> = {
  '2x1in': { heightMm: 7, availableWidthMm: 46.4, moduleMm: 0.33 },
  '57x32mm': { heightMm: 9, availableWidthMm: 51.8, moduleMm: 0.38 },
};

const SCREEN_CSS = `@media screen{html{background:#e6e8ec}.label{background:#fff;margin:16px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}`;

export const FREE_LABEL_TEXT = 'Free';
export const BARCODE_TOO_LONG_TEXT = 'Barcode too long for this label size';

function priceHtml(price: ProductLabelInput['price'], locale: string): string {
  if (!price) return '';
  const amount = price.amountMinor === 0 ? FREE_LABEL_TEXT : formatMoney(price.amountMinor, price.currency, locale);
  return `<span class="price num">${e(amount)}${price.suffix ? ` <span class="sfx">${e(price.suffix)}</span>` : ''}</span>`;
}

function oneLabel(l: ProductLabelInput, size: LabelSize, locale: string): string {
  let bars = `<div class="toolong">${e(BARCODE_TOO_LONG_TEXT)}</div>`;
  if (l.barcodeFits) {
    try {
      bars = `<div class="bc">${code128(l.barcodeValue, BARCODE[size]).html}</div>`;
    } catch {
      // A value Code 128 can't encode: print the text only.
    }
  }
  return `<div class="label">
<div class="name">${e(l.name)}</div>
${bars}
<div class="row"><span class="code">${e(l.barcodeSource === 'barcode' ? l.barcodeValue : `SKU ${l.sku}`)}</span>${priceHtml(l.price, locale)}</div>
</div>`;
}

/** Every copy of every label, in order, one label per page. */
export function renderProductLabels(input: ProductLabelsInput, options: { size: LabelSize }): string {
  const body = input.labels
    .flatMap((l) => Array.from({ length: Math.max(1, Math.min(100, Math.floor(l.copies))) }, () => oneLabel(l, options.size, input.shop.locale)))
    .join('\n');
  const total = input.labels.reduce((n, l) => n + l.copies, 0);
  return htmlDocument({
    title: `Labels · ${total}`,
    lang: langOf(input.shop.locale),
    paper: options.size,
    css: `body{font-size:7pt}${CSS[options.size]}${SCREEN_CSS}`,
    body,
  });
}
