import type { CreditNotePrintData, DepositReceiptPrintData, InvoicePrintData, PaymentReceiptPrintData } from '@repairos/contracts';
import { emailLayout, escapeHtml, type RenderedEmail, subjectSafe } from './templates';

/**
 * Sprint 5 receipt emails (story §8 PR3, E31, screen spec §13.5): the full-page content of the invoice / credit note /
 * deposit / payment receipt inside the shared email layout (560 wide, inline styles only, every value escaped). The
 * input is the API's full-page print model, so the email says exactly what the printed invoice says (title by market,
 * tax codes, bill-to snapshot R4). Transactional: no PDF, no tracking pixel, no login link, no unsubscribe footer.
 *
 * Subjects: "{Shop}: receipt INV-00042", "{Shop}: credit note CN-00007", "{Shop}: deposit receipt for T-1042",
 * "{Shop}: payment receipt for INV-00042" (shop name made subject-safe, L4).
 */

const GREY = '#5b6475';
const LINE = '#e3e6eb';
const MINUS = '\u2212';

/** Display digits per currency (PKR whole rupees, docs/MARKETS.md); same rule as @repairos/print `formatMoney`. */
const DISPLAY_DIGITS: Record<string, number> = { PKR: 0 };

export function receiptMoney(minor: number, currency: string, locale: string): string {
  const digits = DISPLAY_DIGITS[currency.toUpperCase()];
  const major = minor / 100;
  const value = digits === undefined ? major : (Math.sign(major) * Math.round(Math.abs(major) * 10 ** digits)) / 10 ** digits;
  const s = new Intl.NumberFormat(locale, { style: 'currency', currency, ...(digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits }) }).format(value);
  return s.replace(/^-/, MINUS);
}

const rate = (milliPct: number, locale: string) =>
  new Intl.NumberFormat(locale, { style: 'percent', minimumFractionDigits: 0, maximumFractionDigits: 3 }).format(milliPct / 100_000);

type AnyDoc = InvoicePrintData | CreditNotePrintData | DepositReceiptPrintData | PaymentReceiptPrintData;
type Tender = InvoicePrintData['tenders'][number];

interface Fmt {
  money: (m: number) => string;
  neg: (m: number) => string;
  dateTime: (iso: string) => string;
  date: (iso: string) => string;
  localDate: (ymd: string) => string;
  rate: (m: number) => string;
}

function fmt(d: AnyDoc): Fmt {
  const { currency, locale, timezone } = d.shop;
  const money = (m: number) => receiptMoney(m, currency, locale);
  const dt = new Intl.DateTimeFormat(locale, { timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const dd = new Intl.DateTimeFormat(locale, { timeZone: timezone, day: '2-digit', month: '2-digit', year: 'numeric' });
  const du = new Intl.DateTimeFormat(locale, { timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric' });
  return {
    money,
    neg: (m) => (m === 0 ? money(0) : `${MINUS}${money(Math.abs(m))}`),
    dateTime: (iso) => dt.format(new Date(iso)),
    date: (iso) => dd.format(new Date(iso)),
    localDate: (ymd) => du.format(new Date(`${ymd}T12:00:00Z`)),
    rate: (m) => rate(m, locale),
  };
}

const e = escapeHtml;
const nonEmpty = (v: string | null | undefined): v is string => typeof v === 'string' && v.trim() !== '';

/** Escaped multi-line text → <br>. */
const lines = (v: string) => e(v).replace(/\n/g, '<br>');

/** Builds HTML and the text alternative side by side. */
class Out {
  html: string[] = [];
  text: string[] = [];
  h(html: string, text?: string | null) {
    this.html.push(html);
    if (text !== undefined && text !== null) this.text.push(text);
  }
}

function shopHeader(o: Out, d: AnyDoc) {
  const s = d.shop;
  const tax = nonEmpty(s.vatNumber) ? `VAT No. ${s.vatNumber}` : [nonEmpty(s.ntn) ? `NTN ${s.ntn}` : null, nonEmpty(s.strn) ? `STRN ${s.strn}` : null].filter(Boolean).join(' · ') || null;
  const contact = [...s.addressLines.filter(nonEmpty), ...(nonEmpty(s.phone) ? [s.phone] : [])];
  o.h(
    `<p style="margin:0 0 4px 0;color:${GREY};font-size:13px;line-height:1.4;">${contact.map(e).join('<br>')}${tax ? `<br><strong style="color:#1d2433;">${e(tax)}</strong>` : ''}</p>`,
    [d.shop.name, ...contact, ...(tax ? [tax] : [])].join('\n'),
  );
}

function titleBlock(o: Out, d: AnyDoc, number: string | null, f: Fmt, at: string) {
  const copy = d.copy ? ' <span style="font-size:12px;border:1px solid #1d2433;padding:1px 6px;letter-spacing:2px;">COPY</span>' : '';
  o.h(
    `<p style="margin:16px 0 0 0;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${GREY};">${e(d.title)}${copy}</p>` +
      (number ? `<p style="margin:2px 0 0 0;font-size:24px;font-weight:800;">${e(number)}</p>` : '') +
      `<p style="margin:4px 0 0 0;font-size:13px;color:${GREY};">${e(f.dateTime(at))} · Served by ${e(d.cashierFirstName)} · ${e(d.registerName)}</p>`,
    ['', `${d.title}${d.copy ? ' (COPY)' : ''}${number ? ` ${number}` : ''}`, `${f.dateTime(at)} · Served by ${d.cashierFirstName} · ${d.registerName}`].join('\n'),
  );
}

function billTo(o: Out, b: InvoicePrintData['billTo']) {
  const name = nonEmpty(b.name) ? b.name : b.walkIn ? 'Walk-in customer' : 'Customer';
  const parts = [`<strong>${e(name)}</strong>`];
  const text = [`Bill to: ${name}`];
  if (nonEmpty(b.address)) {
    parts.push(lines(b.address));
    text.push(b.address);
  }
  if (nonEmpty(b.buyerTaxId)) {
    parts.push(`${e(b.buyerTaxIdLabel)}: ${e(b.buyerTaxId)}`);
    text.push(`${b.buyerTaxIdLabel}: ${b.buyerTaxId}`);
  }
  o.h(
    `<p style="margin:16px 0 0 0;font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${GREY};">Bill to</p><p style="margin:2px 0 0 0;font-size:14px;line-height:1.4;">${parts.join('<br>')}</p>`,
    text.join('\n'),
  );
}

const cell = (v: string, align: 'left' | 'right' = 'left', extra = '') =>
  `<td style="padding:6px 4px;border-bottom:1px solid ${LINE};font-size:13px;vertical-align:top;text-align:${align};${align === 'right' ? 'white-space:nowrap;' : ''}${extra}">${v}</td>`;
const head = (v: string, align: 'left' | 'right' = 'left') =>
  `<th style="padding:4px;border-bottom:2px solid #1d2433;font-size:11px;text-transform:uppercase;letter-spacing:.5px;text-align:${align};">${e(v)}</th>`;
const table = (inner: string) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:16px;">${inner}</table>`;

function amountRows(rows: { label: string; value: string; strong?: boolean; muted?: boolean }[]): string {
  return table(
    rows
      .map(
        (r) =>
          `<tr><td style="padding:3px 4px;font-size:${r.strong ? 16 : 14}px;${r.strong ? 'font-weight:700;' : ''}${r.muted ? `color:${GREY};font-size:13px;` : ''}">${e(r.label)}</td><td style="padding:3px 4px;text-align:right;white-space:nowrap;font-size:${r.strong ? 16 : 14}px;${r.strong ? 'font-weight:700;' : ''}${r.muted ? `color:${GREY};font-size:13px;` : ''}">${e(r.value)}</td></tr>`,
      )
      .join(''),
  );
}
const rowsText = (rows: { label: string; value: string }[]) => rows.map((r) => (r.value ? `${r.label}: ${r.value}` : r.label)).join('\n');

function tenderLabel(t: Tender): string {
  const bits = [t.method === 'CARD' && t.cardLast4 ? `${t.label} …${t.cardLast4}` : t.label];
  if (nonEmpty(t.reference)) bits.push(`ref ${t.reference}`);
  return bits.join(' · ');
}

function tenderRows(f: Fmt, tenders: readonly Tender[], absolute = false) {
  const rows: { label: string; value: string; muted?: boolean }[] = [];
  for (const t of tenders) {
    const a = absolute ? Math.abs(t.amountMinor) : t.amountMinor;
    rows.push({ label: tenderLabel(t), value: a < 0 ? f.neg(a) : f.money(a) });
    if (t.tenderedMinor !== null && t.changeMinor) rows.push({ label: `Tendered ${f.money(t.tenderedMinor)} · Change`, value: f.money(t.changeMinor), muted: true });
    if (t.roundingMinor) rows.push({ label: 'Cash rounding', value: t.roundingMinor < 0 ? f.neg(t.roundingMinor) : f.money(t.roundingMinor), muted: true });
  }
  return rows;
}

function taxSummary(o: Out, f: Fmt, codes: InvoicePrintData['taxCodes']) {
  if (!codes.length) return;
  const label = (t: InvoicePrintData['taxCodes'][number]) => (t.taxClass === 'EXEMPT' ? t.name : `${t.name} ${f.rate(t.rateMilliPct)}`);
  o.h(
    table(`<tr>${head('Code')}${head('Rate')}${head('Net', 'right')}${head('Tax', 'right')}</tr>${codes.map((t) => `<tr>${cell(`<strong>${e(t.code)}</strong>`)}${cell(e(label(t)))}${cell(e(f.money(t.netMinor)), 'right')}${cell(e(f.money(t.taxMinor)), 'right')}</tr>`).join('')}`),
    ['', 'Tax summary', ...codes.map((t) => `${t.code} ${label(t)} · net ${f.money(t.netMinor)} · tax ${f.money(t.taxMinor)}`)].join('\n'),
  );
}

function footer(d: AnyDoc, note: string | null): { html: string; text: string } {
  const parts = [note, d.settings.refundPolicyText, d.settings.receiptFooter].filter(nonEmpty);
  return { html: parts.map(lines).join('<br><br>') || `${e(d.shop.name)}`, text: parts.join('\n\n') };
}

function finish(d: AnyDoc, o: Out, subject: string, preheader: string, note: string | null): RenderedEmail {
  const foot = footer(d, note);
  const html = emailLayout({ preheader, bodyHtml: o.html.join('\n'), footerHtml: foot.html, brandText: d.shop.name, lang: d.shop.locale.split('-')[0] || 'en' });
  const text = [...o.text, ...(foot.text ? ['', foot.text] : []), '', `— ${d.shop.name}`].join('\n');
  return { subject, html, text };
}

const shopSubject = (d: AnyDoc) => subjectSafe(d.shop.name, 'Your repair shop');

/** PR3.3 `invoiceEmail`: "{Shop}: receipt INV-00042". */
export function invoiceEmail(d: InvoicePrintData): RenderedEmail {
  const f = fmt(d);
  const o = new Out();
  shopHeader(o, d);
  titleBlock(o, d, d.numberDisplay, f, d.issuedAt);
  if (d.void) o.h(`<p style="margin:8px 0 0 0;font-weight:700;color:#b42318;">VOID</p>`, 'VOID');
  billTo(o, d.billTo);
  if (d.tickets.length) {
    const t = d.tickets.map((x) => `${x.numberLabel} · ${x.deviceLabel}${x.identifierLast4 ? ` · ${x.identifierLast4}` : ''}`);
    o.h(`<p style="margin:8px 0 0 0;font-size:13px;color:${GREY};">${t.map(e).join('<br>')}</p>`, t.join('\n'));
  }
  const vatCols = d.shop.country === 'GB' && nonEmpty(d.shop.vatNumber);
  const lineRows = d.lines
    .map((l) => {
      const w = l.warrantyDays ? (l.warrantyEndsOn ? `Warranty ${l.warrantyDays} days, until ${f.localDate(l.warrantyEndsOn)}` : `Warranty ${l.warrantyDays} days`) : null;
      const detail = [l.ticketNumberLabel, l.sku, w].filter(nonEmpty).map(e).join(' · ');
      const qty = `${l.quantity} × ${e(f.money(l.unitPriceMinor))}${l.discountMinor ? ` · ${e(f.neg(-l.discountMinor))}` : ''}${vatCols ? ` · net ${e(f.money(Math.round(l.netMinor / Math.max(1, l.quantity))))} · VAT ${e(f.rate(l.rateMilliPct))}` : ''}`;
      return `<tr>${cell(`${e(l.description)}<br><span style="color:${GREY};font-size:12px;">${qty}${detail ? `<br>${detail}` : ''}</span>`)}${cell(`<strong>${e(l.taxCode)}</strong>`, 'left', 'width:24px;')}${cell(e(f.money(l.totalMinor)), 'right')}</tr>`;
    })
    .join('');
  o.h(
    table(`<tr>${head('Item')}${head('Tax')}${head('Total', 'right')}</tr>${lineRows}`),
    ['', ...d.lines.map((l) => `${l.description} — ${l.quantity} × ${f.money(l.unitPriceMinor)}${l.discountMinor ? ` (${f.neg(-l.discountMinor)})` : ''} = ${f.money(l.totalMinor)} ${l.taxCode}`)].join('\n'),
  );
  const t = d.totals;
  const rows: { label: string; value: string; strong?: boolean; muted?: boolean }[] = [{ label: 'Subtotal', value: f.money(t.grossSubtotalMinor) }];
  if (t.discountTotalMinor) rows.push({ label: 'Discount', value: f.neg(-t.discountTotalMinor) });
  if (!t.pricesIncludeTax) for (const r of t.taxLines) rows.push({ label: `${r.name} ${f.rate(r.rateMilliPct)}`, value: f.money(r.taxMinor) });
  rows.push({ label: 'Total', value: f.money(t.totalMinor), strong: true });
  if (t.pricesIncludeTax) for (const r of t.taxLines) rows.push({ label: `Includes ${r.name} ${f.rate(r.rateMilliPct)}`, value: f.money(r.taxMinor), muted: true });
  rows.push(...tenderRows(f, d.tenders.filter((x) => x.kind !== 'DEPOSIT')));
  for (const x of d.tenders.filter((y) => y.kind === 'DEPOSIT')) rows.push({ label: `Deposit ${f.date(x.at)}`, value: f.neg(-x.amountMinor) });
  if (d.void) rows.push({ label: 'VOID', value: '', strong: true });
  else rows.push(d.balanceDueMinor > 0 ? { label: 'Balance due', value: f.money(d.balanceDueMinor), strong: true } : { label: 'PAID', value: '', strong: true });
  o.h(amountRows(rows), ['', rowsText(rows)].join('\n'));
  taxSummary(o, f, d.taxCodes);
  return finish(d, o, `${shopSubject(d)}: receipt ${d.numberDisplay}`, `Your receipt ${d.numberDisplay} from ${d.shop.name}`, d.note);
}

/** `creditNoteEmail`: "{Shop}: credit note CN-00007" (deposit refunds have no number: "refund receipt"). */
export function creditNoteEmail(d: CreditNotePrintData): RenderedEmail {
  const f = fmt(d);
  const o = new Out();
  shopHeader(o, d);
  titleBlock(o, d, d.title.includes(d.numberDisplay ?? '\u0000') ? null : d.numberDisplay, f, d.issuedAt);
  if (d.invoice) o.h(`<p style="margin:6px 0 0 0;font-size:14px;">for invoice ${e(d.invoice.numberDisplay)} of ${e(f.localDate(d.invoice.businessDate))}</p>`, `for invoice ${d.invoice.numberDisplay} of ${f.localDate(d.invoice.businessDate)}`);
  billTo(o, d.billTo);
  if (d.lines.length) {
    o.h(
      table(
        `<tr>${head('Item')}${head('Net', 'right')}${head('Tax', 'right')}${head('Total', 'right')}</tr>${d.lines
          .map((l) => `<tr>${cell(`${e(l.description)}<br><span style="color:${GREY};font-size:12px;">${l.quantity ? `${l.quantity} × · ` : ''}${e(f.rate(l.rateMilliPct))} · ${e(l.taxCode)}</span>`)}${cell(e(f.money(l.netMinor)), 'right')}${cell(e(f.money(l.taxMinor)), 'right')}${cell(e(f.money(l.totalMinor)), 'right')}</tr>`)
          .join('')}`,
      ),
      ['', ...d.lines.map((l) => `${l.description} — net ${f.money(l.netMinor)} · tax ${f.money(l.taxMinor)} · ${f.money(l.totalMinor)} ${l.taxCode}`)].join('\n'),
    );
  }
  const rows: { label: string; value: string; strong?: boolean; muted?: boolean }[] = [
    { label: 'Net', value: f.money(d.netMinor) },
    { label: 'Tax', value: f.money(d.taxMinor) },
    { label: 'Total credited', value: f.money(d.totalMinor), strong: true },
    ...tenderRows(f, d.tenders, true),
  ];
  if (d.balanceReducedMinor) rows.push({ label: 'Balance due reduced by', value: f.money(d.balanceReducedMinor) });
  o.h(amountRows(rows), ['', rowsText(rows)].join('\n'));
  taxSummary(o, f, d.taxCodes);
  const what = d.numberDisplay ? `credit note ${d.numberDisplay}` : 'refund receipt';
  return finish(d, o, `${shopSubject(d)}: ${what}`, `Your ${what} from ${d.shop.name}`, null);
}

/** `depositReceiptEmail`: "{Shop}: deposit receipt for T-1042" (R5 title). */
export function depositReceiptEmail(d: DepositReceiptPrintData): RenderedEmail {
  const f = fmt(d);
  const o = new Out();
  shopHeader(o, d);
  titleBlock(o, d, d.ticket.numberLabel, f, d.tender.at);
  o.h(`<p style="margin:6px 0 0 0;font-size:14px;">${e(d.ticket.deviceLabel)}${nonEmpty(d.customerName) ? ` · ${e(d.customerName)}` : ''}</p>`, `${d.ticket.deviceLabel}${nonEmpty(d.customerName) ? ` · ${d.customerName}` : ''}`);
  const rows: { label: string; value: string; strong?: boolean; muted?: boolean }[] = [
    { label: 'Deposit', value: f.money(d.tender.amountMinor), strong: true },
    ...tenderRows(f, [d.tender]),
    { label: 'Deposits to date', value: f.money(d.depositsToDateMinor) },
  ];
  if (d.quoteTotalMinor !== null) rows.push({ label: 'Quote total', value: f.money(d.quoteTotalMinor) });
  o.h(amountRows(rows), ['', rowsText(rows)].join('\n'));
  o.h(`<p style="margin:12px 0 0 0;font-style:italic;">The deposit is taken off the final bill.</p>`, 'The deposit is taken off the final bill.');
  return finish(d, o, `${shopSubject(d)}: deposit receipt for ${d.ticket.numberLabel}`, `Deposit receipt for ${d.ticket.numberLabel}`, null);
}

/** Payment on an invoice's balance: "{Shop}: payment receipt for INV-00042". */
export function paymentReceiptEmail(d: PaymentReceiptPrintData): RenderedEmail {
  const f = fmt(d);
  const o = new Out();
  shopHeader(o, d);
  titleBlock(o, d, d.invoice.numberDisplay, f, d.tenders[0]?.at ?? d.generatedAt);
  billTo(o, d.billTo);
  const paid = d.tenders.reduce((s, t) => s + t.amountMinor, 0);
  const rows: { label: string; value: string; strong?: boolean; muted?: boolean }[] = [
    { label: 'Invoice total', value: f.money(d.invoice.totalMinor) },
    { label: 'Amount paid', value: f.money(paid), strong: true },
    ...tenderRows(f, d.tenders),
    d.balanceDueMinor > 0 ? { label: 'Balance due', value: f.money(d.balanceDueMinor), strong: true } : { label: `Balance due ${f.money(0)} · PAID`, value: '', strong: true },
  ];
  o.h(amountRows(rows), ['', rowsText(rows)].join('\n'));
  return finish(d, o, `${shopSubject(d)}: payment receipt for ${d.invoice.numberDisplay}`, `Payment receipt for ${d.invoice.numberDisplay}`, null);
}
