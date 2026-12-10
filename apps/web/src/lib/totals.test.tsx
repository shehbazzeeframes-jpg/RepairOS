import { computeLine, computeTicketTotals, type CurrencyCode, type LineInput, type TaxClass } from '@repairos/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TotalsBlock } from '@/components/quote/QuoteParts';
import { quoteFor } from './print-mapping';
import { grossSubtotalOf, rowsSum, totalsRows, type TotalsView } from './totals';

type L = LineInput & { rateName: string | null };

/** Totals exactly as the API builds them (contracts engine), without `grossSubtotalMinor` unless asked. */
function totals(lines: L[], currency: CurrencyCode, pricesIncludeTax: boolean, withGross = false): TotalsView {
  const computed = lines.map((l) => ({ ...computeLine(l, { currency, pricesIncludeTax }), taxClass: l.taxClass, taxRateName: l.rateName }));
  const t = { currency, pricesIncludeTax, ...computeTicketTotals(computed) };
  return withGross ? { ...t, grossSubtotalMinor: computed.reduce((s, c) => s + c.grossMinor, 0) } : t;
}
const line = (unitPriceMinor: number, quantity: number, taxClass: TaxClass, rateMilliPct: number, rateName: string | null, extra: Partial<LineInput> = {}): L => ({
  unitPriceMinor,
  quantity,
  taxClass,
  rateMilliPct,
  rateName,
  ...extra,
});

const US = totals(
  [
    line(12999, 1, 'SERVICES', 8875, 'Sales tax'),
    line(1995, 3, 'GOODS', 8875, 'Sales tax'),
    line(1000, 1, 'GOODS', 8875, 'Sales tax', { discountPercentBp: 1000 }),
  ],
  'USD',
  false,
);
const UK = totals(
  [line(12999, 1, 'SERVICES', 20000, 'VAT', { discountPercentBp: 1000 }), line(2400, 2, 'GOODS', 20000, 'VAT'), line(500, 1, 'EXEMPT', 0, null)],
  'GBP',
  true,
);
const PK = totals(
  [line(499900, 1, 'SERVICES', 16000, 'Punjab sales tax on services'), line(125000, 1, 'GOODS', 18000, 'GST'), line(99900, 1, 'GOODS', 18000, 'GST', { discountPercentBp: 700 })],
  'PKR',
  false,
);

describe('totals rows (decision M1)', () => {
  it.each([
    ['US exclusive', US, 'en-US'],
    ['UK inclusive', UK, 'en-GB'],
    ['PK exclusive, two rates', PK, 'en-PK'],
  ] as const)('%s: the displayed rows add up to the total, with a discount', (_, t, locale) => {
    expect(t.discountTotalMinor).toBeGreaterThan(0);
    const rows = totalsRows(t, locale);
    expect(rowsSum(rows)).toBe(t.totalMinor);
    // The print mapping shows the same numbers: subtotal − discount + added taxes = total.
    const q = quoteFor({ source: 'lines', lines: [], totals: t, estimate: null }, locale)!;
    const added = q.taxes.filter((x) => !x.included).reduce((s, x) => s + Number(x.amount), 0);
    expect(Number(q.subtotal) - Number(q.discount ?? 0) + added).toBe(Number(q.total));
  });

  it('US: Subtotal (gross) / Discount / Sales tax / Total', () => {
    expect(totalsRows(US, 'en-US').map((r) => [r.label, r.amountMinor])).toEqual([
      ['Subtotal', 19984],
      ['Discount', 100],
      ['Sales tax 8.875%', 1765],
      ['Total', 21649],
    ]);
  });

  it('UK: Subtotal / Discount / Total, then "Includes VAT 20%" (not added)', () => {
    expect(totalsRows(UK, 'en-GB').map((r) => [r.label, r.amountMinor, r.sign])).toEqual([
      ['Subtotal', 12999 + 4800 + 500, 1],
      ['Discount', 1300, -1],
      ['Total', 16999, 0],
      ['Includes VAT 20%', UK.taxTotalMinor, 0],
    ]);
  });

  it('PK: one row per rate, highest first; whole rupees', () => {
    const rows = totalsRows(PK, 'en-PK');
    expect(rows.map((r) => r.label)).toEqual(['Subtotal', 'Discount', 'GST 18%', 'Punjab sales tax on services 16%', 'Total']);
    expect(rows.every((r) => r.amountMinor % 100 === 0)).toBe(true);
  });

  it("uses the API's grossSubtotalMinor when sent, and the fallback agrees with it", () => {
    for (const [lines, cur, incl] of [
      [[line(12999, 2, 'SERVICES', 20000, 'VAT', { discountMinor: 999 })], 'GBP', true],
      [[line(4999, 3, 'GOODS', 8250, 'Sales tax', { discountPercentBp: 1500 })], 'USD', false],
    ] as const) {
      const withGross = totals([...lines], cur, incl, true);
      const { grossSubtotalMinor, ...without } = withGross;
      expect(grossSubtotalOf(without)).toBe(grossSubtotalMinor);
      expect(grossSubtotalOf({ ...without, grossSubtotalMinor: 1 })).toBe(1);
    }
  });

  it('TotalsBlock renders the rows in order on the staff panel and the public page', () => {
    const money = (n: number) => `£${(n / 100).toFixed(2)}`;
    for (const variant of ['staff', 'customer'] as const) {
      const text = renderToStaticMarkup(<TotalsBlock totals={UK} money={money} locale="en-GB" variant={variant} />).replace(/<[^>]+>/g, '|');
      const order = ['Subtotal', '£182.99', 'Discount', '−£13.00', 'Total', '£169.99', 'Includes VAT 20%'].map((s) => text.indexOf(s));
      expect(order.every((i) => i >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    }
  });
});
