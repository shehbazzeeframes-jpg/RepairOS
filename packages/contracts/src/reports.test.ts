import { describe, expect, it } from 'vitest';
import {
  CSV_BOM,
  buildCsv,
  csvBp,
  csvDateTime,
  csvHeaderLine,
  csvMoney,
  csvRecordLine,
  reportCsvFileName,
  visibleCsvColumns,
} from './report-csv';
import {
  checkReportRange,
  cogsOf,
  daysOutstanding,
  formatTurnaround,
  groupTaxRows,
  listBuckets,
  localRangeToUtc,
  lowStockSuggestedOrder,
  marginBp,
  marginPct,
  median,
  owedAgeBucket,
  percentileCont,
  rangeDays,
  ratioBp,
  reportToday,
  resolveReportRange,
  salesTotals,
  taxGroupFor,
  turnaroundStats,
  weekOverWeek,
  weekStartsOn,
  type CountInvoice,
  type CountRefund,
} from './report-helpers';
import { REPORTS, REPORT_CSV_COLUMNS, REPORT_DEFINITIONS, REPORT_KEYS, REPORT_QUERY_SCHEMAS, REPORT_RESPONSE_SCHEMAS, SalesReportQuery, reportPersonLabel } from './reports';
import { csvCell } from './timeclock';

describe('dates (F5, RP2)', () => {
  it('weeks start Sunday in the US, Monday in GB and PK', () => {
    expect(weekStartsOn('en-US')).toBe(0);
    expect(weekStartsOn('US')).toBe(0);
    expect(weekStartsOn('en-GB')).toBe(1);
    expect(weekStartsOn('PK')).toBe(1);
  });
  it('today is shop-local', () => {
    const now = new Date('2026-12-24T03:00:00Z');
    expect(reportToday(now, 'America/New_York')).toBe('2026-12-23');
    expect(reportToday(now, 'Asia/Karachi')).toBe('2026-12-24');
  });
  it('presets (Thursday 24 Dec 2026)', () => {
    const t = '2026-12-24';
    expect(resolveReportRange('today', t, 0)).toEqual({ from: t, to: t });
    expect(resolveReportRange('yesterday', t, 0)).toEqual({ from: '2026-12-23', to: '2026-12-23' });
    expect(resolveReportRange('this_week', t, 0)).toEqual({ from: '2026-12-20', to: t });
    expect(resolveReportRange('this_week', t, 1)).toEqual({ from: '2026-12-21', to: t });
    expect(resolveReportRange('last_week', t, 0)).toEqual({ from: '2026-12-13', to: '2026-12-19' });
    expect(resolveReportRange('last_week', t, 1)).toEqual({ from: '2026-12-14', to: '2026-12-20' });
    expect(resolveReportRange('this_month', t, 1)).toEqual({ from: '2026-12-01', to: t });
    expect(resolveReportRange('last_month', t, 1)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(resolveReportRange('last_month', '2027-03-15', 1)).toEqual({ from: '2027-02-01', to: '2027-02-28' });
    expect(resolveReportRange('last_7_days', t, 1)).toEqual({ from: '2026-12-18', to: t });
    expect(resolveReportRange('last_30_days', t, 1)).toEqual({ from: '2026-11-25', to: t });
    expect(resolveReportRange('this_year', t, 1)).toEqual({ from: '2026-01-01', to: t });
    expect(resolveReportRange('custom', t, 1, { from: '2026-02-01', to: '2026-02-03' })).toEqual({ from: '2026-02-01', to: '2026-02-03' });
    expect(() => resolveReportRange('custom', t, 1)).toThrow();
  });
  it('range checks: 366 days allowed, 367 not; reversed is invalid', () => {
    expect(checkReportRange('2026-01-01', '2026-12-31')).toBeNull();
    expect(rangeDays({ from: '2024-01-01', to: '2024-12-31' })).toBe(366);
    expect(checkReportRange('2024-01-01', '2024-12-31')).toBeNull();
    expect(checkReportRange('2024-01-01', '2025-01-01')).toBe('REPORT_RANGE_TOO_LONG');
    expect(checkReportRange('2026-02-02', '2026-02-01')).toBe('INVALID_DATE_RANGE');
  });
  it('local range to UTC instants, DST-correct', () => {
    const r = localRangeToUtc({ from: '2027-03-28', to: '2027-03-28' }, 'Europe/London');
    expect(r.start.toISOString()).toBe('2027-03-28T00:00:00.000Z');
    expect(r.endExclusive.toISOString()).toBe('2027-03-28T23:00:00.000Z');
  });
  it('buckets cover the range with no gaps, clipped at the ends', () => {
    expect(listBuckets({ from: '2026-12-01', to: '2026-12-03' }, 'day', 1).map((b) => b.key)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    const weeks = listBuckets({ from: '2026-12-02', to: '2026-12-16' }, 'week', 0);
    expect(weeks).toEqual([
      { key: '2026-11-29', from: '2026-12-02', to: '2026-12-05' },
      { key: '2026-12-06', from: '2026-12-06', to: '2026-12-12' },
      { key: '2026-12-13', from: '2026-12-13', to: '2026-12-16' },
    ]);
    expect(listBuckets({ from: '2026-11-15', to: '2027-01-02' }, 'month', 1).map((b) => [b.key, b.to])).toEqual([
      ['2026-11-01', '2026-11-30'],
      ['2026-12-01', '2026-12-31'],
      ['2027-01-01', '2027-01-02'],
    ]);
  });
});

describe('ratios and durations', () => {
  it('margin and shares', () => {
    expect(marginBp(10000, 6000)).toBe(4000);
    expect(marginBp(0, 100)).toBeNull();
    expect(marginPct(3000, 1000)).toBe(66.7);
    expect(ratioBp(1, 3)).toBe(3333);
    expect(weekOverWeek(1120, 1000)).toEqual({ changeBp: 1200, direction: 'up' });
    expect(weekOverWeek(500, 0)).toEqual({ changeBp: null, direction: 'up' });
  });
  it('turnaround text', () => {
    expect(formatTurnaround(null)).toBe('—');
    expect(formatTurnaround(0.5)).toBe('< 1 h');
    expect(formatTurnaround(5.4)).toBe('5 h');
    expect(formatTurnaround(24)).toBe('1.0 day');
    expect(formatTurnaround(57.6)).toBe('2.4 days');
  });
  it('percentiles match Postgres percentile_cont', () => {
    expect(median([])).toBeNull();
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(percentileCont([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBeCloseTo(9.1);
  });
  it('owed ages and low-stock suggestion', () => {
    expect(daysOutstanding('2026-12-24', '2026-12-24')).toBe(0);
    expect(daysOutstanding('2026-11-24', '2026-12-24')).toBe(30);
    expect(owedAgeBucket(30)).toBe('0_30');
    expect(owedAgeBucket(31)).toBe('31_60');
    expect(owedAgeBucket(91)).toBe('over_90');
    // Sprint 7 BF4: the Sprint 4 rule (lifts stock above the reorder point), 0 when covered.
    expect(lowStockSuggestedOrder({ onHand: 1, onOrder: 2, reorderPoint: 5, reorderQty: null })).toBe(3);
    expect(lowStockSuggestedOrder({ onHand: 1, onOrder: 9, reorderPoint: 5, reorderQty: null })).toBe(0);
    expect(lowStockSuggestedOrder({ onHand: 1, onOrder: 0, reorderPoint: 5, reorderQty: 10 })).toBe(10);
    expect(lowStockSuggestedOrder({ onHand: -3, onOrder: 0, reorderPoint: null, reorderQty: null })).toBe(3);
  });
});

describe('counting rules (§2, F7, F8, F10, F11)', () => {
  const inv = (p: Partial<CountInvoice>): CountInvoice => ({
    id: 'i',
    businessDate: '2026-12-10',
    status: 'PAID',
    grossSubtotalMinor: 10000,
    lineDiscountMinor: 500,
    orderDiscountMinor: 500,
    subtotalMinor: 9000,
    taxTotalMinor: 720,
    totalMinor: 9720,
    ...p,
  });
  const range = { from: '2026-12-01', to: '2026-12-31' };
  it('voids never count; credit notes count on their own date; deposit refunds are not credit notes', () => {
    const refunds: CountRefund[] = [
      { kind: 'INVOICE', businessDate: '2026-12-15', netMinor: 1000, taxMinor: 80, totalMinor: 1080 },
      { kind: 'INVOICE', businessDate: '2027-01-02', netMinor: 5000, taxMinor: 400, totalMinor: 5400 },
      { kind: 'DEPOSIT', businessDate: '2026-12-15', netMinor: 2000, taxMinor: 0, totalMinor: 2000 },
    ];
    const t = salesTotals([inv({}), inv({ id: 'v', status: 'VOID' }), inv({ id: 'z', grossSubtotalMinor: 0, lineDiscountMinor: 0, orderDiscountMinor: 0, subtotalMinor: 0, taxTotalMinor: 0, totalMinor: 0 }), inv({ id: 'old', businessDate: '2026-11-30' })], refunds, range);
    expect(t).toMatchObject({ invoices: 2, grossSalesMinor: 10000, discountsMinor: 1000, netSalesMinor: 9000, taxMinor: 720, totalMinor: 9720, refundCount: 1, refundNetMinor: 1000, netAfterRefundsMinor: 8000, totalAfterRefundsMinor: 8640 });
  });
  it('COGS: services cost 0, unknown cost left out and counted, restocked units come back', () => {
    const c = cogsOf(
      [
        { kind: 'SERVICE', quantity: 1, unitCostMinor: null, netMinor: 5000 },
        { kind: 'PART', quantity: 2, unitCostMinor: 1500, netMinor: 6000 },
        { kind: 'ACCESSORY', quantity: 1, unitCostMinor: null, netMinor: 2000 },
        { kind: 'PART', quantity: 1, unitCostMinor: 800, netMinor: 0 }, // warranty line
      ],
      [{ kind: 'PART', unitCostMinor: 1500, restockedQuantity: 1, netMinor: 3000 }],
    );
    expect(c).toEqual({ cogsMinor: 2300, knownCostNetMinor: 8000, costUnknownLines: 1, costUnknownNetMinor: 2000, marginBp: 7125 });
  });
});

describe('tax grouping (§2.3.3)', () => {
  it('per market', () => {
    expect(taxGroupFor('US', 'GOODS', 8875)).toBe('ALL');
    expect(taxGroupFor('US', 'SERVICES', 0)).toBe('NOT_TAXED');
    expect(taxGroupFor('US', 'EXEMPT', 0)).toBe('NOT_TAXED');
    expect(taxGroupFor('GB', 'EXEMPT', 0)).toBe('ALL');
    expect(taxGroupFor('PK', 'GOODS', 18000)).toBe('GOODS');
    expect(taxGroupFor('PK', 'SERVICES', 16000)).toBe('SERVICES');
    expect(taxGroupFor('PK', 'SERVICES', 0)).toBe('SERVICES');
    expect(taxGroupFor('PK', 'EXEMPT', 0)).toBe('NOT_TAXED');
  });
  it('groups rows with subtotals and totals that reconcile', () => {
    const g = groupTaxRows('PK', [
      { taxClass: 'SERVICES', rateName: 'Sindh 15 %', rateMilliPct: 15000, taxableNetMinor: 100000, taxMinor: 15000 },
      { taxClass: 'GOODS', rateName: 'GST 18 %', rateMilliPct: 18000, taxableNetMinor: 50000, taxMinor: 9000 },
      { taxClass: 'EXEMPT', rateName: null, rateMilliPct: 0, taxableNetMinor: 2000, taxMinor: 0 },
    ]);
    expect(g.groups.map((x) => [x.group, x.netMinor, x.taxMinor])).toEqual([
      ['GOODS', 50000, 9000],
      ['SERVICES', 100000, 15000],
      ['NOT_TAXED', 2000, 0],
    ]);
    expect(g.totals).toEqual({ netMinor: 152000, taxMinor: 24000 });
  });
});

describe('turnaround (F13)', () => {
  it('median and p90 of tickets first ready in the range, cancelled excluded', () => {
    const c = (h: number, cancelled = false) => ({ createdAt: new Date('2026-12-01T00:00:00Z'), firstReadyAt: new Date(Date.parse('2026-12-01T00:00:00Z') + h * 3_600_000), cancelled });
    const s = turnaroundStats([c(10), c(20), c(30), c(40, true), { createdAt: new Date(), firstReadyAt: null, cancelled: false }], {
      start: new Date('2026-12-01T00:00:00Z'),
      endExclusive: new Date('2026-12-08T00:00:00Z'),
    });
    expect(s).toEqual({ completed: 3, medianHours: 20, p90Hours: 28 });
  });
});

describe('CSV (§7, F16, F17)', () => {
  it('injection: text triggers get a quote, spaces before the trigger too; numbers never', () => {
    for (const t of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx', '\rx', '  =HYPERLINK("x")']) expect(csvCell(t).replace(/^"/, '').startsWith("'")).toBe(true);
    expect(csvCell('Fix-It')).toBe('Fix-It');
    expect(csvCell(-12.5)).toBe('-12.5');
    expect(csvMoney(-1250, 'USD')).toBe('-12.50');
  });
  it('RFC 4180 quoting', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('line\nbreak')).toBe('"line\nbreak"');
  });
  it('money as plain decimals; PKR whole', () => {
    expect(csvMoney(129900, 'USD')).toBe('1299.00');
    expect(csvMoney(5, 'GBP')).toBe('0.05');
    expect(csvMoney(-5, 'GBP')).toBe('-0.05');
    expect(csvMoney(150000, 'PKR')).toBe('1500');
    expect(csvMoney(0, 'USD')).toBe('0.00');
    expect(csvBp(1250)).toBe('12.50');
    expect(csvBp(-5)).toBe('-0.05');
  });
  it('date-times are shop-local', () => {
    expect(csvDateTime('2026-12-24T03:05:00Z', 'America/New_York')).toBe('2026-12-23 22:05');
  });
  it('file: BOM, CRLF, Currency/Timezone columns, totals row labelled Total, cost columns dropped without view_cost', () => {
    const cols = visibleCsvColumns(REPORT_CSV_COLUMNS.sales, false);
    expect(cols.some((c) => c.cost)).toBe(false);
    expect(visibleCsvColumns(REPORT_CSV_COLUMNS.sales, true).length).toBe(cols.length + 3);
    const ctx = { currency: 'GBP' as const, timezone: 'Europe/London' };
    const file = buildCsv(cols, [{ bucket: '2026-12-01', invoices: 2, grossSalesMinor: 12000, netSalesMinor: 10000 }], ctx, { invoices: 2, grossSalesMinor: 12000, netSalesMinor: 10000 });
    expect(file.startsWith(CSV_BOM)).toBe(true);
    const lines = file.slice(1).split('\r\n');
    expect(lines[0]!.endsWith(',Currency')).toBe(true);
    expect(lines[1]!.startsWith('2026-12-01,2,120.00,')).toBe(true);
    expect(lines[2]!.startsWith('Total,2,120.00')).toBe(true);
    expect(lines[3]).toBe('');
    expect(csvHeaderLine(REPORT_CSV_COLUMNS.registers).trimEnd().endsWith('Currency,Timezone')).toBe(true);
    expect(csvRecordLine([{ key: 'name', header: 'Name', type: 'text' }], { name: '=cmd' }, ctx)).toBe("'=cmd\r\n");
    expect(reportCsvFileName('inventory-value', '2026-12-24', '2026-12-24')).toBe('repairos-inventory-value-2026-12-24_2026-12-24.csv');
  });
});

describe('report contracts', () => {
  it('twelve reports, each with a query, response, CSV columns and definitions per market', () => {
    expect(REPORT_KEYS).toHaveLength(12);
    for (const k of REPORT_KEYS) {
      expect(REPORTS[k].key).toBe(k);
      expect(REPORT_QUERY_SCHEMAS[k]).toBeDefined();
      expect(REPORT_RESPONSE_SCHEMAS[k]).toBeDefined();
      expect(REPORT_CSV_COLUMNS[k].length).toBeGreaterThan(0);
      expect(Object.keys(REPORT_DEFINITIONS[k]).sort()).toEqual(['GB', 'PK', 'US']);
      expect(REPORT_CSV_COLUMNS[k].some((c) => c.cost)).toBe(REPORTS[k].hasCost || k === 'technicians');
    }
    expect(REPORT_DEFINITIONS.tax.GB).toMatch(/not a VAT return/);
  });
  it('query defaults', () => {
    const q = SalesReportQuery.parse({ from: '2026-12-01', to: '2026-12-24' });
    expect(q).toMatchObject({ preset: 'this_month', groupBy: 'day' });
  });
  it('person labels', () => {
    expect(reportPersonLabel({ name: 'Sara K.', active: false })).toBe('Sara K. (inactive)');
    expect(reportPersonLabel(null)).toBe('Unassigned');
  });
});
