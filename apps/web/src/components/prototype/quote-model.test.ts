import { describe, expect, it } from 'vitest';
import {
  MARKETS,
  SCENARIOS,
  computeLineMock,
  computeTotalsMock,
  quoteSignature,
  roundHalfUpDiv,
} from './quote-model';

const excl = { inclusive: false, wholeUnits: false };
const incl = { inclusive: true, wholeUnits: false };
const pkr = { inclusive: false, wholeUnits: true };
const line = (unit: number, rate: number, qty = 1, discount = 0) => ({
  unitPriceMinor: unit,
  quantity: qty,
  discountMinor: discount,
  rateMilliPct: rate,
});

describe('inline tax mock follows the LI3.8 vectors', () => {
  it('half-up at exactly .5', () => {
    expect(roundHalfUpDiv(5, 10)).toBe(1);
    expect(roundHalfUpDiv(4, 10)).toBe(0);
    expect(roundHalfUpDiv(15, 10, 1)).toBe(2);
  });

  it('US 8.875% exclusive with odd cents', () => {
    expect(computeLineMock(line(12999, 8875), excl)).toEqual({
      grossMinor: 12999,
      netMinor: 12999,
      taxMinor: 1154,
      totalMinor: 14153,
    });
  });

  it('UK 20% inclusive £129.99 → net 108.33, VAT 21.66', () => {
    expect(computeLineMock(line(12999, 20000), incl)).toMatchObject({
      netMinor: 10833,
      taxMinor: 2166,
      totalMinor: 12999,
    });
  });

  it('PK Rs 4,999 × 16% = 799.84 → Rs 800 (whole rupees)', () => {
    expect(computeLineMock(line(499900, 16000), pkr)).toMatchObject({
      taxMinor: 80000,
      totalMinor: 579900,
    });
  });

  it('discount, quantity 3, 0% and inclusive 100% discount', () => {
    expect(computeLineMock(line(1000, 20000, 3, 500), excl)).toMatchObject({
      netMinor: 2500,
      taxMinor: 500,
    });
    expect(computeLineMock(line(1000, 0, 1), excl).taxMinor).toBe(0);
    expect(computeLineMock(line(5000, 20000, 1, 5000), incl)).toMatchObject({
      netMinor: 0,
      taxMinor: 0,
      totalMinor: 0,
    });
  });
});

describe('scenarios', () => {
  it('US: screen + included part + 2 protectors with a 10% discount', () => {
    const s = SCENARIOS.US;
    const t = computeTotalsMock(s.lines(), excl);
    // 179.00 + 0 + (29.98 − 3.00) = 205.98; tax 15.89 + 0 + 2.39 = 18.28
    expect(t).toEqual({
      subtotalMinor: 20598,
      discountTotalMinor: 300,
      taxLines: [{ name: 'NY sales tax', rateMilliPct: 8875, amountMinor: 1828 }],
      totalMinor: 22426,
    });
  });

  it('UK: inclusive VAT, a free diagnostic and a custom line', () => {
    const t = computeTotalsMock(SCENARIOS.GB.lines(), incl);
    expect(t.totalMinor).toBe(12999 + 1500);
    expect(t.taxLines).toEqual([{ name: 'VAT', rateMilliPct: 20000, amountMinor: 2166 + 250 }]);
  });

  it('PK: two rates, highest first, every amount whole rupees', () => {
    const t = computeTotalsMock(SCENARIOS.PK.lines(), pkr);
    expect(t.taxLines.map((x) => x.name)).toEqual(['GST', 'Punjab sales tax on services']);
    // GST: 18,500 × 18% = 3,330 and 450 × 18% = 81 → 3,411; services 4,999 × 16% → 800
    expect(t.taxLines.map((x) => x.amountMinor)).toEqual([341100, 80000]);
    expect(t.totalMinor % 100).toBe(0);
    expect(t.totalMinor).toBe(499900 + 1850000 + 45000 + 341100 + 80000);
    expect(MARKETS.PK.wholeUnits).toBe(true);
  });

  it('a quote signature changes when a line changes (QA4)', () => {
    const lines = SCENARIOS.US.lines();
    const before = quoteSignature(lines);
    expect(quoteSignature(lines.map((l, i) => (i === 0 ? { ...l, quantity: 2 } : l)))).not.toBe(
      before,
    );
  });
});
