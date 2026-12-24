import type {
  CreditNotePrintData,
  DepositReceiptPrintData,
  InvoicePrintData,
  PaymentReceiptPrintData,
  PrintTaxCode,
  SalesPrintData,
  ZReportPrintData,
} from '@repairos/contracts';
import { code128 } from './barcode';
import { htmlDocument, langOf } from './document';
import { escapeHtml as e, formatDate, formatDateTime, formatMoney, paragraphs, safeImageDataUrl } from './format';
import { qrCode } from './qr';
import type { ReceiptPaper } from './types';

/**
 * Sprint 5 sales documents (story §8 PR1–PR2, screen spec §13): invoice / receipt, credit note (refund receipt), deposit
 * receipt, payment receipt and the Z-/X-report, each on the 80 mm thermal roll (single 72 mm column) or a full page
 * (A4 / US Letter). Input is the API's print model (`GET /api/invoices/:id/print-data` …, contracts `SalesPrintData`);
 * the title (E14), `copy` (E30) and tax code letters (G22) come from the API so screen and paper agree. Request the
 * print data with the paper you render (`?paper=THERMAL_80|FULL_PAGE`): the title depends on it.
 *
 * Images: the signed logo URL in the data is never fetched (CSP); pass the logo as a data URL in the options, as the
 * intake receipt does.
 */

export interface RenderSalesOptions {
  paper: ReceiptPaper;
  /** PNG/JPEG/WebP data URL of the shop logo (the web inlines the signed URL); omitted = no logo. */
  logoDataUrl?: string | null;
  /** Thermal only: measured page length in mm (default 297), as `renderIntakeReceipt`. */
  thermalLengthMm?: number;
}

/** Same words as contracts REFUND_REASON_LABELS / VOID_REASON_LABELS / PAYMENT labels (a test keeps them equal). */
export const PRINT_REFUND_REASON_LABELS: Record<string, string> = {
  FAULTY: 'Faulty',
  CHANGED_MIND: 'Changed mind',
  NOT_AS_DESCRIBED: 'Not as described',
  REPAIR_NOT_SATISFACTORY: 'Repair not satisfactory',
  PRICE_ADJUSTMENT: 'Price adjustment',
  OTHER: 'Other',
};
export const PRINT_VOID_REASON_LABELS: Record<string, string> = {
  WRONG_ITEMS: 'Wrong items',
  WRONG_PRICE: 'Wrong price',
  WRONG_CUSTOMER: 'Wrong customer',
  CARD_DECLINED: 'Card declined',
  CUSTOMER_CHANGED_MIND: 'Customer changed their mind',
  OTHER: 'Other',
};

const MINUS = '\u2212';
const nonEmpty = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';

type Doc = SalesPrintData;

interface Ctx {
  d: Doc;
  thermal: boolean;
  logo: string | null;
  money: (minor: number) => string;
  /** Negative amount: "−£2.00". */
  neg: (minor: number) => string;
  dateTime: (v: string) => string;
  date: (v: string) => string;
  /** Shop-local calendar date `YYYY-MM-DD`. */
  localDate: (v: string) => string;
  rate: (milliPct: number) => string;
}

function ctx(d: Doc, o: RenderSalesOptions): Ctx {
  const { locale, currency, timezone } = d.shop;
  const money = (m: number) => formatMoney(m, currency, locale).replace(/^-/, MINUS);
  return {
    d,
    thermal: o.paper === 'thermal-80mm',
    logo: safeImageDataUrl(o.logoDataUrl),
    money,
    neg: (m) => (m === 0 ? money(0) : `${MINUS}${money(Math.abs(m))}`),
    dateTime: (v) => formatDateTime(v, locale, timezone),
    date: (v) => formatDate(v, locale, timezone),
    localDate: (v) => formatDate(`${v}T12:00:00Z`, locale, 'UTC'),
    rate: (r) => formatRate(r, locale),
  };
}

/** 20000 → "20%", 8875 → "8.875%" (contracts `formatRate`). */
export function formatRate(rateMilliPct: number, locale = 'en-US'): string {
  return new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 0, maximumFractionDigits: 3 }).format(rateMilliPct / 100_000);
}

/** Shop tax ids as printed (§13.2 step 1): GB "VAT No. GB123…", PK "NTN … · STRN …". */
export function salesTaxIdLine(shop: Doc['shop']): string | null {
  if (nonEmpty(shop.vatNumber)) return `VAT No. ${shop.vatNumber}`;
  const pk = [nonEmpty(shop.ntn) ? `NTN ${shop.ntn}` : null, nonEmpty(shop.strn) ? `STRN ${shop.strn}` : null].filter(Boolean);
  return pk.length ? pk.join(' · ') : null;
}

// ------------------------------------------------------------------------------------------------ shared blocks

function shopBlock(c: Ctx): string {
  const s = c.d.shop;
  const lines = s.addressLines.filter(nonEmpty).map(e);
  if (nonEmpty(s.phone)) lines.push(e(s.phone));
  const tax = salesTaxIdLine(s);
  const logo = c.logo ? `<img class="logo" src="${e(c.logo)}" alt="">` : '';
  return `<div class="shop">${logo}<div class="shop-name">${e(s.name)}</div><div class="shop-lines">${lines.join('<br>')}</div>${tax ? `<div class="taxid">${e(tax)}</div>` : ''}</div>`;
}

const copyMark = (c: Ctx) => (c.d.copy ? '<div class="copy">COPY</div>' : '');

function docHead(c: Ctx, number: string | null, barcodeValue: string | null): string {
  const title = `<div class="doc-title">${e(c.d.title)}</div>${copyMark(c)}`;
  const num = number ? `<div class="doc-no">${e(number)}</div>` : '';
  let bc = '';
  if (barcodeValue) {
    try {
      bc = c.thermal ? code128(barcodeValue, { heightMm: 11, availableWidthMm: 72 }).html : code128(barcodeValue, { heightMm: 10, availableWidthMm: 70, align: 'right' }).html;
    } catch {
      bc = '';
    }
  }
  return `<div class="doc">${title}${num}${bc}</div>`;
}

function header(c: Ctx, number: string | null, barcodeValue: string | null): string {
  if (c.thermal) return `<div class="c">${shopBlock(c)}</div><hr class="rule solid"><div class="c">${docHead(c, number, barcodeValue)}</div>`;
  return `<header class="hdr">${shopBlock(c)}${docHead(c, number, barcodeValue)}</header>`;
}

function metaRows(c: Ctx, rows: [string, string][]): string {
  return `<dl class="kv">${rows.map(([k, v]) => `<dt>${e(k)}</dt><dd>${e(v)}</dd>`).join('')}</dl>`;
}

const served = (c: Ctx): [string, string][] => [
  ['Served by', c.d.cashierFirstName],
  ['Register', c.d.registerName],
];

type BillTo = InvoicePrintData['billTo'];

/** R4 snapshot: name or "Walk-in customer"; address on full page only; buyer tax id with its market label. */
function billToBlock(c: Ctx, b: BillTo, extra = ''): string {
  const name = nonEmpty(b.name) ? b.name : b.walkIn ? 'Walk-in customer' : 'Customer';
  const parts = [`<div class="bt-name">${e(name)}</div>`];
  if (!c.thermal && nonEmpty(b.address)) parts.push(`<div class="addr">${e(b.address)}</div>`);
  if (nonEmpty(b.buyerTaxId)) parts.push(`<div class="bt-tax">${e(b.buyerTaxIdLabel)}: ${e(b.buyerTaxId)}</div>`);
  if (c.thermal) return `<section class="sec"><h2>Bill to</h2>${parts.join('')}${extra}</section>`;
  return `<div class="card"><h2>Bill to</h2>${parts.join('')}${extra}</div>`;
}

/** One amount row: label · value. `cls` t-total / t-due / t-sub / t-incl. */
const amountRow = (label: string, value: string, cls = '') => `<tr class="${cls}"><td class="t-label">${e(label)}</td><td class="amt num">${e(value)}</td></tr>`;

type Tender = InvoicePrintData['tenders'][number];

function tenderLabel(t: Tender): string {
  const bits = [t.method === 'CARD' && t.cardLast4 ? `${t.label} …${t.cardLast4}` : t.label];
  if (nonEmpty(t.reference)) bits.push(`ref ${t.reference}`);
  return bits.join(' · ');
}

/** Payments block (§13.2 step 8): each tender, tendered / change, rounding. Refund tenders are shown positive. */
function tenderRows(c: Ctx, tenders: readonly Tender[], opts: { absolute?: boolean } = {}): string[] {
  const rows: string[] = [];
  for (const t of tenders) {
    const amount = opts.absolute ? Math.abs(t.amountMinor) : t.amountMinor;
    rows.push(amountRow(t.kind === 'DEPOSIT' && !opts.absolute ? `Deposit ${c.date(t.at)} · ${tenderLabel(t)}` : tenderLabel(t), amount < 0 ? c.neg(amount) : c.money(amount)));
    if (t.tenderedMinor !== null && t.changeMinor !== null && t.changeMinor > 0) rows.push(amountRow(`Tendered ${c.money(t.tenderedMinor)} · Change`, c.money(t.changeMinor), 't-incl'));
    if (t.roundingMinor) rows.push(amountRow('Cash rounding', t.roundingMinor < 0 ? c.neg(t.roundingMinor) : c.money(t.roundingMinor), 't-incl'));
  }
  return rows;
}

function taxSummary(c: Ctx, codes: readonly PrintTaxCode[]): string {
  if (!codes.length) return '';
  const label = (t: PrintTaxCode) => (t.taxClass === 'EXEMPT' ? t.name : `${t.name} ${c.rate(t.rateMilliPct)}`);
  if (c.thermal) {
    const rows = codes.map((t) => `<tr><td class="code">${e(t.code)}</td><td>${e(label(t))}</td><td class="amt num">${e(c.money(t.taxMinor))}</td></tr>`).join('');
    return `<section class="sec"><h2>Tax summary</h2><table class="taxsum">${rows}</table></section>`;
  }
  const rows = codes
    .map((t) => `<tr><td class="code">${e(t.code)}</td><td>${e(label(t))}</td><td class="amt num">${e(c.money(t.netMinor))}</td><td class="amt num">${e(c.money(t.taxMinor))}</td></tr>`)
    .join('');
  return `<section class="sec tax-sec"><h2>Tax summary</h2><table class="taxsum"><thead><tr><th class="code">Code</th><th>Rate</th><th class="amt">Net</th><th class="amt">Tax</th></tr></thead><tbody>${rows}</tbody></table></section>`;
}

function footerBlock(c: Ctx, qrUrl: string | null, note: string | null): string {
  const st = c.d.settings;
  const parts: string[] = [];
  if (nonEmpty(note)) parts.push(`<div class="note">${paragraphs(note)}</div>`);
  if (nonEmpty(st.refundPolicyText)) parts.push(`<div class="policy">${paragraphs(st.refundPolicyText)}</div>`);
  let qr = '';
  if (qrUrl && st.showQrCode) {
    try {
      qr = qrCode(qrUrl, { sizeMm: c.thermal ? 30 : 21 }).html;
    } catch {
      qr = '';
    }
  }
  const footer = nonEmpty(st.receiptFooter) ? `<div class="foot-text">${e(st.receiptFooter)}</div>` : '';
  if (c.thermal) {
    const track = qr ? `<div class="track">${qr}<div>Track your repair</div></div>` : '';
    const body = [...parts, footer, track].filter(Boolean);
    return body.length ? `<hr class="rule"><footer class="footer">${body.join('')}</footer>` : '';
  }
  const body = [...parts, footer].filter(Boolean).join('');
  if (!body && !qr) return '';
  return `<footer class="footer${qr ? ' has-qr' : ''}"><div class="foot-main">${body}</div>${qr ? `<div class="foot-qr">${qr}<div class="qr-cap">Track your repair</div></div>` : ''}</footer>`;
}

function shell(c: Ctx, body: string, watermark: string | null): string {
  const wm = watermark ? `<div class="watermark" aria-hidden="true">${e(watermark)}</div>` : '';
  return c.thermal ? `<div class="roll">${wm}<div class="content">${body}</div></div>` : `<div class="sheet">${wm}<div class="content">${body}</div></div>`;
}

// ------------------------------------------------------------------------------------------------ invoice

type InvLine = InvoicePrintData['lines'][number];

function warrantyText(c: Ctx, l: { warrantyDays: number | null; warrantyEndsOn: string | null }): string | null {
  if (!l.warrantyDays || l.warrantyDays <= 0) return null;
  return l.warrantyEndsOn ? `Warranty ${l.warrantyDays} days, until ${c.localDate(l.warrantyEndsOn)}` : `Warranty ${l.warrantyDays} days`;
}

/** GB full VAT invoice: net per unit = line net ÷ quantity, display-rounded (PR1.2). */
const netPerUnit = (l: InvLine) => Math.round(l.netMinor / Math.max(1, l.quantity));

function invoiceLinesThermal(c: Ctx, d: InvoicePrintData): string {
  const rows = d.lines
    .map((l) => {
      const desc = `${l.isIncludedPart ? '↳ ' : ''}${l.description}`;
      const w = warrantyText(c, l);
      const disc = l.discountMinor ? ` · ${c.neg(-l.discountMinor)}` : '';
      return `<tr class="ln"><td colspan="2" class="desc">${e(desc)}${l.ticketNumberLabel ? ` <span class="small">${e(l.ticketNumberLabel)}</span>` : ''}</td></tr>
<tr class="ln2"><td class="qty num">${e(l.quantity)} × ${e(c.money(l.unitPriceMinor))}${e(disc)}</td><td class="amt num">${e(c.money(l.totalMinor))} ${e(l.taxCode)}</td></tr>${w ? `<tr class="ln3"><td colspan="2" class="small">${e(w)}</td></tr>` : ''}`;
    })
    .join('');
  return `<table class="lines">${rows}</table>`;
}

function invoiceLinesPage(c: Ctx, d: InvoicePrintData): string {
  const vatCols = d.shop.country === 'GB' && nonEmpty(d.shop.vatNumber);
  const head = `<thead><tr><th class="desc">Description</th><th class="qty">Qty</th><th class="unit">Unit price</th><th class="disc">Discount</th>${vatCols ? '<th class="unit">Net excl. VAT</th><th class="rate">VAT rate</th>' : ''}<th class="code">Tax</th><th class="amt">Line total</th></tr></thead>`;
  const rows = d.lines
    .map((l) => {
      const w = warrantyText(c, l);
      const detail = [l.ticketNumberLabel, l.sku, w].filter(nonEmpty).map(e).join(' · ');
      return `<tr><td class="desc">${l.isIncludedPart ? '↳ ' : ''}${e(l.description)}${detail ? `<div class="small">${detail}</div>` : ''}</td><td class="qty num">${e(l.quantity)}</td><td class="unit num">${e(c.money(l.unitPriceMinor))}</td><td class="disc num">${l.discountMinor ? e(c.neg(-l.discountMinor)) : ''}</td>${vatCols ? `<td class="unit num">${e(c.money(netPerUnit(l)))}</td><td class="rate num">${e(c.rate(l.rateMilliPct))}</td>` : ''}<td class="code">${e(l.taxCode)}</td><td class="amt num">${e(c.money(l.totalMinor))}</td></tr>`;
    })
    .join('');
  return `<table class="lines">${head}<tbody>${rows}</tbody></table>`;
}

function invoiceTotals(c: Ctx, d: InvoicePrintData): string {
  const t = d.totals;
  const rows: string[] = [amountRow('Subtotal', c.money(t.grossSubtotalMinor), 't-sub')];
  if (t.discountTotalMinor) {
    rows.push(amountRow('Discount', c.neg(-t.discountTotalMinor)));
    if (t.orderDiscountMinor && t.orderDiscountPercentBp) rows.push(amountRow(`incl. order discount ${t.orderDiscountPercentBp / 100}%`, '', 't-incl'));
  }
  // M1: exclusive prices add each tax row (PK: GST and services tax as separate rows); inclusive prints "Includes …".
  if (!t.pricesIncludeTax) for (const r of t.taxLines) rows.push(amountRow(`${r.name} ${c.rate(r.rateMilliPct)}`, c.money(r.taxMinor)));
  rows.push(amountRow('Total', c.money(t.totalMinor), 't-total'));
  if (t.pricesIncludeTax) for (const r of t.taxLines) rows.push(amountRow(`Includes ${r.name} ${c.rate(r.rateMilliPct)}`, c.money(r.taxMinor), 't-incl'));
  rows.push(...tenderRows(c, d.tenders.filter((x) => x.kind !== 'DEPOSIT')));
  if (d.depositsAppliedMinor) {
    const deps = d.tenders.filter((x) => x.kind === 'DEPOSIT');
    if (deps.length) for (const x of deps) rows.push(amountRow(`Deposit ${c.date(x.at)}`, c.neg(-x.amountMinor)));
    else rows.push(amountRow('Deposits', c.neg(-d.depositsAppliedMinor)));
  }
  if (d.void) rows.push(amountRow('VOID', '', 't-due'));
  else if (d.balanceDueMinor > 0) rows.push(amountRow('Balance due', c.money(d.balanceDueMinor), 't-due'));
  else rows.push(amountRow('PAID', '', 't-due'));
  return `<table class="totals">${rows.join('')}</table>`;
}

function invoiceBody(c: Ctx, d: InvoicePrintData): string {
  const meta = metaRows(c, [['Date', c.dateTime(d.issuedAt)], ...served(c)]);
  const tickets = d.tickets.map((t) => `${t.numberLabel} · ${t.deviceLabel}${t.identifierLast4 ? ` · ${t.identifierLast4}` : ''}`);
  const voidNote = d.void ? `<p class="void-note">Voided ${e(c.dateTime(d.void.at))} · ${e(PRINT_VOID_REASON_LABELS[d.void.reason] ?? d.void.reason)}</p>` : '';
  if (c.thermal) {
    const tk = tickets.length ? `<section class="sec"><h2>${tickets.length === 1 ? 'Ticket' : 'Tickets'}</h2>${tickets.map((t) => `<div>${e(t)}</div>`).join('')}</section>` : '';
    return `${header(c, d.numberDisplay, d.barcodeValue)}${voidNote}<hr class="rule">${meta}${billToBlock(c, d.billTo)}${tk}<hr class="rule">${invoiceLinesThermal(c, d)}<div class="keep">${invoiceTotals(c, d)}${taxSummary(c, d.taxCodes)}</div>${footerBlock(c, d.qrUrl, d.note)}`;
  }
  const tk = tickets.length ? `<div class="card"><h2>${tickets.length === 1 ? 'Ticket' : 'Tickets'}</h2>${tickets.map((t) => `<div>${e(t)}</div>`).join('')}</div>` : '';
  return `${header(c, d.numberDisplay, d.barcodeValue)}${voidNote}<div class="cards">${billToBlock(c, d.billTo)}${tk}<div class="card">${meta}</div></div>${invoiceLinesPage(c, d)}<div class="keep below">${taxSummary(c, d.taxCodes)}${invoiceTotals(c, d)}</div>${footerBlock(c, d.qrUrl, d.note)}`;
}

// ------------------------------------------------------------------------------------------------ credit note

function creditNoteBody(c: Ctx, d: CreditNotePrintData): string {
  const forInvoice = d.invoice ? `<p class="for">for invoice ${e(d.invoice.numberDisplay)} of ${e(c.localDate(d.invoice.businessDate))}</p>` : '';
  const number = c.thermal ? d.numberDisplay : null;
  const meta = metaRows(c, [['Date', c.dateTime(d.issuedAt)], ...served(c), ['Reason', PRINT_REFUND_REASON_LABELS[d.reason] ?? d.reason]]);
  const lines = c.thermal
    ? `<table class="lines">${d.lines
        .map(
          (l) =>
            `<tr class="ln"><td colspan="2" class="desc">${e(l.description)}</td></tr><tr class="ln2"><td class="qty num">${l.quantity ? `${e(l.quantity)} × · ` : ''}net ${e(c.money(l.netMinor))} · tax ${e(c.money(l.taxMinor))}</td><td class="amt num">${e(c.money(l.totalMinor))} ${e(l.taxCode)}</td></tr>`,
        )
        .join('')}</table>`
    : `<table class="lines"><thead><tr><th class="desc">Description</th><th class="qty">Qty</th><th class="rate">Rate</th><th class="unit">Net</th><th class="unit">Tax</th><th class="code">Tax</th><th class="amt">Total</th></tr></thead><tbody>${d.lines
        .map(
          (l) =>
            `<tr><td class="desc">${e(l.description)}</td><td class="qty num">${l.quantity ? e(l.quantity) : '—'}</td><td class="rate num">${e(c.rate(l.rateMilliPct))}</td><td class="unit num">${e(c.money(l.netMinor))}</td><td class="unit num">${e(c.money(l.taxMinor))}</td><td class="code">${e(l.taxCode)}</td><td class="amt num">${e(c.money(l.totalMinor))}</td></tr>`,
        )
        .join('')}</tbody></table>`;
  const totals = [amountRow('Net', c.money(d.netMinor), 't-sub'), amountRow('Tax', c.money(d.taxMinor)), amountRow('Total credited', c.money(d.totalMinor), 't-total')];
  const money = tenderRows(c, d.tenders, { absolute: true });
  if (money.length) totals.push(amountRow('Money back', '', 't-sub'), ...money);
  if (d.balanceReducedMinor) totals.push(amountRow('Balance due reduced by', c.money(d.balanceReducedMinor)));
  const totalsHtml = `<table class="totals">${totals.join('')}</table>`;
  if (c.thermal) return `${header(c, number, d.barcodeValue)}${forInvoice}<hr class="rule">${meta}${billToBlock(c, d.billTo)}<hr class="rule">${lines}<div class="keep">${totalsHtml}${taxSummary(c, d.taxCodes)}</div>${footerBlock(c, null, null)}`;
  return `${header(c, null, d.barcodeValue)}${forInvoice}<div class="cards two">${billToBlock(c, d.billTo)}<div class="card">${meta}</div></div>${lines}<div class="keep below">${taxSummary(c, d.taxCodes)}${totalsHtml}</div>${footerBlock(c, null, null)}`;
}

// ------------------------------------------------------------------------------------------------ deposit / payment

function depositBody(c: Ctx, d: DepositReceiptPrintData): string {
  const meta = metaRows(c, [
    ['Date', c.dateTime(d.tender.at)],
    ['Ticket', `${d.ticket.numberLabel} · ${d.ticket.deviceLabel}`],
    ...(nonEmpty(d.customerName) ? ([['Customer', d.customerName]] as [string, string][]) : []),
    ...served(c),
  ]);
  const rows = [amountRow('Deposit', c.money(d.tender.amountMinor), 't-total'), ...tenderRows(c, [{ ...d.tender, kind: 'SALE' }]), amountRow('Deposits to date', c.money(d.depositsToDateMinor), 't-sub')];
  if (d.quoteTotalMinor !== null) rows.push(amountRow('Quote total', c.money(d.quoteTotalMinor)));
  const body = `<table class="totals">${rows.join('')}</table><p class="deposit-note">The deposit is taken off the final bill.</p>`;
  if (c.thermal) return `${header(c, d.ticket.numberLabel, null)}<hr class="rule">${meta}<hr class="rule">${body}${footerBlock(c, null, null)}`;
  return `${header(c, d.ticket.numberLabel, null)}<div class="cards one"><div class="card">${meta}</div></div><div class="keep below solo">${body}</div>${footerBlock(c, null, null)}`;
}

function paymentBody(c: Ctx, d: PaymentReceiptPrintData): string {
  const at = d.tenders[0]?.at ?? d.generatedAt;
  const meta = metaRows(c, [['Date', c.dateTime(at)], ['Invoice', d.invoice.numberDisplay], ['Invoice total', c.money(d.invoice.totalMinor)], ...served(c)]);
  const paid = d.tenders.reduce((s, t) => s + t.amountMinor, 0);
  const rows = [amountRow('Amount paid', c.money(paid), 't-total'), ...tenderRows(c, d.tenders)];
  rows.push(d.balanceDueMinor > 0 ? amountRow('Balance due', c.money(d.balanceDueMinor), 't-due') : amountRow(`Balance due ${c.money(0)} · PAID`, '', 't-due'));
  const totals = `<table class="totals">${rows.join('')}</table>`;
  if (c.thermal) return `${header(c, d.invoice.numberDisplay, d.invoice.numberDisplay)}<hr class="rule">${meta}${billToBlock(c, d.billTo)}<hr class="rule">${totals}${footerBlock(c, null, null)}`;
  return `${header(c, d.invoice.numberDisplay, d.invoice.numberDisplay)}<div class="cards two">${billToBlock(c, d.billTo)}<div class="card">${meta}</div></div><div class="keep below solo">${totals}</div>${footerBlock(c, null, null)}`;
}

// ------------------------------------------------------------------------------------------------ Z / X report

function durationText(fromIso: string, toIso: string): string {
  const mins = Math.max(0, Math.round((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 60_000));
  const h = Math.floor(mins / 60);
  return h ? `${h} h ${mins % 60} min` : `${mins} min`;
}

function zBody(c: Ctx, d: ZReportPrintData): string {
  const r = d.report;
  const sec = (title: string, rows: string[]) => `<section class="sec zsec"><h2>${e(title)}</h2><table class="totals">${rows.join('')}</table></section>`;
  const ct = (n: { count: number; totalMinor: number }) => `${n.count} · ${c.money(n.totalMinor)}`;
  const session = [
    amountRow('Register', d.registerName),
    amountRow('Session', `#${d.sessionNumber}`),
    amountRow('Opened', `${d.openedByName} · ${c.dateTime(d.openedAt)}`),
    amountRow('Closed', d.closedAt ? `${d.closedByName ?? ''} · ${c.dateTime(d.closedAt)}` : 'Not closed'),
    amountRow('Duration', durationText(d.openedAt, d.closedAt ?? d.generatedAt)),
  ];
  const sales = [
    amountRow('Invoices issued', ct(r.sales.invoices)),
    amountRow('Voids', ct(r.sales.voids)),
    amountRow('Refunds', ct(r.sales.refunds)),
    amountRow('Net sales', c.money(r.sales.netSalesMinor), 't-total'),
    amountRow('Discounts given', c.money(r.sales.discountsMinor)),
    amountRow('Deposits taken', c.money(r.sales.depositsTakenMinor)),
    amountRow('Deposits returned', c.money(r.sales.depositsReturnedMinor)),
    ...r.sales.taxRows.map((t) => amountRow(`${t.name} ${c.rate(t.rateMilliPct)} · net ${c.money(t.netMinor)}`, c.money(t.taxMinor))),
  ];
  const tenders = r.tenders.map((t) => amountRow(`${t.label} · taken ${c.money(t.takenMinor)} · refunded ${c.money(t.refundedMinor)}${t.voidedMinor ? ` · voided ${c.money(t.voidedMinor)}` : ''}`, c.money(t.netMinor)));
  if (r.card.terminalTotalMinor !== null) {
    const diff = r.card.differenceMinor ?? 0;
    tenders.push(amountRow(`Terminal ${c.money(r.card.terminalTotalMinor)} · recorded ${c.money(r.card.recordedMinor)} · difference`, diff > 0 ? `+${c.money(diff)}` : diff < 0 ? c.neg(diff) : c.money(0)));
  }
  const dr = r.drawer;
  const cash: string[] = [
    amountRow('Opening float', c.money(dr.openingFloatMinor)),
    ...(dr.openingVarianceMinor ? [amountRow('Opening variance vs last close', dr.openingVarianceMinor < 0 ? c.neg(dr.openingVarianceMinor) : `+${c.money(dr.openingVarianceMinor)}`, 't-incl')] : []),
    amountRow('Cash sales', c.money(dr.cashSalesMinor)),
    amountRow('Cash deposits', c.money(dr.cashDepositsMinor)),
    amountRow('Cash refunds', c.neg(-dr.cashRefundsMinor)),
    ...(dr.cashVoidsMinor ? [amountRow('Cash given back (voids)', c.neg(-dr.cashVoidsMinor))] : []),
    amountRow('Cash rounding', c.money(dr.cashRoundingMinor)),
    ...d.cashMovements.map((m) => amountRow(`${m.kind === 'PAY_IN' ? 'Pay in' : 'Pay out'} · ${m.reasonLabel} · ${c.dateTime(m.at)}`, m.kind === 'PAY_IN' ? c.money(m.amountMinor) : c.neg(-m.amountMinor))),
    amountRow('Expected', c.money(dr.expectedMinor), 't-total'),
  ];
  if (dr.countedMinor !== null) {
    const os = dr.overShortMinor ?? 0;
    cash.push(amountRow('Counted', c.money(dr.countedMinor)), amountRow('Over / short', os > 0 ? `+${c.money(os)}` : os < 0 ? c.neg(os) : c.money(0), 't-due'));
    if (dr.leftInDrawerMinor !== null) cash.push(amountRow('Left in drawer', c.money(dr.leftInDrawerMinor)));
    if (dr.removedMinor !== null) cash.push(amountRow('Removed', c.money(dr.removedMinor)));
  }
  const owed = [amountRow('Invoices with a balance due', ct(r.owed))];
  const note = nonEmpty(d.closeNote) ? `<section class="sec"><h2>Close note</h2><div class="note">${paragraphs(d.closeNote)}</div></section>` : '';
  const signoff = c.thermal ? '' : '<div class="signoff"><span>Counted by ____________________</span><span>Checked by ____________________</span></div>';
  const blocks = `${sec('Session', session)}${sec('Sales', sales)}${sec('Tenders', tenders.length ? tenders : [amountRow('No payments', '')])}${sec('Cash drawer', cash)}${sec('Owed', owed)}${note}${signoff}`;
  return `${header(c, `${d.registerName} · #${d.sessionNumber}`, null)}${c.thermal ? '<hr class="rule">' : ''}<div class="zblocks">${blocks}</div>`;
}

// ------------------------------------------------------------------------------------------------ CSS

const COMMON_CSS = `
.content{position:relative;z-index:1}
.watermark{position:fixed;top:40%;left:0;right:0;text-align:center;font-weight:800;letter-spacing:.12em;color:rgba(0,0,0,.12);transform:rotate(-24deg);pointer-events:none;z-index:0}
.copy{display:inline-block;font-weight:800;letter-spacing:.2em;border:1pt solid #000;padding:0 2mm;margin:.6mm 0}
.doc-no{font-weight:800;line-height:1.1;overflow-wrap:anywhere}
.small{font-size:7.4pt;color:#333}
.kv{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:2.5mm;row-gap:.4mm}
.kv dd{font-weight:600;overflow-wrap:break-word;min-width:0}
.amt{text-align:right;white-space:nowrap}
.code{width:7mm;text-align:center;font-weight:700}
.totals td{padding:.35mm 0;vertical-align:top}
.t-label{padding-right:3mm!important}
.t-total td{font-weight:800;border-top:1pt solid #000;padding-top:.8mm!important}
.t-incl td{font-size:7.8pt;color:#333}
.t-due td{font-weight:800}
.t-sub td{padding-top:1.2mm!important}
.keep{break-inside:avoid}
.void-note{font-weight:700;margin-top:1mm}
.for{margin-top:1mm;font-weight:600}
.bt-name{font-weight:700}
.addr{white-space:pre-line}
.deposit-note{margin-top:1.5mm;font-style:italic}
.policy,.note{margin-top:1.2mm;font-size:7.6pt}
.policy p,.note p{margin-bottom:.6mm}
.qr svg{display:block;width:100%;height:100%}
.qr-cap{font-size:6.8pt;font-weight:700;text-align:center}
`;

const THERMAL_CSS = `
body{font-size:8.6pt;line-height:1.3}
.roll{width:80mm;padding:3mm 4mm 6mm;position:relative}
@media screen{html{background:#e6e8ec}.roll{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}}
.c{text-align:center}
.logo{display:block;max-height:14mm;max-width:40mm;margin:0 auto 1.5mm}
.shop-name{font-size:12.5pt;font-weight:800;line-height:1.15;overflow-wrap:anywhere}
.shop-lines{font-size:8pt;margin-top:.8mm;overflow-wrap:anywhere}
.taxid{font-size:8pt;font-weight:700;margin-top:.6mm}
.rule{border:0;border-top:.8pt dashed #000;margin:2mm 0}
.rule.solid{border-top-style:solid;border-top-width:1.2pt}
.doc-title{font-size:9pt;font-weight:800;text-transform:uppercase;letter-spacing:.08em}
.doc-no{font-size:16pt;margin:.6mm 0 1.2mm}
h2{font-size:7.8pt;font-weight:800;text-transform:uppercase;letter-spacing:.08em;margin-bottom:.6mm}
.sec{margin-top:1.6mm}
.kv dd{text-align:right}
.lines td{vertical-align:top}
.lines .desc{overflow-wrap:anywhere;padding-top:.8mm}
.lines .qty{white-space:nowrap}
.watermark{font-size:44pt}
.taxsum td{padding:.2mm 0}
.footer{text-align:center;font-size:8pt}
.foot-text{font-weight:700;margin-top:1.2mm}
.track{margin-top:2mm;font-size:7.8pt;font-weight:700}
.track .qr{margin:0 auto 1mm}
`;

const PAGE_CSS = `
body{font-size:9pt;line-height:1.3}
.sheet{padding:11mm 13mm 10mm;position:relative}
@media screen{html{background:#e6e8ec}.sheet{background:#fff;margin:24px auto;box-shadow:0 1px 4px rgba(0,0,0,.18)}.paper-a4 .sheet{width:210mm;min-height:297mm}.paper-letter .sheet{width:215.9mm;min-height:279.4mm}}
.hdr{display:flex;justify-content:space-between;align-items:flex-start;gap:10mm;padding-bottom:3.5mm;border-bottom:1.6pt solid #000}
.shop{min-width:0;flex:1}
.logo{display:block;max-height:16mm;max-width:45mm;margin-bottom:2.5mm}
.shop-name{font-size:16pt;font-weight:700;line-height:1.15;margin-bottom:1.5mm;overflow-wrap:anywhere}
.shop-lines{color:#333;overflow-wrap:anywhere}
.taxid{margin-top:1.2mm;font-size:8.5pt;font-weight:600}
.doc{width:72mm;flex:none;text-align:right}
.doc-title{font-size:10pt;font-weight:800;text-transform:uppercase;letter-spacing:.08em}
.doc-no{font-size:19pt;margin:.6mm 0 1.2mm}
.watermark{font-size:120pt}
h2{font-size:7.5pt;font-weight:700;text-transform:uppercase;letter-spacing:.09em;color:#222;margin-bottom:1.2mm}
.cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4mm;margin-top:4mm}
.cards.two{grid-template-columns:repeat(2,minmax(0,1fr))}
.cards.one{grid-template-columns:minmax(0,1fr)}
.card{border:.75pt solid #000;border-radius:1.5mm;padding:2mm 3mm;min-width:0;overflow-wrap:anywhere}
.lines{margin-top:5mm;table-layout:fixed}
.lines thead{display:table-header-group}
.lines th{font-size:7.3pt;font-weight:700;text-transform:uppercase;letter-spacing:.05em;text-align:left;border-bottom:1pt solid #000;padding:1mm 1.5mm 1mm 0}
.lines td{padding:1.1mm 1.5mm 1.1mm 0;border-bottom:.5pt solid #bbb;vertical-align:top}
.lines tr{break-inside:avoid}
.lines .desc{overflow-wrap:anywhere}
.lines .qty{width:11mm;text-align:right}
.lines .unit{width:23mm;text-align:right;white-space:nowrap}
.lines .disc{width:20mm;text-align:right;white-space:nowrap}
.lines .rate{width:16mm;text-align:right}
.lines .amt{width:25mm}
.lines th.qty,.lines th.unit,.lines th.disc,.lines th.rate,.lines th.amt{text-align:right}
.below{display:grid;grid-template-columns:minmax(0,1fr) 78mm;gap:8mm;margin-top:4mm;align-items:start}
.below.solo{grid-template-columns:minmax(0,1fr) 90mm}
.below.solo .totals{grid-column:2}
.tax-sec{margin-top:0}
.taxsum th{font-size:7.3pt;font-weight:700;text-transform:uppercase;text-align:left;border-bottom:1pt solid #000;padding:.6mm 1mm .6mm 0}
.taxsum td{padding:.6mm 1mm .6mm 0;border-bottom:.5pt solid #ccc}
.taxsum th.amt{text-align:right}
.totals .t-total td{font-size:11pt}
.zblocks{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:4mm 8mm;margin-top:4mm}
.zsec{margin-top:0;break-inside:avoid}
.signoff{grid-column:1/-1;display:flex;justify-content:space-between;margin-top:10mm;font-weight:600}
.footer{margin-top:5mm;padding-top:2mm;border-top:.5pt solid #999;font-size:8pt;color:#222;display:flex;gap:6mm;justify-content:space-between;align-items:flex-end;break-inside:avoid}
.foot-main{flex:1;min-width:0}
.foot-text{margin-top:1mm;text-align:center}
.foot-qr{flex:none}
`;

// ------------------------------------------------------------------------------------------------ entry points

function render(d: Doc, o: RenderSalesOptions, body: (c: Ctx) => string, watermark: string | null, docName: string): string {
  const length = o.thermalLengthMm;
  if (length !== undefined && (!Number.isFinite(length) || length < 50 || length > 3000)) throw new Error('thermalLengthMm must be 50..3000');
  const c = ctx(d, o);
  return htmlDocument({
    title: `${docName} – ${d.shop.name}`,
    lang: langOf(d.shop.locale),
    paper: o.paper,
    css: COMMON_CSS + (c.thermal ? THERMAL_CSS : PAGE_CSS),
    body: shell(c, body(c), watermark),
    pageSize: c.thermal && length !== undefined ? `80mm ${Math.ceil(length)}mm` : undefined,
  });
}

/** PR1: invoice / receipt (title by market from the data, "COPY" on reprints, "VOID" watermark on voids). */
export function renderInvoice(d: InvoicePrintData, o: RenderSalesOptions): string {
  return render(d, o, (c) => invoiceBody(c, d), d.void ? 'VOID' : null, `${d.title} ${d.numberDisplay}`);
}

/** PR2.3: "Credit note CN-00007" (full page) / "Refund receipt" + number (thermal); deposit refunds have no number. */
export function renderCreditNote(d: CreditNotePrintData, o: RenderSalesOptions): string {
  return render(d, o, (c) => creditNoteBody(c, d), null, d.numberDisplay ? `${d.title.includes(d.numberDisplay) ? d.title : `${d.title} ${d.numberDisplay}`}` : d.title);
}

/** PR2.1 / R5: "Deposit receipt — not a tax invoice" in every market. */
export function renderDepositReceipt(d: DepositReceiptPrintData, o: RenderSalesOptions): string {
  return render(d, o, (c) => depositBody(c, d), null, `${d.title} ${d.ticket.numberLabel}`);
}

/** PR2.2: a later payment on an invoice: invoice number + barcode, amount, tender, change, balance left. */
export function renderPaymentReceipt(d: PaymentReceiptPrintData, o: RenderSalesOptions): string {
  return render(d, o, (c) => paymentBody(c, d), null, `${d.title} ${d.invoice.numberDisplay}`);
}

/** RG4 Z-report (stored at close) or the live X-report (`live`, G29); full page adds the sign-off line. Internal: no customer footer. */
export function renderZReport(d: ZReportPrintData, o: RenderSalesOptions): string {
  return render(d, o, (c) => zBody(c, d), null, `${d.title} ${d.registerName} #${d.sessionNumber}`);
}

/** Any sales document by its `document` discriminator. */
export function renderSalesDocument(d: SalesPrintData, o: RenderSalesOptions): string {
  switch (d.document) {
    case 'invoice':
      return renderInvoice(d, o);
    case 'credit_note':
      return renderCreditNote(d, o);
    case 'deposit_receipt':
      return renderDepositReceipt(d, o);
    case 'payment_receipt':
      return renderPaymentReceipt(d, o);
    case 'z_report':
      return renderZReport(d, o);
  }
}

/** `@page` paper for a print setting: THERMAL_80 → roll; FULL_PAGE → A4 or Letter by the shop's paper size (B19). */
export function salesReceiptPaper(paper: 'THERMAL_80' | 'FULL_PAGE', paperSize: 'A4' | 'LETTER'): ReceiptPaper {
  if (paper === 'THERMAL_80') return 'thermal-80mm';
  return paperSize === 'LETTER' ? 'letter' : 'a4';
}

