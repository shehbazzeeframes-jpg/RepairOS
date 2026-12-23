import { barcodeFitsLabel, code128Modules, labelPriceSuffix } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import {
  BARCODE_TOO_LONG_TEXT,
  barcodeFits,
  code128SymbolModules,
  purchaseOrderTaxIds,
  renderProductLabels,
  renderPurchaseOrder,
  SAMPLE_PRODUCT_LABELS,
  SAMPLE_PURCHASE_ORDERS,
  toPrintLabelSize,
  type ProductLabelItem,
} from './index';

const plain = (html: string) => html.replace(new RegExp(String.fromCharCode(160), 'g'), ' ');
const pages = (html: string) => (html.match(/class="plabel"/g) ?? []).length;
const item = (over: Partial<ProductLabelItem> = {}): ProductLabelItem => ({ name: 'Part', sku: 'P-00001', barcodeValue: 'P-00001', price: null, copies: 1, ...over });

describe('snapshots', () => {
  for (const s of SAMPLE_PRODUCT_LABELS) {
    it(`product labels ${s.id}`, () => {
      expect(renderProductLabels(s.items, { size: s.size, locale: s.locale })).toMatchSnapshot();
    });
  }
  for (const s of SAMPLE_PURCHASE_ORDERS) {
    it(`purchase order ${s.id}`, () => {
      expect(renderPurchaseOrder(s.input, { paper: s.paper })).toMatchSnapshot();
    });
  }
});

describe('product labels (LB1)', () => {
  it('one page per copy, @page = the label size, both size spellings', () => {
    const html = renderProductLabels([item({ copies: 3 }), item({ sku: 'P-2', barcodeValue: 'P-2', copies: 2 })], { size: '57x32' });
    expect(pages(html)).toBe(5);
    expect(html).toContain('@page{size:57mm 32mm;margin:0}');
    expect(renderProductLabels([item()], { size: '51x25' })).toContain('@page{size:2in 1in;margin:0}');
    expect(renderProductLabels([item()], { size: '2x1in' })).toContain('@page{size:2in 1in;margin:0}');
    expect(toPrintLabelSize('57x32mm')).toBe('57x32mm');
  });

  it('encodes the barcode value (barcode, else SKU) as Code 128 and prints the SKU', () => {
    const html = renderProductLabels([item({ sku: 'A-00012', barcodeValue: '0194252707234' })], { size: '57x32mm' });
    expect(html).toContain('data-barcode-value="0194252707234"');
    expect(html).toContain('<span class="psku">A-00012</span>');
  });

  it('prices per market: suffix after the amount, PKR whole rupees, 0 = Free, no price when off', () => {
    const uk = plain(renderProductLabels([item({ price: { amountMinor: 1299, currency: 'GBP', suffix: labelPriceSuffix('GB', false) } })], { size: '57x32', locale: 'en-GB' }));
    expect(uk).toContain('£12.99<span class="psuffix">excl. VAT</span>');
    const pk = plain(renderProductLabels([item({ price: { amountMinor: 250000, currency: 'PKR', suffix: labelPriceSuffix('PK', false) } })], { size: '57x32', locale: 'en-PK' }));
    expect(pk).toContain('Rs 2,500<span class="psuffix">+ tax</span>');
    const us = plain(renderProductLabels([item({ price: { amountMinor: 999, currency: 'USD', suffix: labelPriceSuffix('US', false) } })], { size: '57x32', locale: 'en-US' }));
    expect(us).toContain('$9.99</span>');
    expect(us).not.toContain('psuffix">');
    const free = renderProductLabels([item({ price: { amountMinor: 0, currency: 'GBP', suffix: 'excl. VAT' } })], { size: '57x32', locale: 'en-GB' });
    expect(free).toContain('>Free</span>');
    expect(free).not.toContain('excl. VAT');
    expect(renderProductLabels([item()], { size: '57x32' })).not.toContain('class="pprice');
  });

  it('a barcode that cannot fit prints "Barcode too long for this label size" instead of bars', () => {
    const long = 'SUPPLIER-LONG-CODE-ABCDEFGHIJKLMNOP-0001';
    expect(barcodeFits(long, '51x25')).toBe(false);
    const html = renderProductLabels([item({ barcodeValue: long })], { size: '51x25' });
    expect(html).toContain(BARCODE_TOO_LONG_TEXT);
    expect(html).not.toContain('data-barcode-value');
  });

  it('escapes user text (name, SKU, suffix)', () => {
    const html = renderProductLabels([item({ name: '<img src=x onerror=alert(1)>', sku: 'A&B', price: { amountMinor: 100, currency: 'USD', suffix: '<b>' } })], { size: '57x32' });
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img src=x');
    expect(html).toContain('A&amp;B');
    expect(html).toContain('&lt;b&gt;');
  });

  it('refuses empty jobs, bad copies and more than 500 labels', () => {
    expect(() => renderProductLabels([], { size: '57x32' })).toThrow(RangeError);
    expect(() => renderProductLabels([item({ copies: 0 })], { size: '57x32' })).toThrow(RangeError);
    expect(() => renderProductLabels([item({ copies: 101 })], { size: '57x32' })).toThrow(RangeError);
    const five = Array.from({ length: 5 }, () => item({ copies: 100 }));
    expect(pages(renderProductLabels(five, { size: '57x32' }))).toBe(500);
    expect(() => renderProductLabels([...five, item()], { size: '57x32' })).toThrow(/500/);
  });
});

describe('barcodeFits (spec G18)', () => {
  it('short codes fit both sizes; non-encodable values never fit', () => {
    for (const v of ['P-00042', '0194252707234', '012345678905']) {
      expect(barcodeFits(v, '57x32')).toBe(true);
      expect(barcodeFits(v, '51x25')).toBe(true);
    }
    expect(barcodeFits('', '57x32')).toBe(false);
    expect(barcodeFits('Ünïcode', '57x32')).toBe(false);
    expect(barcodeFits('x'.repeat(49), '57x32')).toBe(false);
  });

  it('the larger label takes longer codes', () => {
    const v = 'ABCDEFGHIJKLMN';
    expect(barcodeFits(v, '57x32')).toBe(true);
    expect(barcodeFits(v, '51x25')).toBe(false);
  });

  it('agrees with the contracts estimate the API uses (barcodeFitsLabel) for typical codes', () => {
    const samples = [
      'P-00001',
      'A-12345',
      '0194252707234',
      '012345678905',
      '5012345678900',
      'MS-IP13-OLED-BLK',
      'ABCDEFGHIJKLM',
      'ABCDEFGHIJKLMN',
      'ABCDEFGHIJKLMNO',
      'ABCDEFGHIJKLMNOPQR',
      '12345678901234567890123456',
      'SUPPLIER-LONG-CODE-ABCDEFGHIJKLMNOP-0001',
      'x1y2z3',
    ];
    for (const v of samples) {
      // bwip-js may optimise a symbol or two better than the estimate; never worse.
      expect(code128SymbolModules(v) + 20, v).toBeLessThanOrEqual(code128Modules(v));
      for (const size of ['57x32', '51x25'] as const) {
        if (barcodeFitsLabel(v, size)) expect(barcodeFits(v, size), `${v} ${size}`).toBe(true);
      }
    }
  });
});

describe('purchase order (PO4)', () => {
  const [US, UK, PK] = SAMPLE_PURCHASE_ORDERS.map((s) => s.input) as [
    (typeof SAMPLE_PURCHASE_ORDERS)[number]['input'],
    (typeof SAMPLE_PURCHASE_ORDERS)[number]['input'],
    (typeof SAMPLE_PURCHASE_ORDERS)[number]['input'],
  ];

  it('US Letter: dates in shop time, USD amounts, lines, total, tax note, supplier note, account number', () => {
    const html = plain(renderPurchaseOrder(US, { paper: 'LETTER' }));
    expect(html).toContain('@page{size:letter;margin:0}');
    expect(html).toContain('<div class="po-no">PO-0007</div>');
    expect(html).toContain('<dt>Order date</dt><dd>12/21/2026</dd>');
    expect(html).toContain('<dt>Expected</dt><dd>12/28/2026</dd>');
    expect(html).toContain('<dt>Our account</dt><dd>ACCT-4471</dd>');
    expect(html).toContain('MS-IP13-OLED');
    expect(html).toContain('$290.00'); // 5 × 58.00
    expect(html).toContain('$477.00'); // total
    expect(html).toContain('Prices exclude tax');
    expect(html).toContain('Please ship with tracking.<br>Call before delivery after 4 pm.');
    expect(html).not.toContain('DRAFT</div>');
    expect(html).not.toContain('VAT No.');
  });

  it('UK A4 draft: watermark, "Draft" date, VAT number, no supplier note section', () => {
    const html = plain(renderPurchaseOrder(UK, { paper: 'a4' }));
    expect(html).toContain('@page{size:A4;margin:0}');
    expect(html).toContain('<div class="watermark" aria-hidden="true">DRAFT</div>');
    expect(html).toContain('<dt>Order date</dt><dd>Draft</dd>');
    expect(html).toContain('VAT No. GB 123 4567 89');
    expect(html).toContain('£147.00'); // 3 × 49.00
    expect(html).not.toContain('Note to supplier');
  });

  it('PK A4: whole rupees, NTN and STRN, Karachi dates', () => {
    const html = plain(renderPurchaseOrder(PK, { paper: 'A4' }));
    expect(html).toContain('NTN 1234567-8 · STRN 17-00-1234-567-89');
    expect(html).toContain('Rs 1,800');
    expect(html).not.toMatch(/Rs [\d,]+\.\d/);
    expect(html).toContain('<dt>Expected</dt><dd>24/12/2026</dd>');
    expect(purchaseOrderTaxIds({ ...PK.shop, ntn: null })).toEqual(['STRN 17-00-1234-567-89']);
  });

  it('escapes supplier and line text, and ignores non-data logos', () => {
    const html = renderPurchaseOrder(
      {
        ...US,
        shop: { ...US.shop, logoDataUrl: 'https://tracker.example/logo.png' },
        supplier: { ...US.supplier, name: '<script>alert(1)</script>' },
        lines: [{ supplierSku: '"><img>', sku: 'P-1', description: '<b>x</b>', quantity: 1, unitCostMinor: 100, lineTotalMinor: 100 }],
      },
      { paper: 'letter' },
    );
    expect(html).not.toContain('<script>alert');
    expect(html).not.toContain('<b>x</b>');
    expect(html).not.toContain('tracker.example');
    expect(html).toContain('&lt;script&gt;');
  });

  it('a PO without lines still renders', () => {
    expect(renderPurchaseOrder({ ...UK, lines: [], totalMinor: 0 }, { paper: 'a4' })).toContain('No lines yet');
  });
});
