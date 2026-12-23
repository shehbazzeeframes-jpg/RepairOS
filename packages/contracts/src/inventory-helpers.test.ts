import { describe, expect, it } from 'vitest';
import {
  barcodeFitsLabel,
  barcodeSpreadsheetProblem,
  barcodeVariants,
  code128Modules,
  digestDecision,
  displayAverageCost,
  formatSku,
  isLowStock,
  lowStockDigestHash,
  matchesStockFilter,
  normaliseBarcode,
  onOrder,
  stockStatus,
  stockValueMinor,
  suggestReorderQty,
  suggestSku,
  ticketMargin,
  weightedAverageCost,
} from './index';

describe('stockStatus / isLowStock (SL3, C7, C22)', () => {
  const p = (trackStock: boolean, onHand: number, reorderPoint: number | null) => ({ trackStock, onHand, reorderPoint });
  it('maps every state', () => {
    expect(stockStatus(p(false, -3, 2))).toBe('NOT_TRACKED');
    expect(stockStatus(p(true, -1, null))).toBe('NEGATIVE');
    expect(stockStatus(p(true, 0, null))).toBe('OUT');
    expect(stockStatus(p(true, 0, 2))).toBe('OUT');
    expect(stockStatus(p(true, 2, 2))).toBe('LOW');
    expect(stockStatus(p(true, 3, 2))).toBe('IN_STOCK');
    expect(stockStatus(p(true, 5, null))).toBe('IN_STOCK');
  });
  it('negative is always low; null reorder point is never low otherwise; untracked never low', () => {
    expect(isLowStock(p(true, -1, null))).toBe(true);
    expect(isLowStock(p(true, 0, null))).toBe(false);
    expect(isLowStock(p(true, 0, 0))).toBe(true);
    expect(isLowStock(p(true, 2, 2))).toBe(true);
    expect(isLowStock(p(true, 3, 2))).toBe(false);
    expect(isLowStock(p(false, -5, 2))).toBe(false);
  });
  it('stock filters ("low" includes negative)', () => {
    expect(matchesStockFilter(p(true, -1, null), 'low')).toBe(true);
    expect(matchesStockFilter(p(true, -1, null), 'negative')).toBe(true);
    expect(matchesStockFilter(p(true, 0, 1), 'out')).toBe(true);
    expect(matchesStockFilter(p(true, 0, 1), 'low')).toBe(true);
    expect(matchesStockFilter(p(false, 0, 1), 'untracked')).toBe(true);
    expect(matchesStockFilter(p(true, 4, 1), 'in')).toBe(true);
  });
});

describe('weightedAverageCost (§2.3.6)', () => {
  it('first receipt and unknown average take the receipt cost', () => {
    expect(weightedAverageCost({ onHandBefore: 0, avgCostMinor: null, quantity: 5, unitCostMinor: 1200 })).toBe(1200);
    expect(weightedAverageCost({ onHandBefore: 7, avgCostMinor: null, quantity: 1, unitCostMinor: 900 })).toBe(900);
  });
  it('receipt on negative or zero stock resets the average', () => {
    expect(weightedAverageCost({ onHandBefore: -2, avgCostMinor: 1000, quantity: 5, unitCostMinor: 1400 })).toBe(1400);
    expect(weightedAverageCost({ onHandBefore: 0, avgCostMinor: 1000, quantity: 5, unitCostMinor: 1400 })).toBe(1400);
  });
  it('weights by quantity and rounds half up', () => {
    expect(weightedAverageCost({ onHandBefore: 4, avgCostMinor: 1000, quantity: 4, unitCostMinor: 1400 })).toBe(1200);
    // (1×1000 + 1×1001) / 2 = 1000.5 → 1001
    expect(weightedAverageCost({ onHandBefore: 1, avgCostMinor: 1000, quantity: 1, unitCostMinor: 1001 })).toBe(1001);
    // (2×1000 + 1×1001) / 3 = 1000.33 → 1000
    expect(weightedAverageCost({ onHandBefore: 2, avgCostMinor: 1000, quantity: 1, unitCostMinor: 1001 })).toBe(1000);
  });
  it('no cost entered keeps the average (also when unknown); cost 0 is a real cost', () => {
    expect(weightedAverageCost({ onHandBefore: 3, avgCostMinor: 1500, quantity: 2, unitCostMinor: null })).toBe(1500);
    expect(weightedAverageCost({ onHandBefore: 3, avgCostMinor: null, quantity: 2, unitCostMinor: null })).toBeNull();
    expect(weightedAverageCost({ onHandBefore: 1, avgCostMinor: 1000, quantity: 1, unitCostMinor: 0 })).toBe(500);
  });
  it('PKR keeps paisa in the stored average but displays whole rupees (C15)', () => {
    // Rs 2,500 × 2 + Rs 2,600 × 1 = 7,600 / 3 = Rs 2,533.33 → stored 253333 paisa
    const avg = weightedAverageCost({ onHandBefore: 2, avgCostMinor: 250_000, quantity: 1, unitCostMinor: 260_000 });
    expect(avg).toBe(253_333);
    expect(displayAverageCost(avg!, 'PKR')).toBe(253_300);
    expect(displayAverageCost(253_350, 'PKR')).toBe(253_400);
    expect(displayAverageCost(1234, 'USD')).toBe(1234);
  });
  it('large quantities do not overflow (bigint)', () => {
    const avg = weightedAverageCost({ onHandBefore: 99_999, avgCostMinor: 100_000_000, quantity: 99_999, unitCostMinor: 99_999_999 });
    expect(avg).toBe(100_000_000); // 99_999_999.5 rounds up
    expect(stockValueMinor(99_999, 100_000_000)).toBe(9_999_900_000_000);
  });
  it('rejects bad input', () => {
    expect(() => weightedAverageCost({ onHandBefore: 0, avgCostMinor: null, quantity: 0, unitCostMinor: 1 })).toThrow(RangeError);
    expect(() => weightedAverageCost({ onHandBefore: 0, avgCostMinor: null, quantity: 1, unitCostMinor: -1 })).toThrow(RangeError);
  });
  it('stock value ignores negative on-hand and unknown cost', () => {
    expect(stockValueMinor(-3, 1000)).toBe(0);
    expect(stockValueMinor(3, null)).toBeNull();
  });
});

describe('onOrder and suggestReorderQty (LS4)', () => {
  it('sums open PO lines, clamps over-received, skips closed/cancelled', () => {
    expect(
      onOrder([
        { status: 'DRAFT', qtyOrdered: 5, qtyReceived: 0 },
        { status: 'PARTIALLY_RECEIVED', qtyOrdered: 5, qtyReceived: 3 },
        { status: 'PARTIALLY_RECEIVED', qtyOrdered: 2, qtyReceived: 4 },
        { status: 'RECEIVED', closedShort: true, qtyOrdered: 9, qtyReceived: 1 },
        { status: 'CANCELLED', qtyOrdered: 9, qtyReceived: 0 },
      ]),
    ).toBe(7);
  });
  it('story formula', () => {
    expect(suggestReorderQty({ onHand: 1, onOrder: 0, reorderPoint: 3, reorderQty: null })).toEqual({ quantity: 3, needed: 3, covered: false });
    expect(suggestReorderQty({ onHand: 1, onOrder: 0, reorderPoint: 3, reorderQty: 10 })).toEqual({ quantity: 10, needed: 3, covered: false });
    expect(suggestReorderQty({ onHand: -2, onOrder: 0, reorderPoint: null, reorderQty: null })).toEqual({ quantity: 2, needed: 2, covered: false });
    expect(suggestReorderQty({ onHand: 1, onOrder: 5, reorderPoint: 3, reorderQty: 4 })).toEqual({ quantity: 4, needed: -2, covered: true });
    expect(suggestReorderQty({ onHand: 3, onOrder: 0, reorderPoint: 3, reorderQty: null }).quantity).toBe(1);
  });
});

describe('suggestSku (PD3)', () => {
  it('pads to 5 and skips taken values case-insensitively', () => {
    expect(formatSku('P-', 42)).toBe('P-00042');
    expect(formatSku('', 123456)).toBe('123456');
    const taken = new Set(['p-00001', 'p-00002']);
    expect(suggestSku('P-', 1, (s) => taken.has(s))).toEqual({ sku: 'P-00003', number: 3, nextNumber: 4 });
    expect(suggestSku('A-', 0, () => false).sku).toBe('A-00001');
  });
});

describe('barcodes (BC1, C25)', () => {
  it('normalises scanner output', () => {
    expect(normaliseBarcode(' 0194252707234\r\n')).toBe('0194252707234');
    expect(normaliseBarcode(']E00194252707234')).toBe('0194252707234');
    expect(normaliseBarcode(']C1P-00042\t')).toBe('P-00042');
    expect(normaliseBarcode('\x02\x03')).toBe('');
  });
  it('UPC-A / EAN-13 leading-zero variants', () => {
    expect(barcodeVariants('194252707234')).toEqual(['194252707234', '0194252707234']);
    expect(barcodeVariants('0194252707234')).toEqual(['0194252707234', '194252707234']);
    expect(barcodeVariants('1194252707234')).toEqual(['1194252707234']);
    expect(barcodeVariants('P-00042')).toEqual(['P-00042']);
    expect(barcodeVariants('  ')).toEqual([]);
  });
  it('spreadsheet hints', () => {
    expect(barcodeSpreadsheetProblem('1.94253E+11')?.level).toBe('error');
    expect(barcodeSpreadsheetProblem('19425270723')?.level).toBe('warning');
    expect(barcodeSpreadsheetProblem('0194252707234')).toBeNull();
  });
  it('Code 128 width estimate and label fit (LB1.5)', () => {
    expect(code128Modules('A')).toBe(3 * 11 + 13 + 20);
    expect(code128Modules('1234')).toBe(4 * 11 + 13 + 20); // code C: 2 symbols
    expect(code128Modules('P-00042')).toBeGreaterThan(code128Modules('0000'));
    expect(barcodeFitsLabel('P-00042', '57x32')).toBe(true);
    expect(barcodeFitsLabel('0194252707234', '51x25')).toBe(true);
    expect(barcodeFitsLabel('ABCDEFGHIJKLMNOPQRSTUVWXYZ', '57x32')).toBe(false);
  });
});

describe('low-stock digest (LS3, C31, C32)', () => {
  const hash = lowStockDigestHash([
    { productId: 'b', onHand: 1 },
    { productId: 'a', onHand: -1 },
  ]);
  it('hash is order-independent and changes with on-hand', () => {
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(lowStockDigestHash([{ productId: 'a', onHand: -1 }, { productId: 'b', onHand: 1 }])).toBe(hash);
    expect(lowStockDigestHash([{ productId: 'a', onHand: -2 }, { productId: 'b', onHand: 1 }])).not.toBe(hash);
  });
  const base = {
    timezone: 'Asia/Karachi',
    lastDigestLocalDate: null,
    lastDigestAt: null,
    lastDigestHash: null,
    currentHash: hash,
    lowCount: 2,
    mode: 'hourly' as const,
  };
  it('hourly: first run at or after 08:00 shop time, once per local date', () => {
    expect(digestDecision({ ...base, now: new Date('2026-12-23T02:30:00Z') })).toEqual({ send: false, reason: 'too_early' }); // 07:30 PKT
    expect(digestDecision({ ...base, now: new Date('2026-12-23T03:00:00Z') })).toEqual({ send: true, localDate: '2026-12-23' });
    expect(digestDecision({ ...base, now: new Date('2026-12-23T10:00:00Z'), lastDigestLocalDate: '2026-12-23' })).toEqual({ send: false, reason: 'already_sent_today' });
  });
  it('catch-up (daily cron): ≥ 20 h since the last digest', () => {
    const now = new Date('2026-12-23T03:17:00Z');
    expect(digestDecision({ ...base, mode: 'catchup', now, lastDigestLocalDate: '2026-12-22', lastDigestAt: new Date('2026-12-22T12:00:00Z'), lastDigestHash: 'x' })).toEqual({ send: false, reason: 'too_recent' });
    expect(digestDecision({ ...base, mode: 'catchup', now, lastDigestLocalDate: '2026-12-22', lastDigestAt: new Date('2026-12-22T03:17:00Z'), lastDigestHash: 'x' }).send).toBe(true);
  });
  it('US shop on the 03:17 UTC cron gets the previous evening local date (DST-safe local date key)', () => {
    const d = digestDecision({ ...base, timezone: 'America/New_York', mode: 'catchup', now: new Date('2026-07-01T03:17:00Z') });
    expect(d).toEqual({ send: true, localDate: '2026-06-30' });
  });
  it('noise rule: identical list skipped unless the last digest is ≥ 7 days old; nothing low → nothing', () => {
    const now = new Date('2026-12-23T04:00:00Z');
    expect(digestDecision({ ...base, now, lastDigestLocalDate: '2026-12-22', lastDigestAt: new Date('2026-12-22T04:00:00Z'), lastDigestHash: hash })).toEqual({ send: false, reason: 'unchanged' });
    expect(digestDecision({ ...base, now, lastDigestLocalDate: '2026-12-16', lastDigestAt: new Date('2026-12-16T04:00:00Z'), lastDigestHash: hash }).send).toBe(true);
    expect(digestDecision({ ...base, now, lowCount: 0 })).toEqual({ send: false, reason: 'nothing_low' });
  });
});

describe('ticketMargin (TP4)', () => {
  it('margin over all lines, cost over part lines with a known cost', () => {
    const m = ticketMargin([
      { isPart: false, netMinor: 10_000, quantity: 1 },
      { isPart: true, netMinor: 5_000, quantity: 2, unitCostMinor: 1_500 },
      { isPart: true, netMinor: 2_000, quantity: 1, unitCostMinor: null },
    ]);
    expect(m).toEqual({ partsCostMinor: 3_000, marginMinor: 14_000, marginBp: 8235, unknownCostLines: 1 });
    expect(ticketMargin([]).marginBp).toBeNull();
  });
});
