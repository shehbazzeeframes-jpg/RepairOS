import { toSVG } from 'bwip-js';
import { describe, expect, it } from 'vitest';
import {
  code128,
  intakeReceiptTitle,
  qrCode,
  formatDateTime,
  formatMoney,
  renderDeviceLabel,
  renderIntakeReceipt,
  safeImageDataUrl,
  SAMPLE_LABELS,
  SAMPLE_RECEIPTS,
  type IntakeReceiptInput,
} from './index';

const [US, UK, PK] = SAMPLE_RECEIPTS.map((s) => s.input) as [IntakeReceiptInput, IntakeReceiptInput, IntakeReceiptInput];
/** Intl puts a no-break space between currency symbol and number; compare with normal spaces. */
const plain = (html: string) => html.replace(new RegExp(String.fromCharCode(160), 'g'), ' ');
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('snapshots', () => {
  for (const s of SAMPLE_RECEIPTS) {
    it(`receipt ${s.id}`, () => {
      expect(renderIntakeReceipt(s.input, { paper: s.paper })).toMatchSnapshot();
    });
  }
  for (const s of SAMPLE_LABELS) {
    it(`label ${s.id}`, () => {
      expect(renderDeviceLabel(s.input, { size: s.size })).toMatchSnapshot();
    });
  }
});

describe('content', () => {
  it('US Letter: USD, US dates in Chicago time, sales tax added, deposit and balance', () => {
    const html = renderIntakeReceipt(US, { paper: 'letter' });
    expect(html).toContain('@page{size:letter;margin:0}');
    expect(html).toContain('$229.00');
    expect(html).toContain('Sales tax 8.25% (parts)</td><td class="q-amt num">$26.24');
    expect(html).toContain('$389.24');
    expect(html).toContain('Balance due on collection</td><td class="q-amt num">$339.24');
    expect(html).toContain('12/09/2026, 9:42 AM'); // 15:42 UTC = 09:42 CST
    expect(html).toContain('Fri, 12/11/2026, 5:00 PM');
    expect(html).toContain('<dt>Color</dt>');
    expect(html).toContain('On file (stored securely)');
    expect(html).not.toContain('VAT');
  });

  it('UK A4: GBP, VAT number, VAT shown as included (not added), UK dates', () => {
    const html = renderIntakeReceipt(UK, { paper: 'a4' });
    expect(html).toContain('@page{size:A4;margin:0}');
    expect(html).toContain('VAT No. GB 123 4567 89');
    expect(html).toContain('Includes VAT 20%</td><td class="q-amt num">£24.83');
    expect(html).toContain('>Total</td><td class="q-amt num">£149.00');
    expect(html).toContain('09/12/2026, 10:05');
    expect(html).toContain('<dt>Colour</dt>');
  });

  it('PK 80 mm: PKR without decimals, NTN, Karachi time, blank signature line', () => {
    const html = plain(renderIntakeReceipt(PK, { paper: 'thermal-80mm' }));
    expect(html).toContain('@page{size:80mm 297mm;margin:0}');
    expect(renderIntakeReceipt(PK, { paper: 'thermal-80mm', thermalLengthMm: 251.2 })).toContain('@page{size:80mm 252mm;margin:0}');
    expect(() => renderIntakeReceipt(PK, { paper: 'thermal-80mm', thermalLengthMm: 10 })).toThrow();
    expect(html).toContain('NTN 1234567-8');
    expect(html).toContain('Rs 18,500');
    expect(html).toContain('Rs 24,730');
    expect(html).not.toMatch(/Rs [\d,]+\.\d/);
    expect(html.toLowerCase()).toContain('09/12/2026, 6:20 pm'); // 13:20 UTC = 18:20 PKT
    expect(html).toContain('<div class="sig-blank"></div>');
    expect(html).toContain('Urgent');
  });

  it('omits optional parts cleanly', () => {
    const minimal: IntakeReceiptInput = {
      shop: { name: 'Shop', addressLines: [], locale: 'en-US', currency: 'USD', timeZone: 'America/New_York' },
      ticket: { number: '1', createdAt: '2026-12-09T12:00:00Z' },
      customer: { name: 'A B' },
      device: { name: 'Laptop' },
      issues: [],
      checklist: [],
      accessories: [],
    };
    for (const paper of ['a4', 'letter', 'thermal-80mm'] as const) {
      const html = renderIntakeReceipt(minimal, { paper });
      expect(html).not.toMatch(/undefined|null|NaN/);
      expect(html).not.toContain('class="quote"');
      expect(html).not.toContain('Terms');
      expect(html).toContain('None recorded');
    }
  });
});

describe('PR1.3 receipt content (BUG-01)', () => {
  const minimal: IntakeReceiptInput = {
    shop: { name: 'Shop', addressLines: [], locale: 'en-US', currency: 'USD', timeZone: 'America/New_York', country: 'US' },
    ticket: { number: 'T-1', createdAt: '2026-12-09T12:00:00Z', statusUrl: 'https://app.test/s/AbCdEfGhIjKlMnOpQrStUv', statusQrCode: true },
    customer: { name: 'A B' },
    device: { name: 'Phone' },
    issues: [],
    checklist: [],
    accessories: [],
    quoteToFollow: true,
    terms: 'Be nice.',
    termsVersion: 4,
  };

  it('the title says it is not an invoice, in each market\'s words', () => {
    expect(intakeReceiptTitle('US')).toBe('Repair intake receipt – not an invoice');
    expect(intakeReceiptTitle('GB')).toBe('Repair intake receipt – not a VAT invoice');
    expect(intakeReceiptTitle('PK')).toBe('Repair intake receipt – not a sales tax invoice');
    expect(intakeReceiptTitle(null)).toBe('Repair intake receipt – not a tax invoice');
    for (const paper of ['letter', 'thermal-80mm'] as const) {
      expect(renderIntakeReceipt(minimal, { paper })).toContain('<div class="doc-title">Repair intake receipt – not an invoice</div>');
      expect(renderIntakeReceipt({ ...minimal, shop: { ...minimal.shop, country: 'GB' } }, { paper })).toContain('not a VAT invoice');
    }
  });

  it('prints the terms version number', () => {
    expect(renderIntakeReceipt(minimal, { paper: 'a4' })).toContain('<h2>Terms and conditions (version 4)</h2>');
    expect(renderIntakeReceipt(minimal, { paper: 'thermal-80mm' })).toContain('<h2>Terms (version 4)</h2>');
    expect(renderIntakeReceipt({ ...minimal, termsVersion: null }, { paper: 'a4' })).toContain('<h2>Terms and conditions</h2>');
  });

  it('"Quote to follow" when there is no quote or estimate; the quote wins when there is one', () => {
    for (const paper of ['a4', 'thermal-80mm'] as const) expect(renderIntakeReceipt(minimal, { paper })).toContain('Quote to follow');
    expect(renderIntakeReceipt({ ...minimal, quoteToFollow: false }, { paper: 'a4' })).not.toContain('Quote to follow');
    expect(renderIntakeReceipt({ ...minimal, quote: US.quote }, { paper: 'a4' })).not.toContain('Quote to follow');
  });

  it('a QR code of the status link next to "Track your repair" when showQrCode is on', () => {
    for (const paper of ['letter', 'thermal-80mm'] as const) {
      const html = renderIntakeReceipt(minimal, { paper });
      const svg = toSVG({ bcid: 'qrcode', text: minimal.ticket.statusUrl!, scale: 1, paddingwidth: 0, paddingheight: 0 });
      const path = /<path[^>]*d="([^"]+)"/.exec(svg)![1]!;
      expect(html).toContain('data-qr-value="https://app.test/s/AbCdEfGhIjKlMnOpQrStUv"');
      expect(html).toContain(path);
      expect(html).toContain('Track your repair');
      expect((html.match(/<svg/g) ?? []).length).toBe(2);
      const off = renderIntakeReceipt({ ...minimal, ticket: { ...minimal.ticket, statusQrCode: false } }, { paper });
      expect(off).not.toContain('data-qr-value');
      expect(off).toContain('https://app.test/s/AbCdEfGhIjKlMnOpQrStUv');
    }
  });

  it('QR codes are sized with a 4-module quiet zone and refuse non-URLs', () => {
    const q = qrCode('https://app.test/s/AbCdEfGhIjKlMnOpQrStUv', { sizeMm: 21 });
    expect(q.modules).toBe(29); // version 3 for a 41-character link
    expect((q.modules - 21) % 4).toBe(0);
    expect(q.moduleMm).toBeGreaterThanOrEqual(0.33);
    expect(q.html).toContain(`padding:${4 * q.moduleMm}mm`);
    expect(() => qrCode('javascript:alert(1)', { sizeMm: 20 })).toThrow();
    expect(() => qrCode('https://x.test/"><script>', { sizeMm: 20 })).not.toThrow();
    expect(qrCode('https://x.test/"><script>', { sizeMm: 20 }).html).not.toContain('"><script>');
  });
});

describe('device label (BUG-02)', () => {
  it('an Urgent marker for urgent tickets, nothing otherwise', () => {
    for (const s of SAMPLE_LABELS) {
      const urgent = renderDeviceLabel({ ...s.input, priority: 'Urgent' }, { size: s.size });
      expect(urgent).toContain('<span class="urgent">URGENT</span>');
      const normal = renderDeviceLabel({ ...s.input, priority: null }, { size: s.size });
      expect(normal.slice(normal.indexOf('<body'))).not.toMatch(/urgent/i);
    }
  });
});

describe('escaping (all user text stays text)', () => {
  const evil = '<script>alert("x")</script><img src=x onerror=alert(1)>';
  const hostile: IntakeReceiptInput = {
    ...US,
    shop: { ...US.shop, name: `Fix & Go ${evil}`, addressLines: [evil], phone: evil, taxId: { label: evil, value: evil } },
    ticket: { ...US.ticket, takenBy: evil, priority: evil, statusUrl: `javascript:${evil}` },
    customer: { name: evil, phone: evil, email: `"><svg onload=alert(1)>` },
    device: { ...US.device, name: evil, color: evil, imei: evil, serial: evil },
    issues: [evil],
    checklist: [{ label: evil, result: 'fail', note: evil }],
    accessories: [evil],
    conditionNotes: evil,
    quote: { ...(US.quote as NonNullable<IntakeReceiptInput['quote']>), lines: [{ description: evil, detail: evil, quantity: 1, unitPrice: evil, amount: 100 }], note: evil, taxes: [{ label: evil, amount: 1 }] },
    terms: `${evil}\n\n${evil}`,
    signature: { name: evil, imageDataUrl: 'https://evil.example/track.png' },
    footer: evil,
  };

  it.each(['a4', 'letter', 'thermal-80mm'] as const)('a <script> in every field renders as text (%s)', (paper) => {
    const html = renderIntakeReceipt(hostile, { paper });
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain('evil.example');
    expect(html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;');
    expect(html).toContain('Fix &amp; Go');
    // The only <img> tags would be logo/signature data URLs; none here.
    expect(html).not.toMatch(/<img /);
  });

  it('labels escape too', () => {
    const html = renderDeviceLabel({ ...SAMPLE_LABELS[0]!.input, customerName: evil, deviceName: evil, issue: evil, shop: { ...SAMPLE_LABELS[0]!.input.shop, name: evil } }, { size: '57x32mm' });
    expect(html).not.toContain('<script');
    expect(html).toContain('&lt;script&gt;');
  });

  it('only raster data URLs are embedded', () => {
    expect(safeImageDataUrl(TINY_PNG)).toBe(TINY_PNG);
    expect(safeImageDataUrl('data:image/jpeg;base64,/9j/4AAQ')).not.toBeNull();
    for (const bad of ['https://x/y.png', 'data:image/svg+xml;base64,PHN2Zz4=', 'data:text/html;base64,PHA+', `data:image/png;base64,AAA" onerror="x`, '', null, undefined]) {
      expect(safeImageDataUrl(bad)).toBeNull();
    }
    const withSig = renderIntakeReceipt({ ...US, signature: { imageDataUrl: TINY_PNG } }, { paper: 'a4' });
    expect(withSig).toContain(`<img class="sig-img" src="${TINY_PNG}"`);
  });

  it('nothing external: no external URLs in src/href/url(), and a CSP meta that blocks fetches', () => {
    for (const s of SAMPLE_RECEIPTS) {
      const html = renderIntakeReceipt({ ...s.input, shop: { ...s.input.shop, logoDataUrl: 'https://cdn.example/logo.png' } }, { paper: s.paper });
      expect(html).not.toMatch(/(src|href)\s*=\s*["']?(https?:|\/\/)/i);
      expect(html).not.toMatch(/url\(/i);
      expect(html).not.toMatch(/<link|<script|@import/i);
      expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:;`);
    }
  });
});

describe('barcode', () => {
  it('is an inline SVG whose encoded value is the ticket number', () => {
    const html = renderIntakeReceipt(US, { paper: 'a4' });
    const m = /<div class="barcode" data-barcode-value="([^"]*)"[^>]*>(<svg[\s\S]*?<\/svg>)<\/div>/.exec(html);
    expect(m?.[1]).toBe('1042');
    // The embedded SVG is exactly bwip-js' Code 128 rendering of "1042" (and not of anything else).
    const expectedBars = toSVG({ bcid: 'code128', text: '1042', height: 11, scale: 1, includetext: false, paddingwidth: 0, paddingheight: 0 });
    const paths = (svg: string) => svg.match(/<path[^>]*>/g)?.join('');
    expect(paths(m?.[2] ?? '')).toBe(paths(expectedBars));
    expect(paths(m?.[2] ?? '')).not.toBe(paths(toSVG({ bcid: 'code128', text: '1043', height: 11, scale: 1, includetext: false })));
  });

  it('labels and the thermal receipt carry the ticket number too', () => {
    for (const s of SAMPLE_LABELS) expect(renderDeviceLabel(s.input, { size: s.size })).toContain(`data-barcode-value="${s.input.ticketNumber}"`);
    expect(renderIntakeReceipt(PK, { paper: 'thermal-80mm' })).toContain('data-barcode-value="587"');
  });

  it('sizes bars from the module count and keeps a 10-module quiet zone', () => {
    const short = code128('1042', { heightMm: 8, availableWidthMm: 46.4, moduleMm: 0.45 });
    expect(short.modules).toBe(57);
    expect(short.moduleMm).toBe(0.45);
    expect(short.widthMm).toBeCloseTo(25.65);
    const long = code128('T-1234567', { heightMm: 8, availableWidthMm: 46.4, moduleMm: 0.45 });
    expect(long.widthMm + 20 * long.moduleMm).toBeLessThanOrEqual(46.41);
    expect(() => code128('ticket\u0001', { heightMm: 8, availableWidthMm: 40 })).toThrow();
    expect(() => code128('', { heightMm: 8, availableWidthMm: 40 })).toThrow();
    expect(code128('a"b<c', { heightMm: 8, availableWidthMm: 60 }).html).toContain('data-barcode-value="a&quot;b&lt;c"');
  });
});

describe('formatting', () => {
  it('money: minor units with Intl; PKR without decimals; strings pass through', () => {
    expect(formatMoney(38924, 'USD', 'en-US')).toBe('$389.24');
    expect(formatMoney(-500, 'USD', 'en-US')).toBe('-$5.00');
    expect(formatMoney(14900, 'GBP', 'en-GB')).toBe('£149.00');
    expect(plain(formatMoney(2473000, 'PKR', 'en-PK'))).toBe('Rs 24,730');
    expect(plain(formatMoney(150050, 'PKR', 'en-PK'))).toBe('Rs 1,501');
    expect(plain(formatMoney(150049, 'PKR', 'en-PK'))).toBe('Rs 1,500');
    expect(formatMoney('USD 12', 'USD', 'en-US')).toBe('USD 12');
    expect(() => formatMoney(1.5, 'USD', 'en-US')).toThrow(/minor units/);
  });

  it('dates in the shop time zone (DST-aware)', () => {
    expect(formatDateTime('2026-07-01T12:00:00Z', 'en-GB', 'Europe/London')).toBe('01/07/2026, 13:00');
    expect(formatDateTime('2026-12-01T12:00:00Z', 'en-GB', 'Europe/London')).toBe('01/12/2026, 12:00');
    expect(formatDateTime(new Date('2026-12-01T05:30:00Z'), 'en-US', 'America/Los_Angeles', true)).toBe('Mon, 11/30/2026, 9:30 PM');
  });
});
