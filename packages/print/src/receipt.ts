import { code128 } from './barcode';
import { qrCode } from './qr';
import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatDate, formatDateTime, formatMoney, paragraphs, safeImageDataUrl } from './format';
import type { ChecklistResult, IntakeReceiptInput, Money, Quote, ReceiptPaper } from './types';

const RESULT_TEXT: Record<ChecklistResult, { mark: string; label: string }> = {
  pass: { mark: '✓', label: 'Pass' },
  fail: { mark: '✗', label: 'Fail' },
  untested: { mark: '–', label: 'Not tested' },
};

const PASSCODE_TEXT = { on_file: 'On file (stored securely)', none: 'No passcode', not_provided: 'Not provided' } as const;

interface Ctx {
  input: IntakeReceiptInput;
  money: (v: Money) => string;
  dateTime: (v: Date | string, weekday?: boolean) => string;
}

function ctx(input: IntakeReceiptInput): Ctx {
  const { locale, currency, timeZone } = input.shop;
  return {
    input,
    money: (v) => formatMoney(v, currency, locale),
    dateTime: (v, weekday = false) => formatDateTime(v, locale, timeZone, weekday),
  };
}

/**
 * PR1.3 title: the intake receipt must never pass for a tax document. Wording per market: US "invoice", UK "VAT
 * invoice" (HMRC's term), PK "sales tax invoice" (FBR's term); "tax invoice" elsewhere.
 */
export function intakeReceiptTitle(country: string | null | undefined): string {
  const what = country === 'US' ? 'an invoice' : country === 'GB' ? 'a VAT invoice' : country === 'PK' ? 'a sales tax invoice' : 'a tax invoice';
  return `Repair intake receipt – not ${what}`;
}

const nonEmpty = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';

function shopContactLines(c: Ctx): string[] {
  const s = c.input.shop;
  const lines = s.addressLines.filter(nonEmpty).map(e);
  const contact = [s.phone, s.email, s.website].filter(nonEmpty).map(e);
  if (contact.length) lines.push(contact.join(' · '));
  return lines;
}

function deviceRows(c: Ctx): [string, string][] {
  const d = c.input.device;
  const rows: [string, string][] = [['Device', d.name]];
  if (nonEmpty(d.type)) rows.push(['Type', d.type]);
  if (nonEmpty(d.color)) rows.push([c.input.shop.locale === 'en-US' ? 'Color' : 'Colour', d.color]);
  if (nonEmpty(d.imei)) rows.push(['IMEI', d.imei]);
  if (nonEmpty(d.serial)) rows.push(['Serial', d.serial]);
  if (d.passcode) rows.push(['Passcode', PASSCODE_TEXT[d.passcode]]);
  return rows;
}

function customerRows(c: Ctx): [string, string][] {
  const cu = c.input.customer;
  const rows: [string, string][] = [['Name', cu.name]];
  if (nonEmpty(cu.phone)) rows.push(['Phone', cu.phone]);
  if (nonEmpty(cu.email)) rows.push(['Email', cu.email]);
  return rows;
}

function ticketMetaRows(c: Ctx): [string, string][] {
  const t = c.input.ticket;
  const rows: [string, string][] = [['Received', c.dateTime(t.createdAt)]];
  if (t.dueAt) rows.push(['Ready by', c.dateTime(t.dueAt, true)]);
  if (nonEmpty(t.takenBy)) rows.push(['Taken by', t.takenBy]);
  if (nonEmpty(t.priority)) rows.push(['Priority', t.priority]);
  return rows;
}

/** Label/value pairs as a two-column grid: labels take their natural width, values wrap only when they must. */
const kvTable = (rows: [string, string][]) => `<dl class="kv">${rows.map(([k, v]) => `<dt>${e(k)}</dt><dd>${breakable(v)}</dd>`).join('')}</dl>`;

/** Escaped text; e-mail addresses get a break opportunity after the @ so they wrap at a sensible place. */
const breakable = (v: string) => (/^[^\s@]+@[^\s@]+$/.test(v) ? e(v).replace('@', '@<wbr>') : e(v));

function checklistItems(c: Ctx): string {
  return c.input.checklist
    .map((item) => {
      const r = RESULT_TEXT[item.result];
      const note = nonEmpty(item.note) ? `<span class="ck-note">${e(item.note)}</span>` : '';
      return `<li class="ck ck-${item.result}"><span class="ck-label">${e(item.label)}${note}</span><span class="ck-res"><span class="ck-mark" aria-hidden="true">${r.mark}</span> ${r.label}</span></li>`;
    })
    .join('');
}

function quoteTable(c: Ctx, q: Quote, compact: boolean): string {
  const lines = q.lines
    .map((l) => {
      const detail = nonEmpty(l.detail) ? `<div class="q-detail">${e(l.detail)}</div>` : '';
      if (compact) {
        const qty = l.quantity === 1 ? '' : `<div class="q-detail num">${e(l.quantity)} × ${e(c.money(l.unitPrice))}</div>`;
        return `<tr><td class="q-desc">${e(l.description)}${detail}${qty}</td><td class="q-amt num">${e(c.money(l.amount))}</td></tr>`;
      }
      return `<tr><td class="q-desc">${e(l.description)}${detail}</td><td class="q-qty num">${e(l.quantity)}</td><td class="q-unit num">${e(c.money(l.unitPrice))}</td><td class="q-amt num">${e(c.money(l.amount))}</td></tr>`;
    })
    .join('');
  const head = compact ? '' : `<thead><tr><th class="q-desc">Description</th><th class="q-qty">Qty</th><th class="q-unit">Unit price</th><th class="q-amt">Amount</th></tr></thead>`;
  const span = compact ? 1 : 3;
  const total = (label: string, value: string, cls = '') => `<tr class="${cls}"><td colspan="${span}" class="t-label">${e(label)}</td><td class="q-amt num">${e(value)}</td></tr>`;
  const totals: string[] = [total('Subtotal', c.money(q.subtotal), 't-sub')];
  if (q.discount !== undefined && q.discount !== null && q.discount !== 0) {
    const d = c.money(q.discount);
    totals.push(total('Discount', d.startsWith('-') ? d : `-${d}`));
  }
  for (const t of q.taxes.filter((x) => !x.included)) totals.push(total(t.label, c.money(t.amount)));
  totals.push(total(q.kind === 'quote' ? 'Total' : 'Estimated total', c.money(q.total), 't-total'));
  for (const t of q.taxes.filter((x) => x.included)) totals.push(total(`Includes ${t.label}`, c.money(t.amount), 't-incl'));
  if (q.deposit !== undefined && q.deposit !== null && q.deposit !== 0) totals.push(total('Deposit paid', c.money(q.deposit)));
  if (q.balanceDue !== undefined && q.balanceDue !== null) totals.push(total('Balance due on collection', c.money(q.balanceDue), 't-due'));
  const note = nonEmpty(q.note) ? `<p class="q-note">${e(q.note)}</p>` : '';
  return `<table class="quote">${head}<tbody>${lines}</tbody><tfoot>${totals.join('')}</tfoot></table>${note}`;
}

function signatureBlock(c: Ctx): string {
  const sig = c.input.signature;
  const img = safeImageDataUrl(sig?.imageDataUrl);
  const box = img ? `<img class="sig-img" src="${e(img)}" alt="Customer signature">` : '<div class="sig-blank"></div>';
  const name = nonEmpty(sig?.name) ? sig.name : c.input.customer.name;
  const date = sig?.signedAt ? formatDate(sig.signedAt, c.input.shop.locale, c.input.shop.timeZone) : '';
  return `<div class="sig">
<p class="sig-consent">I confirm the details above are correct and I agree to the terms.</p>
<div class="sig-row">
<div class="sig-field sig-main">${box}<div class="sig-cap">Customer signature</div></div>
<div class="sig-field sig-date"><div class="sig-val">${e(date)}</div><div class="sig-cap">Date</div></div>
</div>
<div class="sig-name">${e(name)}</div>
</div>`;
}

/** Quote section body: the quote, or "Quote to follow" when there is neither a quote nor an estimate (PR1.3). */
function quoteSection(c: Ctx, compact: boolean): string {
  const q = c.input.quote;
  if (q) return section(q.kind === 'quote' ? 'Quote' : 'Estimate', quoteTable(c, q, compact));
  if (c.input.quoteToFollow) return section('Quote', '<p class="q-follow">Quote to follow</p><p class="q-note">We’ll contact you with a price to approve before we start.</p>');
  return '';
}

function termsTitle(c: Ctx, base: string): string {
  const v = c.input.termsVersion;
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? `${base} (version ${v})` : base;
}

/** The status link as a QR code when the shop prints one ('' when off, absent or not encodable). */
function statusQr(c: Ctx, sizeMm: number): string {
  const url = c.input.ticket.statusUrl;
  if (!nonEmpty(url) || !c.input.ticket.statusQrCode) return '';
  try {
    return qrCode(url, { sizeMm }).html;
  } catch {
    return '';
  }
}

/** Thermal: "Track your repair" with the status link, under its QR code when the shop prints one. */
function trackBlock(c: Ctx, qrSizeMm: number): string {
  const url = c.input.ticket.statusUrl;
  if (!nonEmpty(url)) return '';
  const qr = statusQr(c, qrSizeMm);
  return `<div class="track${qr ? ' has-qr' : ''}">${qr}<div class="track-text"><strong>Track your repair</strong><br><span class="track-url">${e(url)}</span></div></div>`;
}

function logo(c: Ctx): string {
  const src = safeImageDataUrl(c.input.shop.logoDataUrl);
  return src ? `<img class="logo" src="${e(src)}" alt="">` : '';
}

const section = (title: string, body: string, cls = '') => `<section class="sec ${cls}"><h2>${e(title)}</h2>${body}</section>`;

function issuesList(c: Ctx): string {
  const items = c.input.issues.filter(nonEmpty);
  return items.length ? `<ul class="issues">${items.map((i) => `<li>${e(i)}</li>`).join('')}</ul>` : '<p class="none">None recorded</p>';
}

function accessoriesText(c: Ctx): string {
  const items = c.input.accessories.filter(nonEmpty);
  return items.length ? `<p>${items.map(e).join(', ')}</p>` : '<p class="none">None left with the device</p>';
}

// ------------------------------------------------------------------ Full page (A4 / US Letter)

const PAGE_CSS = `
body{font-size:9pt;line-height:1.3}
.sheet{padding:10mm 13mm 9mm}
@media screen{html{background:#e6e8ec}.sheet{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}.paper-a4 .sheet{width:210mm;min-height:297mm}.paper-letter .sheet{width:215.9mm;min-height:279.4mm}}
.hdr{display:flex;justify-content:space-between;align-items:flex-start;gap:10mm;padding-bottom:3.5mm;border-bottom:1.6pt solid #000}
.shop{min-width:0;flex:1}
.logo{display:block;max-height:16mm;max-width:45mm;margin-bottom:2.5mm}
.shop-name{font-size:16pt;font-weight:700;line-height:1.15;letter-spacing:-.01em;margin-bottom:1.5mm;overflow-wrap:anywhere}
.shop-lines{color:#333;font-size:9pt;overflow-wrap:anywhere}
.taxid{margin-top:1.2mm;font-size:8.5pt;font-weight:600}
.doc{width:70mm;flex:none;text-align:right}
.doc-title{font-size:8pt;font-weight:700;text-transform:uppercase;letter-spacing:.09em;color:#333}
.ticket-no{font-size:19pt;font-weight:800;line-height:1.1;margin:.6mm 0 1.2mm;overflow-wrap:anywhere}
.doc .barcode{margin-bottom:0!important}
.cards{display:grid;grid-template-columns:minmax(0,1.08fr) minmax(0,1fr) minmax(0,1.12fr);gap:4mm;margin-top:4mm}
.card{border:.75pt solid #000;border-radius:1.5mm;padding:2mm 3mm;min-width:0}
h2{font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.09em;color:#222;margin-bottom:1.2mm}
.kv{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:2.5mm;row-gap:.5mm}
.kv dt{color:#444}
.kv dd{font-weight:600;overflow-wrap:break-word;min-width:0}
.sec{margin-top:3.6mm}
.issues{padding-left:4.5mm}
.issues li{margin:.2mm 0;overflow-wrap:anywhere}
.none{color:#555;font-style:italic}
.checklist{list-style:none;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));column-gap:6mm;border-top:.5pt solid #999}
.ck{display:flex;justify-content:space-between;gap:3mm;padding:.7mm 0;border-bottom:.5pt solid #999;break-inside:avoid}
.ck-label{min-width:0;overflow-wrap:anywhere}
.ck-note{display:block;font-size:7.6pt;color:#444;line-height:1.2}
.ck-res{flex:none;font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.04em;border:.75pt solid #000;border-radius:1mm;padding:0 1.4mm;align-self:flex-start;line-height:1.5;min-width:19mm;text-align:center}
.ck-fail .ck-res{background:#000;color:#fff}
.ck-untested .ck-res{border-style:dashed;border-color:#666;color:#444;font-weight:600}
.two{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:7mm}
.notes{white-space:pre-wrap;overflow-wrap:anywhere}
.quote{margin-top:.3mm;font-size:9pt;table-layout:fixed}
.quote thead th{font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.06em;text-align:left;border-bottom:1pt solid #000;padding:.8mm 0}
.quote tbody td{padding:.9mm 0;border-bottom:.5pt solid #bbb;vertical-align:top}
.q-desc{overflow-wrap:anywhere}
.q-detail{font-size:7.6pt;color:#444;line-height:1.2}
.q-qty{width:13mm;text-align:right}
.q-unit{width:27mm;text-align:right}
.q-amt{width:29mm;text-align:right;white-space:nowrap}
.quote thead .q-qty,.quote thead .q-unit,.quote thead .q-amt{text-align:right}
.quote tfoot td{padding:.45mm 0}
.t-label{text-align:right;padding-right:4mm!important;color:#333}
.t-sub td{padding-top:1.4mm!important}
.t-total td{font-size:11pt;font-weight:800;border-top:1.2pt solid #000;padding-top:1mm!important;color:#000}
.t-incl td{font-size:8.5pt;color:#444}
.t-due td{font-weight:700;color:#000}
.q-note{margin-top:1mm;font-size:8pt;color:#333}
.terms{font-size:7.2pt;line-height:1.32;color:#222}
.closing{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:8mm;align-items:end;break-inside:avoid}
.closing .sig{margin-top:0}
.closing.solo{grid-template-columns:minmax(0,1fr)}
.terms p{margin-bottom:.9mm;break-inside:avoid}
.sig{margin-top:3.6mm;break-inside:avoid}
.sig-consent{font-size:8pt;margin-bottom:1mm}
.sig-row{display:flex;gap:8mm;align-items:flex-end}
.sig-field{display:flex;flex-direction:column;justify-content:flex-end}
.sig-main{flex:1;min-width:0}
.sig-date{width:26mm}
.sig-img{display:block;height:12mm;max-width:80mm;object-fit:contain;object-position:left bottom}
.sig-blank{height:12mm}
.sig-val{height:12mm;display:flex;align-items:flex-end;font-weight:600}
.sig-cap{border-top:.75pt solid #000;font-size:7.5pt;color:#444;padding-top:.8mm}
.sig-name{font-size:8.5pt;margin-top:1mm;font-weight:600}
.status-url{overflow-wrap:anywhere}
.footer{margin-top:3.5mm;padding-top:2mm;border-top:.5pt solid #999;text-align:center;font-size:8pt;color:#333}
.hdr-qr{flex:none;display:flex;flex-direction:column;align-items:center;margin:-1mm -1mm 0 -6mm}
.hdr-qr-cap{font-size:6.8pt;font-weight:700;text-align:center;line-height:1.1;margin-top:-.6mm}
.qr svg{display:block;width:100%;height:100%}
.q-follow{font-weight:700;font-size:10pt}
`;

function renderFullPage(c: Ctx): string {
  const { input } = c;
  const s = input.shop;
  const taxId = s.taxId && nonEmpty(s.taxId.value) ? `<div class="taxid">${e(s.taxId.label)} ${e(s.taxId.value)}</div>` : '';
  const conditionNotes = nonEmpty(input.conditionNotes) ? `<p class="notes">${e(input.conditionNotes)}</p>` : '<p class="none">No visible damage noted</p>';
  const checklist = input.checklist.length ? `<ul class="checklist">${checklistItems(c)}</ul>` : '<p class="none">No checks recorded</p>';
  const qr = statusQr(c, 21);
  const footerParts = [
    nonEmpty(input.ticket.statusUrl) ? `Track your repair online: <strong class="status-url">${e(input.ticket.statusUrl)}</strong>` : '',
    nonEmpty(input.footer) ? e(input.footer) : '',
  ].filter(Boolean);
  return `<div class="sheet">
<header class="hdr">
<div class="shop">${logo(c)}<div class="shop-name">${e(s.name)}</div><div class="shop-lines">${shopContactLines(c).join('<br>')}</div>${taxId}</div>
<div class="doc">
<div class="doc-title">${e(intakeReceiptTitle(s.country))}</div>
<div class="ticket-no">Ticket #${e(input.ticket.number)}</div>
${code128(input.ticket.number, { heightMm: 11, availableWidthMm: 70, align: 'right' }).html}
</div>
${qr ? `<div class="hdr-qr">${qr}<div class="hdr-qr-cap">Track your repair</div></div>` : ''}
</header>
<div class="cards">
<div class="card"><h2>Ticket</h2>${kvTable(ticketMetaRows(c))}</div>
<div class="card"><h2>Customer</h2>${kvTable(customerRows(c))}</div>
<div class="card"><h2>Device</h2>${kvTable(deviceRows(c))}</div>
</div>
${section('Reported issues', issuesList(c))}
${section('Condition at check-in', checklist)}
<div class="two">
${section('Accessories left with device', accessoriesText(c))}
${section('Condition notes', conditionNotes)}
</div>
${quoteSection(c, false)}
<div class="closing${nonEmpty(input.terms) ? '' : ' solo'}">
${nonEmpty(input.terms) ? section(termsTitle(c, 'Terms and conditions'), `<div class="terms">${paragraphs(input.terms)}</div>`) : ''}
${signatureBlock(c)}
</div>
${footerParts.length ? `<footer class="footer">${footerParts.join('<br>')}</footer>` : ''}
</div>`;
}

// ------------------------------------------------------------------ 80 mm thermal roll

const THERMAL_CSS = `
body{font-size:8.6pt;line-height:1.32}
.roll{width:80mm;padding:3mm 4mm 6mm}
@media screen{html{background:#e6e8ec}.roll{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}
.c{text-align:center}
.logo{display:block;max-height:14mm;max-width:40mm;margin:0 auto 1.5mm}
.shop-name{font-size:12.5pt;font-weight:800;line-height:1.15;overflow-wrap:anywhere}
.shop-lines{font-size:8pt;margin-top:.8mm;overflow-wrap:anywhere}
.taxid{font-size:8pt;font-weight:700;margin-top:.6mm}
.rule{border:0;border-top:.8pt dashed #000;margin:2.2mm 0}
.rule.solid{border-top-style:solid;border-top-width:1.2pt}
.doc-title{font-size:8pt;font-weight:700;text-transform:uppercase;letter-spacing:.1em}
.ticket-no{font-size:17pt;font-weight:800;line-height:1.1;margin:.6mm 0 1.4mm;overflow-wrap:anywhere}
h2{font-size:7.8pt;font-weight:800;text-transform:uppercase;letter-spacing:.08em;margin-bottom:.8mm}
.sec{margin-top:2mm}
.kv{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:2mm;row-gap:.4mm}
.kv dd{font-weight:700;overflow-wrap:break-word;min-width:0;text-align:right}
.issues{padding-left:3.6mm}
.issues li{overflow-wrap:anywhere}
.none{font-style:italic}
.checklist{list-style:none}
.ck{display:flex;justify-content:space-between;gap:2mm;padding:.35mm 0}
.ck-label{min-width:0;overflow-wrap:anywhere}
.ck-note{display:block;font-size:7.6pt}
.ck-res{flex:none;font-weight:700;font-size:7.6pt;text-transform:uppercase}
.ck-fail .ck-res{background:#000;color:#fff;padding:0 1mm}
.notes{white-space:pre-wrap;overflow-wrap:anywhere}
.quote td{vertical-align:top;padding:.45mm 0}
.q-desc{overflow-wrap:anywhere;padding-right:2mm!important}
.q-detail{font-size:7.6pt}
.q-amt{text-align:right;white-space:nowrap}
.quote tfoot tr:first-child td{border-top:.8pt dashed #000;padding-top:1.2mm}
.t-label{text-align:left}
.t-total td{font-size:11pt;font-weight:800}
.t-incl td{font-size:7.8pt}
.t-due td{font-weight:800}
.q-note{font-size:7.6pt;margin-top:1mm}
.terms{font-size:7pt;line-height:1.3}
.terms p{margin-bottom:1mm}
.sig{margin-top:2.5mm}
.sig-consent{font-size:7.6pt;margin-bottom:1mm}
.sig-row{display:flex;gap:3mm;align-items:flex-end}
.sig-field{display:flex;flex-direction:column;justify-content:flex-end}
.sig-main{flex:1;min-width:0}
.sig-date{width:20mm}
.sig-img{display:block;height:13mm;max-width:100%;object-fit:contain;object-position:left bottom}
.sig-blank{height:13mm}
.sig-val{height:13mm;display:flex;align-items:flex-end;font-weight:700;font-size:7.8pt}
.sig-cap{border-top:.8pt solid #000;font-size:7pt;padding-top:.5mm}
.sig-name{font-size:7.8pt;font-weight:700;margin-top:.6mm}
.track{margin-top:2.5mm;text-align:center;font-size:7.8pt;overflow-wrap:anywhere}
.track .qr{margin:0 auto 1.2mm}
.qr svg{display:block;width:100%;height:100%}
.track-url{font-size:7.4pt}
.q-follow{font-weight:800;font-size:9.5pt}
.footer{margin-top:2.5mm;text-align:center;font-size:8pt;font-weight:700}
`;

function renderThermal(c: Ctx): string {
  const { input } = c;
  const s = input.shop;
  const taxId = s.taxId && nonEmpty(s.taxId.value) ? `<div class="taxid">${e(s.taxId.label)} ${e(s.taxId.value)}</div>` : '';
  const conditionNotes = nonEmpty(input.conditionNotes) ? section('Condition notes', `<p class="notes">${e(input.conditionNotes)}</p>`) : '';
  const checklist = input.checklist.length ? section('Condition at check-in', `<ul class="checklist">${checklistItems(c)}</ul>`) : '';
  const track = trackBlock(c, 30);
  const quote = quoteSection(c, true);
  return `<div class="roll">
<div class="c">${logo(c)}<div class="shop-name">${e(s.name)}</div><div class="shop-lines">${shopContactLines(c).join('<br>')}</div>${taxId}</div>
<hr class="rule solid">
<div class="c"><div class="doc-title">${e(intakeReceiptTitle(s.country))}</div><div class="ticket-no">Ticket #${e(input.ticket.number)}</div><div class="bc">${code128(input.ticket.number, { heightMm: 12, availableWidthMm: 72 }).html}</div></div>
<hr class="rule">
${kvTable(ticketMetaRows(c))}
<hr class="rule">
${section('Customer', kvTable(customerRows(c)))}
${section('Device', kvTable(deviceRows(c)))}
<hr class="rule">
${section('Reported issues', issuesList(c))}
${checklist}
${section('Accessories', accessoriesText(c))}
${conditionNotes}
${quote ? `<hr class="rule">${quote}` : ''}
${nonEmpty(input.terms) ? `<hr class="rule">${section(termsTitle(c, 'Terms'), `<div class="terms">${paragraphs(input.terms)}</div>`)}` : ''}
${signatureBlock(c)}
${track}
${nonEmpty(input.footer) ? `<hr class="rule"><footer class="footer">${e(input.footer)}</footer>` : ''}
</div>`;
}

export interface RenderReceiptOptions {
  paper: ReceiptPaper;
  /**
   * Thermal only: the page length in mm (default 297). CSS cannot say "as long as the content", so a receipt
   * longer than the page would be split. The print flow measures `.roll` once (height in px × 25.4 / 96) and
   * re-renders with that length, rounded up; see README "Thermal page length".
   */
  thermalLengthMm?: number;
}

/**
 * Intake receipt as a complete HTML document for `paper`: 80 mm thermal roll, A4 or US Letter. Open it in a
 * hidden iframe / new window and call `print()`, or render to PDF with a headless browser.
 */
export function renderIntakeReceipt(input: IntakeReceiptInput, options: RenderReceiptOptions): string {
  const c = ctx(input);
  const thermal = options.paper === 'thermal-80mm';
  const length = options.thermalLengthMm;
  if (length !== undefined && (!Number.isFinite(length) || length < 50 || length > 3000)) throw new Error('thermalLengthMm must be 50..3000');
  return htmlDocument({
    title: `Intake receipt – Ticket #${input.ticket.number} – ${input.shop.name}`,
    lang: langOf(input.shop.locale),
    paper: options.paper,
    css: thermal ? THERMAL_CSS : PAGE_CSS,
    body: thermal ? renderThermal(c) : renderFullPage(c),
    pageSize: thermal && length !== undefined ? `80mm ${Math.ceil(length)}mm` : undefined,
  });
}
