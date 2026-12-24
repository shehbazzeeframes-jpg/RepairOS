import { assignTaxCodes, invoiceTitle, REFUND_REASON_LABELS, VOID_REASON_LABELS, formatRate as contractsFormatRate, type InvoicePrintData } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import {
  formatRate,
  PRINT_REFUND_REASON_LABELS,
  PRINT_VOID_REASON_LABELS,
  renderCreditNote,
  renderInvoice,
  renderSalesDocument,
  renderZReport,
  SAMPLE_SALES_DOCUMENTS,
  salesReceiptPaper,
} from './index';

const plain = (html: string) => html.replace(new RegExp(String.fromCharCode(160), 'g'), ' ').replace(new RegExp(String.fromCharCode(8239), 'g'), ' ');
const sample = (id: string) => {
  const s = SAMPLE_SALES_DOCUMENTS.find((x) => x.id === id);
  if (!s) throw new Error(id);
  return s;
};
const inv = (id: string) => sample(id).data as InvoicePrintData;
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('sales document snapshots', () => {
  for (const s of SAMPLE_SALES_DOCUMENTS) {
    it(s.id, () => expect(renderSalesDocument(s.data, { paper: s.paper })).toMatchSnapshot());
  }
});

describe('titles per market (E14)', () => {
  it('samples use the contracts title for their paper', () => {
    for (const s of SAMPLE_SALES_DOCUMENTS.filter((x) => x.data.document === 'invoice')) {
      const d = s.data as InvoicePrintData;
      expect(d.title).toBe(invoiceTitle(d.shop.country, d.shop, s.paper === 'thermal-80mm' ? 'THERMAL_80' : 'FULL_PAGE'));
      expect(renderInvoice(d, { paper: s.paper })).toContain(`<div class="doc-title">${d.title}</div>`);
    }
  });
  it('US Receipt / Invoice, GB VAT receipt / VAT invoice, PK Sales tax invoice', () => {
    expect(renderInvoice(inv('receipt-us-thermal'), { paper: 'thermal-80mm' })).toContain('>Receipt<');
    expect(renderInvoice(inv('invoice-us-letter'), { paper: 'letter' })).toContain('>Invoice<');
    expect(renderInvoice(inv('receipt-gb-thermal'), { paper: 'thermal-80mm' })).toContain('>VAT receipt<');
    expect(renderInvoice(inv('invoice-gb-a4'), { paper: 'a4' })).toContain('>VAT invoice<');
    const pk = plain(renderInvoice(inv('invoice-pk-a4'), { paper: 'a4' }));
    expect(pk).toContain('>Sales tax invoice<');
    expect(pk).toContain('NTN 1234567-8 · STRN 32-77-8761-234-56');
  });
});

describe('invoice content', () => {
  it('GB full page with a VAT number adds net excl. VAT per unit and the VAT rate per line; thermal does not', () => {
    const page = plain(renderInvoice(inv('invoice-gb-a4'), { paper: 'a4' }));
    expect(page).toContain('Net excl. VAT');
    expect(page).toContain('VAT rate');
    // USB-C cable: net 19.98 for 2 → 9.99 per unit
    expect(page).toContain('£9.99');
    expect(page).toContain('VAT No. GB123 4567 89');
    expect(page).toContain('Includes VAT 20%');
    const roll = plain(renderInvoice(inv('receipt-gb-thermal'), { paper: 'thermal-80mm' }));
    expect(roll).not.toContain('Net excl. VAT');
    const noVat = plain(renderInvoice({ ...inv('invoice-gb-a4'), shop: { ...inv('invoice-gb-a4').shop, vatNumber: null }, title: 'Invoice' }, { paper: 'a4' }));
    expect(noVat).not.toContain('Net excl. VAT');
  });

  it('US: tax codes T/N on lines and in the summary, sales tax added, deposit, tenders and change, PAID', () => {
    const html = plain(renderInvoice(inv('invoice-us-letter'), { paper: 'letter' }));
    expect(html).toContain('<td class="code">T</td>');
    expect(html).toContain('<td class="code">N</td>');
    expect(html).toContain('Sales tax 8.25%');
    expect(html).toContain('Card …4242 · ref 0391');
    expect(html).toContain('Tendered $70.00 · Change');
    expect(html).toContain('$7.28');
    expect(html).toContain('Deposit 12/20/2026');
    expect(html).toContain('>PAID<');
    expect(html).toContain('Warranty 90 days, until 03/23/2027');
    expect(html).toContain('88 Barton Springs Rd');
  });

  it('PK prints GST and services tax as separate rows, whole rupees, walk-in customer, buyer label', () => {
    const html = plain(renderInvoice(inv('invoice-pk-a4'), { paper: 'a4' }));
    expect(html).toContain('GST 18%');
    expect(html).toContain('Punjab sales tax 16%');
    expect(html).toContain('Walk-in customer');
    expect(html).toMatch(/Rs 7,030(?!\.)/);
  });

  it('balance due is printed (bold row) when > 0', () => {
    const html = plain(renderInvoice(inv('invoice-gb-a4'), { paper: 'a4' }));
    expect(html).toContain('<tr class="t-due"><td class="t-label">Balance due</td><td class="amt num">£40.00</td></tr>');
  });

  it('Code 128 of the invoice number, on both papers', () => {
    expect(renderInvoice(inv('invoice-us-letter'), { paper: 'letter' })).toContain('data-barcode-value="INV-00042"');
    expect(renderInvoice(inv('receipt-us-thermal'), { paper: 'thermal-80mm' })).toContain('data-barcode-value="INV-00042"');
  });

  it('thermal has no bill-to address; full page has it', () => {
    expect(renderInvoice(inv('receipt-us-thermal'), { paper: 'thermal-80mm' })).not.toContain('Barton Springs');
  });

  it('COPY on reprints (E30), VOID watermark on voids', () => {
    expect(renderInvoice(inv('receipt-us-thermal'), { paper: 'thermal-80mm' })).toContain('<div class="copy">COPY</div>');
    expect(renderInvoice(inv('invoice-us-letter'), { paper: 'letter' })).not.toContain('COPY');
    const v = renderInvoice(inv('receipt-pk-thermal-void'), { paper: 'thermal-80mm' });
    expect(v).toContain('<div class="watermark" aria-hidden="true">VOID</div>');
    expect(v).toContain('Wrong items');
    expect(renderInvoice(inv('invoice-pk-a4'), { paper: 'a4' })).not.toContain('class="watermark"');
  });

  it('status QR only with showQrCode and a URL; footer and refund policy', () => {
    const html = renderInvoice(inv('invoice-us-letter'), { paper: 'letter' });
    expect(html).toContain('data-qr-value="https://app.repairos.example/s/k7Qm2xLw9PzR4tVb8NcYdE"');
    const off = renderInvoice({ ...inv('invoice-us-letter'), settings: { ...inv('invoice-us-letter').settings, showQrCode: false } }, { paper: 'letter' });
    expect(off).not.toContain('data-qr-value');
    expect(html).toContain('Thank you for your business!');
    expect(html).toContain('statutory rights');
  });

  it('escapes every text field and ignores non-data-URL logos', () => {
    const d = inv('invoice-us-letter');
    const html = renderInvoice({ ...d, shop: { ...d.shop, name: '<script>x</script>' }, lines: [{ ...d.lines[0]!, description: '"><img src=x>' }] }, { paper: 'letter', logoDataUrl: 'https://evil.example/x.png' });
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('<img src=x>');
    expect(html).not.toContain('evil.example');
    expect(renderInvoice(d, { paper: 'letter', logoDataUrl: TINY_PNG })).toContain(`<img class="logo" src="${TINY_PNG}"`);
  });

  it('page sizes: thermal 80 mm (measured length), A4, Letter', () => {
    expect(renderInvoice(inv('receipt-us-thermal'), { paper: 'thermal-80mm', thermalLengthMm: 241.2 })).toContain('@page{size:80mm 242mm;margin:0}');
    expect(renderInvoice(inv('invoice-gb-a4'), { paper: 'a4' })).toContain('@page{size:A4;margin:0}');
    expect(() => renderInvoice(inv('receipt-us-thermal'), { paper: 'thermal-80mm', thermalLengthMm: 10 })).toThrow();
    expect(salesReceiptPaper('FULL_PAGE', 'LETTER')).toBe('letter');
    expect(salesReceiptPaper('THERMAL_80', 'A4')).toBe('thermal-80mm');
  });

  it('a very long cart prints every line, totals kept together with break-inside:avoid', () => {
    const d = inv('receipt-us-thermal');
    const lines = Array.from({ length: 80 }, (_, i) => ({ ...d.lines[2]!, description: `Item ${i + 1}` }));
    const html = renderInvoice({ ...d, lines }, { paper: 'thermal-80mm' });
    expect((html.match(/class="ln"/g) ?? []).length).toBe(80);
    expect(html).toContain('<div class="keep"><table class="totals">');
  });
});

describe('other documents', () => {
  it('credit note: full page "Credit note CN-00007", thermal "Refund receipt" + number; for invoice …; money back; reason', () => {
    const page = plain(renderCreditNote(sample('credit-note-us-letter').data as never, { paper: 'letter' }));
    expect(page).toContain('>Credit note CN-00007<');
    expect(page).toContain('for invoice INV-00042 of 12/23/2026');
    expect(page).toContain('Changed mind');
    expect(page).toContain('Total credited');
    const roll = plain(renderSalesDocument(sample('refund-receipt-us-thermal').data, { paper: 'thermal-80mm' }));
    expect(roll).toContain('>Refund receipt<');
    expect(roll).toContain('<div class="doc-no">CN-00007</div>');
    expect(roll).toContain('data-barcode-value="CN-00007"');
  });

  it('deposit receipt: R5 title in every market, deposits to date, quote total', () => {
    const html = plain(renderSalesDocument(sample('deposit-gb-thermal').data, { paper: 'thermal-80mm' }));
    expect(html).toContain('Deposit receipt — not a tax invoice');
    expect(html).toContain('Deposits to date');
    expect(html).toContain('£69.00');
    expect(html).toContain('The deposit is taken off the final bill.');
  });

  it('payment receipt: invoice number + barcode, change, balance PAID, COPY', () => {
    const html = plain(renderSalesDocument(sample('payment-gb-thermal').data, { paper: 'thermal-80mm' }));
    expect(html).toContain('data-barcode-value="INV-00107"');
    expect(html).toContain('Balance due £0.00 · PAID');
    expect(html).toContain('COPY');
  });

  it('Z-report full page has the sign-off; X-report says not closed and has no counted rows when open', () => {
    const z = plain(renderZReport(sample('z-report-pk-a4').data as never, { paper: 'a4' }));
    expect(z).toContain('Counted by');
    expect(z).toContain('Over / short');
    expect(z).toContain('Pay out · Shop expense');
    expect(z).toContain('GST 18% · net');
    const xs = sample('x-report-pk-thermal').data as never as Parameters<typeof renderZReport>[0];
    const x = plain(renderZReport({ ...xs, report: { ...xs.report, drawer: { ...xs.report.drawer, countedMinor: null, overShortMinor: null, leftInDrawerMinor: null, removedMinor: null } } }, { paper: 'thermal-80mm' }));
    expect(x).toContain('X-report (not closed)');
    expect(x).toContain('Not closed');
    expect(x).not.toContain('Over / short');
    expect(x).not.toContain('Counted by');
  });
});

describe('helpers agree with contracts', () => {
  it('labels and rate formatting', () => {
    expect(PRINT_REFUND_REASON_LABELS).toEqual(REFUND_REASON_LABELS);
    expect(PRINT_VOID_REASON_LABELS).toEqual(VOID_REASON_LABELS);
    for (const r of [0, 8875, 20000, 16500]) expect(formatRate(r, 'en-GB')).toBe(contractsFormatRate(r, 'en-GB'));
  });
  it('sample tax codes are what assignTaxCodes gives (G22)', () => {
    const d = inv('invoice-gb-a4');
    const { codeFor } = assignTaxCodes('GB', d.lines.map((l) => ({ taxClass: l.taxCode === 'B' ? 'EXEMPT' : 'GOODS', taxRateName: l.taxCode === 'B' ? null : 'VAT', rateMilliPct: l.rateMilliPct, netMinor: l.netMinor, taxMinor: l.taxMinor })));
    expect(d.lines.map((l) => codeFor({ taxClass: l.taxCode === 'B' ? 'EXEMPT' : 'GOODS', taxRateName: l.taxCode === 'B' ? null : 'VAT', rateMilliPct: l.rateMilliPct }))).toEqual(d.lines.map((l) => l.taxCode));
  });
});
