import { describe, expect, it } from 'vitest';
import { renderProductLabels, renderPurchaseOrder } from './index';

const plain = (html: string) => html.replace(new RegExp(String.fromCharCode(160), 'g'), ' ');

describe('product labels', () => {
  const base = { name: 'iPhone 13 screen (OLED)', sku: 'P-00042', barcodeValue: '0194252707234', barcodeSource: 'barcode' as const, barcodeFits: true, price: null, copies: 2 };
  it('prints one page per copy with the barcode value and no price by default', () => {
    const html = renderProductLabels({ shop: { name: 'Fix It', locale: 'en-GB' }, labels: [base] }, { size: '57x32mm' });
    expect(html.match(/class="label"/g)).toHaveLength(2);
    expect(html).toContain('data-barcode-value="0194252707234"');
    expect(html).toContain('@page{size:57mm 32mm;margin:0}');
    expect(html).not.toContain('class="price');
  });
  it('prints the SKU when there is no barcode, Free for 0 and the price suffix', () => {
    const html = plain(
      renderProductLabels(
        { shop: { name: 'Fix It', locale: 'en-GB' }, labels: [{ ...base, sku: 'A-00007', barcodeValue: 'A-00007', barcodeSource: 'sku', copies: 1, price: { amountMinor: 0, currency: 'GBP', suffix: null } }, { ...base, copies: 1, price: { amountMinor: 1299, currency: 'GBP', suffix: 'excl. VAT' } }] },
        { size: '2x1in' },
      ),
    );
    expect(html).toContain('SKU A-00007');
    expect(html).toContain('>Free<');
    expect(html).toContain('£12.99 <span class="sfx">excl. VAT</span>');
  });
  it('says the barcode is too long instead of printing unreadable bars, and escapes names', () => {
    const html = renderProductLabels({ shop: { name: 'x', locale: 'en-US' }, labels: [{ ...base, name: '<b>x</b>', barcodeFits: false, copies: 1 }] }, { size: '2x1in' });
    expect(html).toContain('Barcode too long for this label size');
    expect(html).not.toContain('data-barcode-value');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});

describe('purchase order', () => {
  const po = {
    paperSize: 'A4' as const,
    shop: { name: 'Fix It Phones', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London', addressLines: ['1 High St', 'London'], phone: '020 7946 0958', vatNumber: 'GB 123 4567 89', ntn: null, strn: null },
    title: 'Purchase order PO-0007',
    numberLabel: 'PO-0007',
    isDraft: false,
    orderedAt: '2026-12-12T10:00:00.000Z',
    expectedAt: '2026-12-16',
    supplier: { name: 'Mobile Sentrix', contactName: 'Jo', email: 'jo@ms.test', phone: null, address: null, accountNumber: 'FIX-001' },
    lines: [{ supplierSku: 'MS-13', sku: 'P-00042', description: 'iPhone 13 screen', quantity: 4, unitCostMinor: 4000, lineTotalMinor: 16000 }],
    totalMinor: 16000,
    taxNote: 'Prices exclude tax',
    supplierNote: 'Deliver to the back door',
  };
  it('renders lines, total, tax note and account number', () => {
    const html = plain(renderPurchaseOrder(po));
    expect(html).toContain('PO-0007');
    expect(html).toContain('£160.00');
    expect(html).toContain('Prices exclude tax');
    expect(html).toContain('FIX-001');
    expect(html).toContain('16/12/2026');
    expect(html).not.toContain('DRAFT</div>');
  });
  it('watermarks a draft', () => {
    const html = renderPurchaseOrder({ ...po, isDraft: true, orderedAt: null, paperSize: 'LETTER' });
    expect(html).toContain('>DRAFT</div>');
    expect(html).toContain('@page{size:letter');
  });
});
