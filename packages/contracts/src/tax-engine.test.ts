import { describe, expect, it } from 'vitest';
import {
  type EngineOptions,
  type LineInput,
  type TotalsLine,
  MAX_TICKET_TOTAL_MINOR,
  QuoteTotals,
  computeLine,
  computeTicketTotals,
  discountFromPercent,
  lineInputProblem,
  lineLimitProblem,
  pickLineRate,
  roundHalfUpDiv,
  roundingUnitMinor,
  ticketTotalProblem,
  withGrossSubtotal,
} from './index';

const US: EngineOptions = { pricesIncludeTax: false, currency: 'USD' };
const UK: EngineOptions = { pricesIncludeTax: true, currency: 'GBP' };
const PK: EngineOptions = { pricesIncludeTax: false, currency: 'PKR' };
const PK_INCL: EngineOptions = { pricesIncludeTax: true, currency: 'PKR' };

const line = (unitPriceMinor: number, rateMilliPct: number, extra: Partial<LineInput> = {}): LineInput => ({
  quantity: 1,
  unitPriceMinor,
  rateMilliPct,
  taxClass: 'SERVICES',
  ...extra,
});

/** Stored line = engine output + the snapshot fields the totals need. */
function stored(input: LineInput, opts: EngineOptions, taxRateName: string | null): TotalsLine {
  const a = computeLine(input, opts);
  return { ...a, taxClass: input.taxClass, taxRateName: input.taxClass === 'EXEMPT' ? null : taxRateName };
}

describe('roundHalfUpDiv', () => {
  it('rounds half up to the unit', () => {
    expect(roundHalfUpDiv(5n, 10n)).toBe(1); // 0.5 → 1
    expect(roundHalfUpDiv(4n, 10n)).toBe(0); // 0.4 → 0
    expect(roundHalfUpDiv(15n, 10n)).toBe(2); // 1.5 → 2
    expect(roundHalfUpDiv(79_984n, 1n, 100)).toBe(80_000); // Rs 799.84 → Rs 800
    expect(roundHalfUpDiv(79_949n, 1n, 100)).toBe(79_900);
    expect(roundHalfUpDiv(79_950n, 1n, 100)).toBe(80_000); // exactly half a rupee → up
    expect(roundHalfUpDiv(0n, 7n)).toBe(0);
  });
  it('rejects a negative numerator or non-positive denominator', () => {
    expect(() => roundHalfUpDiv(-1n, 1n)).toThrow(RangeError);
    expect(() => roundHalfUpDiv(1n, 0n)).toThrow(RangeError);
  });
  it('rounding unit: PKR whole rupees, others 1 minor unit (B6)', () => {
    expect(roundingUnitMinor('PKR')).toBe(100);
    expect(roundingUnitMinor('USD')).toBe(1);
    expect(roundingUnitMinor('GBP')).toBe(1);
  });
});

describe('computeLine – exclusive (US 8.875%)', () => {
  it('odd cents: $129.99 → tax $11.54 (11.536…), total $141.53', () => {
    expect(computeLine(line(12_999, 8875), US)).toEqual({
      grossMinor: 12_999, discountMinor: 0, netMinor: 12_999, taxMinor: 1154, totalMinor: 14_153, rateMilliPct: 8875,
    });
  });
  it('quantity 3: 3 × $19.99 = $59.97, tax 5.322… → $5.32', () => {
    expect(computeLine(line(1999, 8875, { quantity: 3, taxClass: 'GOODS' }), US)).toMatchObject({
      grossMinor: 5997, netMinor: 5997, taxMinor: 532, totalMinor: 6529,
    });
  });
  it('discount then tax: $100 − $10 = $90, tax 7.9875 → $7.99', () => {
    expect(computeLine(line(10_000, 8875, { discountMinor: 1000 }), US)).toMatchObject({
      grossMinor: 10_000, discountMinor: 1000, netMinor: 9000, taxMinor: 799, totalMinor: 9799,
    });
  });
  it('half-up at exactly .5 of a cent', () => {
    expect(computeLine(line(50, 1000), US).taxMinor).toBe(1); // 0.5 → 1
    expect(computeLine(line(150, 1000), US).taxMinor).toBe(2); // 1.5 → 2
    expect(computeLine(line(149, 1000), US).taxMinor).toBe(1); // 1.49 → 1
  });
  it('0% rate (US state without labour tax) and exempt', () => {
    expect(computeLine(line(5000, 0), US)).toMatchObject({ taxMinor: 0, totalMinor: 5000, rateMilliPct: 0 });
    expect(computeLine(line(5000, 8875, { taxClass: 'EXEMPT' }), US)).toMatchObject({ taxMinor: 0, totalMinor: 5000, rateMilliPct: 0 });
  });
  it('included part at price 0', () => {
    expect(computeLine(line(0, 8875, { quantity: 2, taxClass: 'GOODS' }), US)).toEqual({
      grossMinor: 0, discountMinor: 0, netMinor: 0, taxMinor: 0, totalMinor: 0, rateMilliPct: 8875,
    });
  });
});

describe('computeLine – inclusive (UK 20% VAT)', () => {
  it('£129.99 incl. VAT → net £108.33, VAT £21.66 (story LI3.8)', () => {
    expect(computeLine(line(12_999, 20_000), UK)).toEqual({
      grossMinor: 12_999, discountMinor: 0, netMinor: 10_833, taxMinor: 2166, totalMinor: 12_999, rateMilliPct: 20_000,
    });
  });
  it('total always equals the inclusive price, net + tax = total', () => {
    for (let p = 1; p <= 2000; p += 7) {
      const a = computeLine(line(p, 20_000), UK);
      expect(a.totalMinor).toBe(p);
      expect(a.netMinor + a.taxMinor).toBe(a.totalMinor);
    }
  });
  it('10% discount (from percent) then VAT back-calculated', () => {
    const discount = discountFromPercent(12_999, 1000, 'GBP');
    expect(discount).toBe(1300); // 1299.9 → 1300
    expect(computeLine(line(12_999, 20_000, { discountMinor: discount }), UK)).toMatchObject({
      grossMinor: 12_999, discountMinor: 1300, netMinor: 9749, taxMinor: 1950, totalMinor: 11_699,
    });
  });
  it('100% discount → everything 0 (allowed with a reason, §2.4)', () => {
    expect(computeLine(line(12_999, 20_000, { discountMinor: 12_999 }), UK)).toMatchObject({ netMinor: 0, taxMinor: 0, totalMinor: 0 });
  });
  it('exempt inclusive line has no VAT', () => {
    expect(computeLine(line(5000, 20_000, { taxClass: 'EXEMPT' }), UK)).toMatchObject({ netMinor: 5000, taxMinor: 0, totalMinor: 5000 });
  });
  it('half-up when the back-calculated net is exactly .5', () => {
    // 3 incl. 20%: net = 2.5 → 3, tax 0
    expect(computeLine(line(3, 20_000), UK)).toMatchObject({ netMinor: 3, taxMinor: 0 });
  });
});

describe('computeLine – PK whole rupees (GST 18% goods + 16% services)', () => {
  it('Rs 4,999 × 16% = 799.84 → Rs 800 (story LI3.8)', () => {
    expect(computeLine(line(499_900, 16_000), PK)).toEqual({
      grossMinor: 499_900, discountMinor: 0, netMinor: 499_900, taxMinor: 80_000, totalMinor: 579_900, rateMilliPct: 16_000,
    });
  });
  it('Rs 2,500 part × 18% GST = Rs 450', () => {
    expect(computeLine(line(250_000, 18_000, { taxClass: 'GOODS' }), PK)).toMatchObject({ taxMinor: 45_000, totalMinor: 295_000 });
  });
  it('Rs 1,234 × 18% = 222.12 → Rs 222; half a rupee rounds up', () => {
    expect(computeLine(line(123_400, 18_000, { taxClass: 'GOODS' }), PK).taxMinor).toBe(22_200);
    expect(computeLine(line(5000, 1000), PK).taxMinor).toBe(100); // Rs 50 × 1% = Rs 0.50 → Rs 1
    expect(computeLine(line(4900, 1000), PK).taxMinor).toBe(0); // Rs 0.49 → Rs 0
  });
  it('every amount is a whole rupee, inclusive too', () => {
    for (let rupees = 1; rupees <= 3000; rupees += 13) {
      for (const opts of [PK, PK_INCL]) {
        const a = computeLine(line(rupees * 100, 16_000, { quantity: 3, discountMinor: 100 }), opts);
        for (const v of [a.grossMinor, a.netMinor, a.taxMinor, a.totalMinor]) expect(v % 100).toBe(0);
      }
    }
  });
  it('percent discounts on PKR round to whole rupees', () => {
    expect(discountFromPercent(499_900, 1000, 'PKR')).toBe(50_000); // 499.90 → Rs 500
    expect(discountFromPercent(499_900, 10_000, 'PKR')).toBe(499_900);
  });
  it('R16: a percentage discount computed by the engine is whole rupees, and so is everything derived', () => {
    // Rs 4,999 − 7.5% = 374.925 → Rs 375 discount; net Rs 4,624; 16% = 739.84 → Rs 740
    expect(computeLine(line(499_900, 16_000, { discountPercentBp: 750 }), PK)).toEqual({
      grossMinor: 499_900, discountMinor: 37_500, netMinor: 462_400, taxMinor: 74_000, totalMinor: 536_400, rateMilliPct: 16_000,
    });
    // inclusive PK: Rs 1,999 × 3 − 12.5% = 749.625 → Rs 750; after Rs 5,247; net 5247/1.18 = 4446.6 → Rs 4,447
    expect(computeLine(line(199_900, 18_000, { quantity: 3, discountPercentBp: 1250, taxClass: 'GOODS' }), PK_INCL)).toEqual({
      grossMinor: 599_700, discountMinor: 75_000, netMinor: 444_700, taxMinor: 80_000, totalMinor: 524_700, rateMilliPct: 18_000,
    });
    for (let bp = 1; bp <= 10_000; bp += 37) {
      for (const opts of [PK, PK_INCL]) {
        const a = computeLine(line(123_400, 16_000, { quantity: 7, discountPercentBp: bp }), opts);
        for (const v of [a.discountMinor, a.netMinor, a.taxMinor, a.totalMinor]) expect(v % 100).toBe(0);
      }
    }
  });
  it('percent vs amount: an explicit amount wins; USD percent rounds to the cent; bad percent rejected', () => {
    expect(computeLine(line(12_999, 8875, { discountPercentBp: 1000 }), US).discountMinor).toBe(1300);
    expect(computeLine(line(12_999, 8875, { discountPercentBp: 1000, discountMinor: 500 }), US).discountMinor).toBe(500);
    expect(lineInputProblem(line(100, 0, { discountPercentBp: 10_001 }), US)).toBe('Use a discount from 0.01% to 100%');
    expect(computeLine(line(12_999, 20_000, { discountPercentBp: 10_000 }), UK)).toMatchObject({ discountMinor: 12_999, totalMinor: 0 });
  });
  it('rejects paisa amounts in PKR', () => {
    expect(lineInputProblem(line(499_950, 16_000), PK)).toBe('Use a whole amount');
    expect(lineInputProblem(line(499_900, 16_000, { discountMinor: 50 }), PK)).toBe('Use a whole amount');
  });
});

describe('lineInputProblem / limits', () => {
  it('validates quantity, price, discount and rate', () => {
    expect(lineInputProblem(line(100, 0, { quantity: 0 }), US)).toBe('Use a quantity from 1 to 999');
    expect(lineInputProblem(line(100, 0, { quantity: 1000 }), US)).toBe('Use a quantity from 1 to 999');
    expect(lineInputProblem(line(100, 0, { quantity: 1.5 }), US)).toBe('Use a quantity from 1 to 999');
    expect(lineInputProblem(line(-1, 0), US)).toBe('Enter a price from 0 to 1,000,000');
    expect(lineInputProblem(line(100, 0, { discountMinor: 101 }), US)).toBe("Discount can't be more than the line amount");
    expect(lineInputProblem(line(100, 0, { discountMinor: -1 }), US)).toBe('Enter a discount of 0 or more');
    expect(lineInputProblem(line(100, 100_001), US)).toBe('Invalid tax rate');
    expect(lineInputProblem(line(100, 8875, { quantity: 999 }), US)).toBeNull();
    expect(() => computeLine(line(100, 0, { quantity: 0 }), US)).toThrow(RangeError);
  });
  it('no precision loss at the extremes (BigInt), limit helpers flag them', () => {
    const a = computeLine(line(100_000_000, 100_000, { quantity: 999 }), US);
    expect(a.grossMinor).toBe(99_900_000_000);
    expect(a.taxMinor).toBe(99_900_000_000);
    expect(lineLimitProblem(a)).toBe("A line can't be more than 1,000,000");
    expect(lineLimitProblem(computeLine(line(100_000_000, 0), US))).toBeNull();
    expect(ticketTotalProblem({ totalMinor: MAX_TICKET_TOTAL_MINOR })).toBeNull();
    expect(ticketTotalProblem({ totalMinor: MAX_TICKET_TOTAL_MINOR + 1 })).not.toBeNull();
  });
  it('discountFromPercent never exceeds the gross and rejects bad percentages', () => {
    expect(discountFromPercent(999, 10_000, 'USD')).toBe(999);
    expect(discountFromPercent(1, 5000, 'USD')).toBe(1); // 0.5 → 1
    expect(() => discountFromPercent(100, 10_001, 'USD')).toThrow(RangeError);
  });
});

describe('computeTicketTotals', () => {
  it('PK worked example: service Rs 4,999 @16% + part Rs 2,500 @18% GST', () => {
    const t = computeTicketTotals([
      stored(line(499_900, 16_000), PK, 'Sales tax on services'),
      stored(line(250_000, 18_000, { taxClass: 'GOODS' }), PK, 'GST'),
    ]);
    expect(t).toEqual({
      grossSubtotalMinor: 749_900,
      subtotalMinor: 749_900,
      discountTotalMinor: 0,
      taxTotalMinor: 125_000,
      taxLines: [
        { name: 'GST', rateMilliPct: 18_000, netMinor: 250_000, taxMinor: 45_000 },
        { name: 'Sales tax on services', rateMilliPct: 16_000, netMinor: 499_900, taxMinor: 80_000 },
      ],
      totalMinor: 874_900,
      exemptNetMinor: 0,
      lineCount: 2,
    });
  });

  it('UK worked example: screen £129.99 − 10% + included part + exempt line', () => {
    const t = computeTicketTotals([
      stored(line(12_999, 20_000, { discountMinor: 1300 }), UK, 'VAT'),
      stored(line(0, 20_000, { taxClass: 'GOODS', quantity: 2 }), UK, 'VAT'),
      stored(line(2500, 20_000, { taxClass: 'EXEMPT' }), UK, 'VAT'),
    ]);
    expect(t.subtotalMinor).toBe(9749 + 0 + 2500);
    expect(t.discountTotalMinor).toBe(1300);
    expect(t.taxLines).toEqual([{ name: 'VAT', rateMilliPct: 20_000, netMinor: 9749, taxMinor: 1950 }]);
    expect(t.taxTotalMinor).toBe(1950);
    expect(t.exemptNetMinor).toBe(2500);
    expect(t.totalMinor).toBe(11_699 + 2500);
    expect(t.subtotalMinor + t.taxTotalMinor).toBe(t.totalMinor);
  });

  it('US worked example: two rates, 0% labour row is kept, sorted by rate', () => {
    const t = computeTicketTotals([
      stored(line(8999, 0), US, 'Labour'),
      stored(line(4999, 8875, { taxClass: 'GOODS', quantity: 2 }), US, 'Sales tax'),
    ]);
    expect(t.taxLines.map((r) => [r.name, r.rateMilliPct, r.taxMinor])).toEqual([
      ['Sales tax', 8875, 887],
      ['Labour', 0, 0],
    ]);
    expect(t.totalMinor).toBe(8999 + 9998 + 887);
  });

  it('same rate value with different names stays as two rows', () => {
    const t = computeTicketTotals([stored(line(100, 20_000), UK, 'VAT'), stored(line(100, 20_000), UK, 'VAT (old)')]);
    expect(t.taxLines).toHaveLength(2);
  });

  it('empty ticket → zeros', () => {
    expect(computeTicketTotals([])).toEqual({
      grossSubtotalMinor: 0, subtotalMinor: 0, discountTotalMinor: 0, taxTotalMinor: 0, taxLines: [], totalMinor: 0, exemptNetMinor: 0, lineCount: 0,
    });
  });

  it('per-line rounding: totals are the sum of the lines, never re-rounded (no drift)', () => {
    // three 10¢ lines at 5%: each 0.5¢ → 1¢. Re-rounding the aggregate (30¢ × 5% = 1.5¢ → 2¢) would not add up.
    const lines = [1, 2, 3].map(() => stored(line(10, 5000), US, 'Sales tax'));
    const t = computeTicketTotals(lines);
    expect(t.taxTotalMinor).toBe(3);
    expect(t.taxLines[0]?.taxMinor).toBe(3);
    expect(t.totalMinor).toBe(33);
  });

  it('property: for random tickets every total equals the sum of its lines (all markets)', () => {
    let seed = 42;
    const rnd = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const rates = [0, 8875, 16_000, 18_000, 20_000];
    for (let i = 0; i < 300; i++) {
      for (const opts of [US, UK, PK, PK_INCL]) {
        const unit = roundingUnitMinor(opts.currency);
        const lines: TotalsLine[] = [];
        const n = 1 + rnd(8);
        for (let j = 0; j < n; j++) {
          const unitPrice = rnd(50_000) * unit;
          const quantity = 1 + rnd(5);
          const gross = unitPrice * quantity;
          const discount = gross === 0 ? 0 : Math.floor(rnd(gross + 1) / unit) * unit;
          const taxClass = (['GOODS', 'SERVICES', 'EXEMPT'] as const)[rnd(3)]!;
          const rate = rates[rnd(rates.length)]!;
          lines.push(stored({ quantity, unitPriceMinor: unitPrice, discountMinor: discount, taxClass, rateMilliPct: rate }, opts, `R${rate}`));
        }
        const t = computeTicketTotals(lines);
        const sum = (k: 'netMinor' | 'taxMinor' | 'totalMinor' | 'discountMinor') => lines.reduce((s, l) => s + l[k], 0);
        expect(t.subtotalMinor).toBe(sum('netMinor'));
        expect(t.taxTotalMinor).toBe(sum('taxMinor'));
        expect(t.totalMinor).toBe(sum('totalMinor'));
        expect(t.discountTotalMinor).toBe(sum('discountMinor'));
        expect(t.subtotalMinor + t.taxTotalMinor).toBe(t.totalMinor);
        // Review M1: the displayed rows add up.
        if (opts.pricesIncludeTax) expect(t.grossSubtotalMinor - t.discountTotalMinor).toBe(t.totalMinor);
        else expect(t.grossSubtotalMinor - t.discountTotalMinor + t.taxTotalMinor).toBe(t.totalMinor);
        expect(t.taxLines.reduce((s, r) => s + r.taxMinor, 0)).toBe(t.taxTotalMinor);
        expect(t.taxLines.reduce((s, r) => s + r.netMinor, 0) + t.exemptNetMinor).toBe(t.subtotalMinor);
        if (unit === 100) expect(t.totalMinor % 100).toBe(0);
      }
    }
  });

  it('the wire schema accepts the engine output', () => {
    const t = computeTicketTotals([stored(line(12_999, 20_000), UK, 'VAT')]);
    expect(QuoteTotals.parse({ ...t, currency: 'GBP', pricesIncludeTax: true })).toMatchObject({ totalMinor: 12_999 });
  });
});

describe('displayed totals add up (review M1: grossSubtotalMinor)', () => {
  /** The rows a customer sees, by price mode (DECISIONS 2026-12-09, totals M1). */
  function displayedRowsSum(t: ReturnType<typeof computeTicketTotals>, inclusive: boolean): number {
    return inclusive ? t.grossSubtotalMinor - t.discountTotalMinor : t.grossSubtotalMinor - t.discountTotalMinor + t.taxTotalMinor;
  }

  it('US exclusive (8.875%): Subtotal $259.98 − Discount $20.00 + Tax $21.30 = Total $261.28', () => {
    const lines = [
      stored(line(12_999, 8875, { quantity: 2, discountMinor: 2000 }), US, 'Sales tax'),
      stored(line(0, 8875), US, 'Sales tax'),
    ];
    const t = computeTicketTotals(lines);
    expect(t.grossSubtotalMinor).toBe(25_998);
    expect(t.discountTotalMinor).toBe(2000);
    expect(t.taxTotalMinor).toBe(2130); // 239.98 × 8.875% = 21.298… → 21.30
    expect(t.totalMinor).toBe(26_128);
    expect(displayedRowsSum(t, false)).toBe(t.totalMinor);
    // The old Subtotal (net, after discount) shown above a Discount row did not add up:
    expect(t.subtotalMinor - t.discountTotalMinor + t.taxTotalMinor).not.toBe(t.totalMinor);
  });

  it('UK inclusive (VAT 20%): Subtotal £199.00 − Discount £19.90 = Total £179.10, includes VAT £29.85', () => {
    const t = computeTicketTotals([stored(line(19_900, 20_000, { discountPercentBp: 1000 }), UK, 'VAT'), stored(line(1500, 0, { taxClass: 'EXEMPT' }), UK, 'VAT')]);
    expect(t.grossSubtotalMinor).toBe(21_400);
    expect(t.discountTotalMinor).toBe(1990);
    expect(t.totalMinor).toBe(19_410);
    expect(t.taxTotalMinor).toBe(2985); // 179.10 / 1.2 = 149.25 → VAT 29.85
    expect(displayedRowsSum(t, true)).toBe(t.totalMinor);
  });

  it('PK exclusive (GST 18% / services 16%), whole rupees: Rs 24,999 × 2 − 12.5% + tax adds up', () => {
    const t = computeTicketTotals([
      stored(line(2_499_900, 18_000, { quantity: 2, discountPercentBp: 1250, taxClass: 'GOODS' }), PK, 'GST'),
      stored(line(149_900, 16_000), PK, 'Sales tax on services'),
    ]);
    expect(t.grossSubtotalMinor).toBe(5_149_700);
    expect(t.discountTotalMinor).toBe(625_000); // 12.5% of Rs 49,998 = 6,249.75 → Rs 6,250
    for (const v of [t.grossSubtotalMinor, t.discountTotalMinor, t.taxTotalMinor, t.totalMinor]) expect(v % 100).toBe(0);
    expect(displayedRowsSum(t, false)).toBe(t.totalMinor);
  });

  it('PK inclusive, whole rupees: gross − discount = total', () => {
    const t = computeTicketTotals([stored(line(799_900, 18_000, { quantity: 3, discountPercentBp: 333 }), PK_INCL, 'GST')]);
    expect(t.grossSubtotalMinor).toBe(2_399_700);
    expect(t.discountTotalMinor % 100).toBe(0);
    expect(t.totalMinor % 100).toBe(0);
    expect(displayedRowsSum(t, true)).toBe(t.totalMinor);
  });

  it('withGrossSubtotal: old revision snapshots get it from their lines; new ones are kept', () => {
    const { grossSubtotalMinor: _g, ...old } = { ...computeTicketTotals([stored(line(1000, 0, { quantity: 3 }), US, 'Tax')]), currency: 'USD' as const, pricesIncludeTax: false };
    expect(withGrossSubtotal(old, [{ grossMinor: 3000 }]).grossSubtotalMinor).toBe(3000);
    expect(withGrossSubtotal({ ...old, grossSubtotalMinor: 7 }, [{ grossMinor: 3000 }]).grossSubtotalMinor).toBe(7);
  });
});

describe('pickLineRate (LI3.2)', () => {
  const rates = [
    { id: 'gst', name: 'GST', rateMilliPct: 18_000, isDefaultGoods: true, isDefaultServices: false, archivedAt: null },
    { id: 'pst', name: 'Sales tax on services', rateMilliPct: 16_000, isDefaultGoods: false, isDefaultServices: true, archivedAt: null },
    { id: 'ict', name: 'ICT services', rateMilliPct: 15_000, isDefaultGoods: false, isDefaultServices: false, archivedAt: null },
    { id: 'old', name: 'Old', rateMilliPct: 17_000, isDefaultGoods: false, isDefaultServices: false, archivedAt: '2026-01-01T00:00:00.000Z' },
  ];
  it('class default, override, archived override falls back, exempt has no rate', () => {
    expect(pickLineRate('GOODS', rates)).toEqual({ taxRateId: 'gst', taxRateName: 'GST', rateMilliPct: 18_000 });
    expect(pickLineRate('SERVICES', rates)).toEqual({ taxRateId: 'pst', taxRateName: 'Sales tax on services', rateMilliPct: 16_000 });
    expect(pickLineRate('SERVICES', rates, 'ict')?.taxRateId).toBe('ict');
    expect(pickLineRate('SERVICES', rates, 'old')?.taxRateId).toBe('pst');
    expect(pickLineRate('EXEMPT', rates, 'ict')).toEqual({ taxRateId: null, taxRateName: null, rateMilliPct: 0 });
  });
  it('no default for the class → null (API 409 TAX_RATE_MISSING)', () => {
    expect(pickLineRate('GOODS', rates.filter((r) => r.id !== 'gst'))).toBeNull();
  });
});
