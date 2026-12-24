import type { CreditNotePrintData, DepositReceiptPrintData, InvoicePrintData, PaymentReceiptPrintData } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { creditNoteEmail, depositReceiptEmail, invoiceEmail, paymentReceiptEmail, receiptMoney } from './index';

const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, ' ');
const shop = (country: 'US' | 'GB' | 'PK'): InvoicePrintData['shop'] => ({
  name: country === 'GB' ? 'Camden Phone Clinic' : country === 'PK' ? 'Hafeez Mobile Lab' : 'Lone Star Device Repair',
  country,
  currency: country === 'GB' ? 'GBP' : country === 'PK' ? 'PKR' : 'USD',
  locale: country === 'GB' ? 'en-GB' : country === 'PK' ? 'en-PK' : 'en-US',
  timezone: country === 'GB' ? 'Europe/London' : country === 'PK' ? 'Asia/Karachi' : 'America/Chicago',
  logo: null,
  addressLines: ['1 High St'],
  phone: null,
  vatNumber: country === 'GB' ? 'GB123 4567 89' : null,
  ntn: country === 'PK' ? '1234567-8' : null,
  strn: country === 'PK' ? '32-77' : null,
});
const base = (country: 'US' | 'GB' | 'PK') => ({
  generatedAt: '2026-12-23T12:00:00Z',
  shop: shop(country),
  settings: { paperSize: 'A4' as const, receiptFooter: 'Thanks!', refundPolicyText: 'Returns within 30 days.', showQrCode: false },
  paper: 'FULL_PAGE' as const,
  copy: false,
  cashierFirstName: 'Sara',
  registerName: 'Main register',
});
const tender = { kind: 'SALE' as const, method: 'CARD' as const, label: 'Card', cardLast4: '4242', reference: null, amountMinor: 2398, tenderedMinor: null, changeMinor: null, roundingMinor: 0, at: '2026-12-23T12:00:00Z' };

const invoice = (country: 'US' | 'GB' | 'PK', over: Partial<InvoicePrintData> = {}): InvoicePrintData => ({
  ...base(country),
  document: 'invoice',
  title: country === 'GB' ? 'VAT invoice' : 'Invoice',
  numberDisplay: 'INV-00042',
  barcodeValue: 'INV-00042',
  issuedAt: '2026-12-23T12:00:00Z',
  billTo: { name: 'Ana <b>Lopez</b>', address: '1 Main St\nTown', buyerTaxId: null, buyerTaxIdLabel: 'Buyer VAT number', walkIn: false },
  tickets: [{ numberLabel: 'T-1042', deviceLabel: 'Apple iPhone 13', identifierLast4: '…4821' }],
  lines: [{ kind: 'ACCESSORY', description: 'USB-C cable', sku: 'CAB', ticketNumberLabel: null, quantity: 2, unitPriceMinor: 1299, discountMinor: 200, netMinor: 1998, taxMinor: 400, totalMinor: 2398, rateMilliPct: 20000, taxCode: 'A', warrantyDays: 90, warrantyEndsOn: '2027-03-23', isIncludedPart: false }],
  taxCodes: [{ code: 'A', name: 'VAT', rateMilliPct: 20000, taxClass: 'GOODS', netMinor: 1998, taxMinor: 400 }],
  totals: { pricesIncludeTax: true, grossSubtotalMinor: 2598, discountTotalMinor: 200, orderDiscountMinor: 0, orderDiscountPercentBp: null, subtotalMinor: 2398, taxLines: [{ name: 'VAT', rateMilliPct: 20000, netMinor: 1998, taxMinor: 400 }], taxTotalMinor: 400, totalMinor: 2398 },
  tenders: [tender],
  depositsAppliedMinor: 0,
  paidMinor: 2398,
  balanceDueMinor: 0,
  note: null,
  qrUrl: null,
  void: null,
  ...over,
});

describe('receipt emails (PR3)', () => {
  it('invoice: subject, same content as the full-page invoice, escaped, text alternative, no links', () => {
    const m = invoiceEmail(invoice('GB'));
    expect(m.subject).toBe('Camden Phone Clinic: receipt INV-00042');
    const html = plain(m.html);
    expect(html).toContain('VAT invoice');
    expect(html).toContain('VAT No. GB123 4567 89');
    expect(html).toContain('Ana &lt;b&gt;Lopez&lt;/b&gt;');
    expect(html).not.toContain('<b>Lopez');
    expect(html).toContain('net £9.99 · VAT 20%');
    expect(html).toContain('Includes VAT 20%');
    expect(html).toContain('Card …4242');
    expect(html).toContain('PAID');
    expect(html).toContain('Warranty 90 days, until 23/03/2027');
    expect(html).toContain('Returns within 30 days.');
    expect(html).not.toMatch(/<a |<img /);
    expect(html).toContain('>Camden Phone Clinic</td>');
    expect(plain(m.text)).toContain('USB-C cable — 2 × £12.99 (−£2.00) = £23.98 A');
    expect(m.text).toContain('Bill to: Ana <b>Lopez</b>');
  });

  it('shop names with URLs are made subject-safe (L4); COPY and VOID are shown', () => {
    const m = invoiceEmail(invoice('US', { shop: { ...shop('US'), name: 'Verify at evil.com now' }, copy: true, void: { at: '2026-12-23T12:05:00Z', reason: 'WRONG_ITEMS' } }));
    expect(m.subject).toBe('Verify at now: receipt INV-00042');
    expect(m.html).toContain('COPY');
    expect(m.html).toContain('VOID');
  });

  it('balance due, walk-in, PKR whole rupees', () => {
    const m = invoiceEmail(invoice('PK', { billTo: { name: null, address: null, buyerTaxId: null, buyerTaxIdLabel: 'Buyer NTN / CNIC', walkIn: true }, balanceDueMinor: 50000 }));
    expect(plain(m.html)).toContain('Walk-in customer');
    expect(plain(m.html)).toContain('Balance due');
    expect(plain(m.html)).toContain('Rs 500');
    expect(plain(receiptMoney(123456, 'PKR', 'en-PK'))).toBe('Rs 1,235');
    expect(receiptMoney(-250, 'USD', 'en-US')).toBe('−$2.50');
  });

  it('credit note, deposit receipt and payment receipt subjects and content', () => {
    const cn: CreditNotePrintData = {
      ...base('US'), document: 'credit_note', title: 'Credit note CN-00007', kind: 'INVOICE', numberDisplay: 'CN-00007', barcodeValue: 'CN-00007', issuedAt: '2026-12-24T12:00:00Z',
      invoice: { numberDisplay: 'INV-00042', businessDate: '2026-12-23' }, billTo: invoice('US').billTo,
      lines: [{ description: 'Cable', quantity: 1, netMinor: 999, taxMinor: 82, totalMinor: 1081, rateMilliPct: 8250, taxCode: 'T' }],
      taxCodes: [{ code: 'T', name: 'Sales tax', rateMilliPct: 8250, taxClass: 'GOODS', netMinor: 999, taxMinor: 82 }],
      netMinor: 999, taxMinor: 82, totalMinor: 1081, tenders: [{ ...tender, kind: 'REFUND', method: 'CASH', label: 'Cash', cardLast4: null, amountMinor: -1081 }], balanceReducedMinor: 0, reason: 'FAULTY',
    };
    const c = creditNoteEmail(cn);
    expect(c.subject).toBe('Lone Star Device Repair: credit note CN-00007');
    expect(plain(c.html)).toContain('for invoice INV-00042 of 12/23/2026');
    expect(plain(c.html)).toContain('Total credited');
    expect(plain(c.html)).toContain('$10.81');
    const dep: DepositReceiptPrintData = {
      ...base('GB'), document: 'deposit_receipt', title: 'Deposit receipt — not a tax invoice', ticket: { numberLabel: 'T-1042', deviceLabel: 'iPhone 13' }, customerName: 'Ana',
      tender: { ...tender, kind: 'DEPOSIT', amountMinor: 5000 }, depositsToDateMinor: 5000, quoteTotalMinor: 12900,
    };
    const d = depositReceiptEmail(dep);
    expect(d.subject).toBe('Camden Phone Clinic: deposit receipt for T-1042');
    expect(d.html).toContain('Deposit receipt — not a tax invoice');
    expect(d.text).toContain('The deposit is taken off the final bill.');
    const pay: PaymentReceiptPrintData = {
      ...base('GB'), document: 'payment_receipt', title: 'Payment receipt', invoice: { numberDisplay: 'INV-00042', totalMinor: 12900 }, billTo: invoice('GB').billTo, tenders: [tender], balanceDueMinor: 0,
    };
    const p = paymentReceiptEmail(pay);
    expect(p.subject).toBe('Camden Phone Clinic: payment receipt for INV-00042');
    expect(plain(p.html)).toContain('Balance due £0.00 · PAID');
  });
});
