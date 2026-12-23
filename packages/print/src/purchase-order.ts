import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatDate, formatMoney, paragraphs, safeImageDataUrl } from './format';
import type { PurchaseOrderDocumentInput, PurchaseOrderOptions } from './inventory-types';

/**
 * Printable purchase order (story §8 PO4, C5, C16): full page on A4 (GB/PK) or US Letter, shop letterhead with tax id,
 * supplier block, lines (supplier SKU, our SKU, description, qty, unit cost, line total), total, "Prices exclude
 * tax", note to supplier, and a DRAFT watermark for drafts. Long orders flow onto more pages with the table header
 * repeated. "Save as PDF" in the browser's print dialog is how the shop emails it (no supplier email in the MVP).
 */

const nonEmpty = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';

/** "VAT No. GB123…" (GB), "NTN …" / "STRN …" (PK); US has no tax id on a PO. */
export function purchaseOrderTaxIds(shop: PurchaseOrderDocumentInput['shop']): string[] {
  const out: string[] = [];
  if (nonEmpty(shop.vatNumber)) out.push(`VAT No. ${shop.vatNumber}`);
  if (nonEmpty(shop.ntn)) out.push(`NTN ${shop.ntn}`);
  if (nonEmpty(shop.strn)) out.push(`STRN ${shop.strn}`);
  return out;
}

/** A shop-local calendar date (`YYYY-MM-DD`) in the shop's locale, without any time-zone shift. */
function localDate(value: string, locale: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Invalid local date: ${value}`);
  return formatDate(`${value}T12:00:00Z`, locale, 'UTC');
}

const CSS = `
body{font-size:9.5pt;line-height:1.32}
.sheet{padding:12mm 14mm 12mm;position:relative}
@media screen{html{background:#e6e8ec}.sheet{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}.paper-a4 .sheet{width:210mm;min-height:297mm}.paper-letter .sheet{width:215.9mm;min-height:279.4mm}}
.watermark{position:fixed;top:42%;left:0;right:0;text-align:center;font-size:96pt;font-weight:800;letter-spacing:.12em;color:rgba(0,0,0,.09);transform:rotate(-24deg);pointer-events:none;z-index:0}
.content{position:relative;z-index:1}
.hdr{display:flex;justify-content:space-between;align-items:flex-start;gap:10mm;padding-bottom:4mm;border-bottom:1.6pt solid #000}
.shop{min-width:0;flex:1}
.logo{display:block;max-height:16mm;max-width:45mm;margin-bottom:2.5mm}
.shop-name{font-size:15pt;font-weight:700;line-height:1.15;margin-bottom:1.2mm;overflow-wrap:anywhere}
.shop-lines{color:#333;overflow-wrap:anywhere}
.taxid{margin-top:1.2mm;font-size:8.5pt;font-weight:600}
.doc{flex:none;width:72mm;text-align:right}
.doc-title{font-size:8pt;font-weight:700;text-transform:uppercase;letter-spacing:.09em;color:#333}
.po-no{font-size:20pt;font-weight:800;line-height:1.1;margin:.6mm 0 2mm;overflow-wrap:anywhere}
.meta{display:grid;grid-template-columns:max-content max-content;justify-content:end;column-gap:3mm;row-gap:.4mm;text-align:left}
.meta dt{color:#444}
.meta dd{font-weight:600}
.blocks{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:6mm;margin-top:5mm}
.card{border:.75pt solid #000;border-radius:1.5mm;padding:2.4mm 3.2mm;min-width:0;overflow-wrap:anywhere}
h2{font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.09em;color:#222;margin-bottom:1.2mm}
.sup-name{font-weight:700;font-size:10.5pt}
.addr{white-space:pre-line}
.lines{margin-top:6mm;table-layout:fixed}
.lines thead{display:table-header-group}
.lines th{font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.05em;text-align:left;border-bottom:1pt solid #000;padding:1mm 1.5mm 1mm 0}
.lines td{padding:1.2mm 1.5mm 1.2mm 0;border-bottom:.5pt solid #bbb;vertical-align:top;overflow-wrap:anywhere}
.lines tr{break-inside:avoid}
.c-ssku{width:28mm}
.c-sku{width:26mm}
.c-qty{width:14mm;text-align:right!important}
.c-unit{width:26mm;text-align:right!important;white-space:nowrap}
.c-total{width:28mm;text-align:right!important;white-space:nowrap;padding-right:0!important}
.muted{color:#777}
.totals{margin-top:2mm;display:flex;justify-content:flex-end}
.totals table{width:auto}
.totals td{padding:.8mm 0 .8mm 8mm;text-align:right}
.t-total td{font-size:12pt;font-weight:800;border-top:1.2pt solid #000;padding-top:1.4mm}
.taxnote{font-size:8.5pt;color:#333;text-align:right;margin-top:1mm}
.note{margin-top:6mm;break-inside:avoid}
.note .card p{margin-bottom:1mm;overflow-wrap:anywhere}
.empty{color:#555;font-style:italic;padding:3mm 0}
.footer{margin-top:8mm;padding-top:2mm;border-top:.5pt solid #999;font-size:7.5pt;color:#555;display:flex;justify-content:space-between}
`;

export function renderPurchaseOrder(input: PurchaseOrderDocumentInput, options: PurchaseOrderOptions): string {
  const paper = options.paper.toLowerCase() === 'letter' ? 'letter' : 'a4';
  const { locale, currency, timezone } = input.shop;
  const money = (minor: number) => formatMoney(minor, currency, locale);
  const s = input.shop;

  const logoSrc = safeImageDataUrl(s.logoDataUrl);
  const shopLines = [...s.addressLines.filter(nonEmpty).map(e)];
  if (nonEmpty(s.phone)) shopLines.push(e(s.phone));
  const taxIds = purchaseOrderTaxIds(s);

  const meta: [string, string][] = [['Order date', input.isDraft || !input.orderedAt ? 'Draft' : formatDate(input.orderedAt, locale, timezone)]];
  if (nonEmpty(input.expectedAt)) meta.push(['Expected', localDate(input.expectedAt, locale)]);
  if (nonEmpty(input.supplier.accountNumber)) meta.push(['Our account', input.supplier.accountNumber]);

  const sup = input.supplier;
  const supLines: string[] = [`<div class="sup-name">${e(sup.name)}</div>`];
  if (nonEmpty(sup.contactName)) supLines.push(`<div>Attn: ${e(sup.contactName)}</div>`);
  if (nonEmpty(sup.address)) supLines.push(`<div class="addr">${e(sup.address)}</div>`);
  const contact = [sup.phone, sup.email].filter(nonEmpty).map(e);
  if (contact.length) supLines.push(`<div>${contact.join(' · ')}</div>`);

  const rows = input.lines.length
    ? input.lines
        .map(
          (l) => `<tr>
<td class="c-ssku">${nonEmpty(l.supplierSku) ? e(l.supplierSku) : '<span class="muted">—</span>'}</td>
<td class="c-sku">${e(l.sku)}</td>
<td class="c-desc">${e(l.description)}</td>
<td class="c-qty num">${e(l.quantity)}</td>
<td class="c-unit num">${e(money(l.unitCostMinor))}</td>
<td class="c-total num">${e(money(l.lineTotalMinor))}</td>
</tr>`,
        )
        .join('\n')
    : `<tr><td colspan="6" class="empty">No lines yet</td></tr>`;

  const deliverTo = [`<div class="sup-name">${e(s.name)}</div>`, ...shopLines.map((l) => `<div>${l}</div>`)].join('');
  const note = nonEmpty(input.supplierNote) ? `<section class="note"><div class="card"><h2>Note to supplier</h2>${paragraphs(input.supplierNote)}</div></section>` : '';
  const generated = input.generatedAt ? `Printed ${e(formatDate(input.generatedAt, locale, timezone))}` : '';

  const body = `<div class="sheet">
${input.isDraft ? '<div class="watermark" aria-hidden="true">DRAFT</div>' : ''}
<div class="content">
<header class="hdr">
<div class="shop">${logoSrc ? `<img class="logo" src="${e(logoSrc)}" alt="">` : ''}<div class="shop-name">${e(s.name)}</div><div class="shop-lines">${shopLines.join('<br>')}</div>${taxIds.length ? `<div class="taxid">${taxIds.map(e).join(' · ')}</div>` : ''}</div>
<div class="doc"><div class="doc-title">${e(input.isDraft ? 'Purchase order · Draft' : 'Purchase order')}</div><div class="po-no">${e(input.numberLabel)}</div><dl class="meta">${meta.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl></div>
</header>
<div class="blocks">
<section class="card"><h2>Supplier</h2>${supLines.join('')}</section>
<section class="card"><h2>Deliver to</h2>${deliverTo}</section>
</div>
<table class="lines">
<thead><tr><th class="c-ssku">Supplier SKU</th><th class="c-sku">Our SKU</th><th class="c-desc">Description</th><th class="c-qty">Qty</th><th class="c-unit">Unit cost</th><th class="c-total">Line total</th></tr></thead>
<tbody>
${rows}
</tbody>
</table>
<div class="totals"><table><tr class="t-total"><td>Total</td><td class="num">${e(money(input.totalMinor))}</td></tr></table></div>
<p class="taxnote">${e(input.taxNote)}</p>
${note}
<footer class="footer"><span>${e(input.title)}</span><span>${generated}</span></footer>
</div>
</div>`;

  return htmlDocument({ title: input.title, lang: langOf(locale), paper, css: CSS, body });
}
