import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatDate, formatMoney, paragraphs } from './format';

/**
 * Purchase order (Sprint 4 PO4) on A4/Letter: shop header, supplier block, lines with supplier SKU, quantity, unit
 * cost and line total (excluding tax, C16), total, supplier note. A DRAFT prints a "DRAFT" watermark.
 */
export interface PurchaseOrderPrintInput {
  paperSize: 'A4' | 'LETTER';
  shop: {
    name: string;
    currency: string;
    locale: string;
    timezone: string;
    logoDataUrl?: string | null;
    addressLines: readonly string[];
    phone: string | null;
    vatNumber: string | null;
    ntn: string | null;
    strn: string | null;
  };
  title: string;
  numberLabel: string;
  isDraft: boolean;
  orderedAt: string | null;
  expectedAt: string | null;
  supplier: {
    name: string;
    contactName: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    accountNumber: string | null;
  };
  lines: readonly { supplierSku: string | null; sku: string; description: string; quantity: number; unitCostMinor: number; lineTotalMinor: number }[];
  totalMinor: number;
  taxNote: string;
  supplierNote: string | null;
}

const CSS = `
body{font-size:10pt;padding:16mm 15mm}
.head{display:flex;justify-content:space-between;gap:10mm;align-items:flex-start}
.shop h1{font-size:15pt;margin-bottom:1.5mm}
.shop p,.sup p{line-height:1.35}
.logo{max-height:18mm;max-width:50mm;margin-bottom:2mm}
.doc{text-align:right}
.doc h2{font-size:18pt;letter-spacing:.02em}
.doc dl{display:grid;grid-template-columns:auto auto;gap:.8mm 4mm;margin-top:2mm;justify-content:end}
.doc dt{color:#444}
.sup{margin:9mm 0 6mm;border:.6pt solid #999;border-radius:1.5mm;padding:3.5mm 4mm;max-width:95mm}
.sup h3{font-size:8pt;text-transform:uppercase;letter-spacing:.06em;color:#444;margin-bottom:1.2mm}
table.lines th{font-size:8.5pt;text-align:left;border-bottom:1pt solid #000;padding:1.8mm 1.5mm}
table.lines td{border-bottom:.4pt solid #bbb;padding:1.8mm 1.5mm;vertical-align:top}
table.lines .r{text-align:right}
.total{display:flex;justify-content:flex-end;gap:10mm;margin-top:4mm;font-size:12pt;font-weight:700}
.taxnote{text-align:right;color:#444;margin-top:1mm}
.note{margin-top:8mm}
.note h3{font-size:9pt;margin-bottom:1mm}
.wm{position:fixed;top:40%;left:0;right:0;text-align:center;font-size:90pt;font-weight:800;color:rgba(0,0,0,.08);transform:rotate(-24deg);pointer-events:none}
@media screen{html{background:#e6e8ec}body{background:#fff;max-width:210mm;margin:16px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}
`;

export function renderPurchaseOrder(input: PurchaseOrderPrintInput): string {
  const { shop } = input;
  const money = (m: number) => formatMoney(m, shop.currency, shop.locale);
  const ids = [shop.vatNumber ? `VAT No. ${shop.vatNumber}` : null, shop.ntn ? `NTN ${shop.ntn}` : null, shop.strn ? `STRN ${shop.strn}` : null].filter(Boolean);
  const supplierLines = [input.supplier.contactName, input.supplier.address, input.supplier.phone, input.supplier.email].filter((v): v is string => !!v);
  const rows = input.lines
    .map(
      (l) => `<tr><td>${e(l.supplierSku ?? '—')}</td><td>${e(l.description)}<br><span style="color:#555">${e(l.sku)}</span></td><td class="r num">${l.quantity}</td><td class="r num">${e(money(l.unitCostMinor))}</td><td class="r num">${e(money(l.lineTotalMinor))}</td></tr>`,
    )
    .join('');
  const body = `${input.isDraft ? '<div class="wm" aria-hidden="true">DRAFT</div>' : ''}
<div class="head">
<div class="shop">${input.shop.logoDataUrl ? `<img class="logo" alt="" src="${e(input.shop.logoDataUrl)}">` : ''}<h1>${e(shop.name)}</h1>${shop.addressLines.map((a) => `<p>${e(a)}</p>`).join('')}${shop.phone ? `<p>${e(shop.phone)}</p>` : ''}${ids.map((i) => `<p>${e(i)}</p>`).join('')}</div>
<div class="doc"><h2>Purchase order</h2><p class="num" style="font-size:12pt;font-weight:700">${e(input.numberLabel)}</p>
<dl><dt>Date</dt><dd>${input.isDraft || !input.orderedAt ? 'Draft' : e(formatDate(input.orderedAt, shop.locale, shop.timezone))}</dd>
${input.expectedAt ? `<dt>Expected</dt><dd>${e(formatDate(`${input.expectedAt}T12:00:00Z`, shop.locale, 'UTC'))}</dd>` : ''}
${input.supplier.accountNumber ? `<dt>Our account</dt><dd>${e(input.supplier.accountNumber)}</dd>` : ''}</dl></div>
</div>
<div class="sup"><h3>Supplier</h3><p><strong>${e(input.supplier.name)}</strong></p>${supplierLines.map((s) => `<p>${e(s)}</p>`).join('')}</div>
<table class="lines"><thead><tr><th>Supplier SKU</th><th>Item</th><th class="r">Qty</th><th class="r">Unit cost</th><th class="r">Total</th></tr></thead><tbody>${rows}</tbody></table>
<div class="total"><span>Total</span><span class="num">${e(money(input.totalMinor))}</span></div>
<p class="taxnote">${e(input.taxNote)}</p>
${input.supplierNote ? `<div class="note"><h3>Note</h3>${paragraphs(input.supplierNote)}</div>` : ''}`;
  return htmlDocument({
    title: input.title,
    lang: langOf(shop.locale),
    paper: input.paperSize === 'LETTER' ? 'letter' : 'a4',
    css: CSS,
    body,
  });
}
