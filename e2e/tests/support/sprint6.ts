import type { Page, Route } from '@playwright/test';
import {
  BillingDetails,
  BillingStatusResponse,
  DashboardSummary,
  MeBilling,
  MeResponse,
  REPORTS,
  REPORT_DEFINITIONS,
  REPORT_RESPONSE_SCHEMAS,
  billingPricesFor,
  FakeBillingActionResult,
  FakeCheckoutSession,
  type BillingBanner,
  type FakeBillingAction,
  type ReportKey,
} from '@repairos/contracts';
import { EMPTY_DASHBOARD, ME_WITH_SHOP, SHOP, apiError, mockApi, type MockApiState } from './mock-api';

/*
 * Sprint 6 fake (mocked web e2e): reports, billing (a small state machine for the fake provider), me.billing and the
 * dashboard additions. Every response is parsed with the shared contracts so a contract change breaks loudly.
 */

export const TODAY = new Date().toISOString().slice(0, 10);

// ---------- me.billing ----------

export type BillingState = 'trial' | 'trial_ending' | 'active' | 'cancelling' | 'past_due' | 'trial_ended' | 'payment_failed' | 'canceled' | 'complimentary';

function banner(kind: BillingBanner['kind'], extra: Partial<BillingBanner> = {}): BillingBanner {
  return { kind, tone: 'warning', daysLeft: null, date: TODAY, pastDueDays: null, dismiss: null, ...extra };
}

export function meBillingFor(state: BillingState, isOwner = true): MeBilling {
  const base = { trialEndsAt: null, trialDaysLeft: null, isOwnerBilling: isOwner, allowedWhenReadOnly: [] as string[] };
  const m = (o: Partial<MeBilling>) => MeBilling.parse({ ...base, mode: 'FULL', reason: null, banner: null, status: 'ACTIVE', ...o });
  switch (state) {
    case 'trial':
      return m({ status: 'TRIALING', trialDaysLeft: 10, trialEndsAt: new Date(Date.now() + 10 * 86_400_000).toISOString() });
    case 'trial_ending':
      return m({ status: 'TRIALING', trialDaysLeft: 3, trialEndsAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), banner: banner('TRIAL_ENDING', { tone: 'info', daysLeft: 3, dismiss: 'day' }) });
    case 'active':
      return m({});
    case 'cancelling':
      return m({ banner: isOwner ? banner('CANCEL_SCHEDULED', { tone: 'info', dismiss: 'week' }) : null });
    case 'past_due':
      return m({ status: 'PAST_DUE', banner: isOwner ? banner('PAYMENT_FAILED_GRACE', { pastDueDays: 2 }) : null });
    case 'trial_ended':
      return m({ mode: 'READ_ONLY', reason: 'TRIAL_ENDED', status: 'TRIAL_ENDED', trialDaysLeft: 0, banner: banner('TRIAL_ENDED') });
    case 'payment_failed':
      return m({ mode: 'READ_ONLY', reason: 'PAYMENT_FAILED', status: 'UNPAID', banner: banner('PAYMENT_FAILED') });
    case 'canceled':
      return m({ mode: 'READ_ONLY', reason: 'CANCELED', status: 'CANCELED', banner: banner('CANCELED') });
    case 'complimentary':
      return m({ status: 'COMPLIMENTARY' });
  }
}

export function meWith(extra: Partial<MeResponse>, base: MeResponse = ME_WITH_SHOP): MeResponse {
  return MeResponse.parse({ ...base, ...extra });
}

// ---------- reports ----------

function meta(key: ReportKey, search: URLSearchParams, includesCost: boolean, rowCount: number) {
  const snap = REPORTS[key].snapshot;
  return {
    key,
    from: snap ? null : (search.get('from') ?? TODAY),
    to: snap ? null : (search.get('to') ?? TODAY),
    preset: snap ? null : (search.get('preset') as never) ?? null,
    asOf: snap ? TODAY : null,
    timezone: SHOP.timezone,
    currency: SHOP.currency,
    country: SHOP.country,
    generatedAt: new Date().toISOString(),
    generatedBy: 'Alex M.',
    filters: Object.fromEntries(search.entries()),
    definitionVersion: 1,
    includesCost,
    weekStartsOn: 1 as const,
    definition: REPORT_DEFINITIONS[key][SHOP.country],
    rowCount,
    truncated: false,
  };
}

const salesFig = (net: number, invoices: number, refund = 0, cost = true) => ({
  invoices,
  grossSalesMinor: net + 500,
  discountsMinor: 500,
  netSalesMinor: net,
  taxMinor: Math.round(net / 5),
  totalMinor: net + Math.round(net / 5),
  refundCount: refund ? 1 : 0,
  refundNetMinor: refund,
  refundTaxMinor: Math.round(refund / 5),
  refundTotalMinor: refund + Math.round(refund / 5),
  netAfterRefundsMinor: net - refund,
  totalAfterRefundsMinor: net + Math.round(net / 5) - refund - Math.round(refund / 5),
  ...(cost ? { cogsMinor: Math.round(net / 2), grossProfitMinor: net - Math.round(net / 2), marginBp: 5000 } : {}),
});

export function salesReport(search: URLSearchParams, opts: { empty?: boolean; cost?: boolean } = {}) {
  const cost = opts.cost ?? true;
  const days = opts.empty ? [] : ['2026-12-01', '2026-12-02', '2026-12-03'];
  const rows = days.map((d, i) => ({ ...salesFig(10000 * (i + 1), 3 + i, i === 1 ? 2000 : 0, cost), bucket: d, bucketFrom: d, bucketTo: d }));
  const tot = opts.empty ? salesFig(0, 0, 0, cost) : salesFig(60000, 12, 2000, cost);
  return REPORT_RESPONSE_SCHEMAS.sales.parse({
    meta: meta('sales', search, cost, rows.length),
    totals: { ...tot, averageSaleMinor: opts.empty ? null : 5000 },
    rows,
    ...(cost && !opts.empty ? { costUnknown: { lines: 2, netMinor: 4500 } } : {}),
  });
}

export function paymentsReport(search: URLSearchParams) {
  const fig = (sales: number, method: 'CASH' | 'CARD') => ({
    salesMinor: sales,
    depositsMinor: 1000,
    refundedMinor: -500,
    depositsReturnedMinor: 0,
    netMinor: sales + 500,
    roundingMinor: method === 'CASH' ? 0 : null,
    changeGivenMinor: method === 'CASH' ? 300 : null,
    count: 4,
  });
  return REPORT_RESPONSE_SCHEMAS.payments.parse({
    meta: meta('payments', search, false, 2),
    totals: { ...fig(30000, 'CARD'), netMinor: 31000, refundedMinor: -1000, depositsMinor: 2000, roundingMinor: null, changeGivenMinor: null, count: 8 },
    rows: [
      { ...fig(10000, 'CASH'), method: 'CASH', otherMethodId: null, methodLabel: 'Cash', bucket: null },
      { ...fig(20000, 'CARD'), method: 'CARD', otherMethodId: null, methodLabel: 'Card', bucket: null },
    ],
    memo: { depositsAppliedMinor: 1500 },
  });
}

export function owedReport(search: URLSearchParams, opts: { empty?: boolean } = {}) {
  const rows = opts.empty
    ? []
    : [
        { invoiceId: 'inv_1', numberDisplay: 'INV-00042', issueDate: '2026-12-01', customerId: 'cus_1', customerName: 'Jane Smith', totalMinor: 12000, paidMinor: 2000, balanceDueMinor: 10000, daysOutstanding: 23, ageBucket: '0_30', unpaidReason: null },
        { invoiceId: 'inv_2', numberDisplay: 'INV-00012', issueDate: '2026-08-20', customerId: null, customerName: 'Walk-in', totalMinor: 5000, paidMinor: 0, balanceDueMinor: 5000, daysOutstanding: 126, ageBucket: 'over_90', unpaidReason: null },
      ];
  const q = search.get('q')?.toLowerCase();
  const shown = q ? rows.filter((r) => r.customerName.toLowerCase().includes(q) || r.numberDisplay.toLowerCase().includes(q)) : rows;
  return REPORT_RESPONSE_SCHEMAS.owed.parse({
    meta: meta('owed', search, false, shown.length),
    totals: { count: shown.length, balanceDueMinor: shown.reduce((s, r) => s + r.balanceDueMinor, 0), totalMinor: shown.reduce((s, r) => s + r.totalMinor, 0), paidMinor: shown.reduce((s, r) => s + r.paidMinor, 0) },
    buckets: (['0_30', '31_60', '61_90', 'over_90'] as const).map((b) => ({ bucket: b, count: shown.filter((r) => r.ageBucket === b).length, balanceDueMinor: shown.filter((r) => r.ageBucket === b).reduce((s, r) => s + r.balanceDueMinor, 0) })),
    rows: shown,
  });
}

export function lowStockReport(search: URLSearchParams) {
  const row = (id: string, name: string, onHand: number) => ({ productId: id, sku: `SKU-${id}`, name, categoryName: 'Screens', onHand, reorderPoint: 3, onOrder: 0, suggestedOrder: 5, supplierSku: null, lastCostMinor: 1200, orderValueMinor: 6000 });
  return REPORT_RESPONSE_SCHEMAS['low-stock'].parse({
    meta: meta('low-stock', search, true, 2),
    totals: { products: 2, suggestedUnits: 10, orderValueMinor: 12000 },
    groups: [
      { supplierId: 'sup_1', supplierName: 'Parts Direct', rows: [row('p1', 'iPhone 13 screen', 1)] },
      { supplierId: null, supplierName: null, rows: [row('p2', 'USB-C cable', 0)] },
    ],
  });
}

export function taxReport(search: URLSearchParams) {
  return REPORT_RESPONSE_SCHEMAS.tax.parse({
    meta: meta('tax', search, false, 2),
    totals: { netMinor: 60000, taxMinor: 12000, invoiceCount: 12, creditNoteCount: 1 },
    groups: [{ group: 'GOODS', label: 'Goods', netMinor: 60000, taxMinor: 12000 }],
    rows: [
      { group: 'GOODS', kind: 'TAXED', taxClass: 'GOODS', rateName: 'VAT 20 %', rateMilliPct: 20000, bucket: null, taxableNetMinor: 55000, taxMinor: 12000, isCurrentRate: true },
      { group: 'GOODS', kind: 'ZERO', taxClass: 'GOODS', rateName: 'Zero rate', rateMilliPct: 0, bucket: null, taxableNetMinor: 5000, taxMinor: 0, isCurrentRate: true },
    ],
    note: 'This is not a VAT return. Use it to check the figures you enter in your VAT software.',
  });
}

const person = (userId: string, name: string, active = true) => ({ userId, name, active });
const ALEX = person('usr_1', 'Alex Morgan');
const SAM = person('usr_2', 'Sam Lee');
const PRIYA = person('usr_3', 'Priya Shah');
const ago = (days: number, hour = 10) => {
  const d = new Date(Date.now() - days * 86_400_000);
  d.setUTCHours(hour, 0, 0, 0);
  return d.toISOString();
};
const dayOf = (iso: string) => iso.slice(0, 10);

export function itemsReport(search: URLSearchParams, opts: { cost?: boolean } = {}) {
  const cost = opts.cost ?? true;
  const row = (key: string, name: string, kind: 'PART' | 'ACCESSORY' | 'SERVICE' | 'CUSTOM', sold: number, refunded: number, net: number, c: number | null) => ({
    key,
    productId: kind === 'PART' || kind === 'ACCESSORY' ? key : null,
    serviceId: kind === 'SERVICE' ? key : null,
    kind,
    name,
    sku: kind === 'PART' || kind === 'ACCESSORY' ? `SKU-${key}` : null,
    categoryId: kind === 'PART' || kind === 'ACCESSORY' ? 'cat_1' : null,
    categoryName: kind === 'PART' || kind === 'ACCESSORY' ? 'Screens' : null,
    quantitySold: sold,
    quantityRefunded: refunded,
    netSalesMinor: net,
    ...(cost ? { cogsMinor: c ?? undefined, grossProfitMinor: c === null ? undefined : net - c, ...(c === null ? {} : { marginBp: Math.round(((net - c) / net) * 10000) }) } : {}),
  });
  const rows = [
    row('svc_1', 'iPhone 13 screen replacement', 'SERVICE', 14, 1, 167800, 0),
    row('prd_1', 'iPhone 13 screen (OEM)', 'PART', 14, 1, 84000, 42000),
    row('svc_2', 'Battery replacement', 'SERVICE', 9, 0, 53100, 0),
    row('prd_2', 'USB-C cable 1 m', 'ACCESSORY', 22, 2, 21780, 6600),
    row('prd_3', 'Tempered glass protector', 'ACCESSORY', 31, 0, 30690, null),
    row('custom', 'Custom lines', 'CUSTOM', 6, 0, 12000, 0),
  ];
  const sum = (k: 'quantitySold' | 'quantityRefunded' | 'netSalesMinor') => rows.reduce((a, r) => a + r[k], 0);
  return REPORT_RESPONSE_SCHEMAS.items.parse({
    meta: meta('items', search, cost, rows.length),
    totals: {
      quantitySold: sum('quantitySold'),
      quantityRefunded: sum('quantityRefunded'),
      netSalesMinor: sum('netSalesMinor'),
      ...(cost ? { cogsMinor: 48600, grossProfitMinor: sum('netSalesMinor') - 48600, marginBp: 8240 } : {}),
    },
    rows,
    ...(cost ? { costUnknown: { lines: 31, netMinor: 30690 }, warrantyCostMinor: 3000 } : {}),
  });
}

export function staffReport(search: URLSearchParams) {
  const fig = (invoices: number, net: number, disc: number, refunds: number, voids: number, payments: number) => ({
    invoices,
    netSalesMinor: net,
    discountsMinor: disc,
    discountBp: Math.round((disc / (net + disc)) * 10000),
    refundsCount: refunds,
    refundsMinor: refunds * 2500,
    voidsCount: voids,
    voidsMinor: voids * 4000,
    paymentsCount: invoices + 2,
    paymentsMinor: payments,
  });
  const rows = [
    { person: ALEX, ...fig(42, 214500, 6500, 2, 0, 221000) },
    { person: SAM, ...fig(31, 118900, 2100, 1, 1, 120400) },
    { person: person('usr_9', 'Jordan Ex-staff', false), ...fig(4, 9600, 0, 0, 0, 9600) },
  ];
  return REPORT_RESPONSE_SCHEMAS.staff.parse({
    meta: meta('staff', search, false, rows.length),
    totals: fig(77, 343000, 8600, 3, 1, 351000),
    rows,
  });
}

export function refundsReport(search: URLSearchParams) {
  const rows = [
    { type: 'refund', id: 'ref_1', businessDate: dayOf(ago(2)), documentLabel: 'CN-00007', invoiceId: 'inv_7', invoiceNumberDisplay: 'INV-00071', ticketId: 'tkt_1', customerName: 'Jane Smith', reason: 'FAULTY', note: 'Screen flickers after repair', amountMinor: 8900, moneyOut: [{ method: 'CARD', methodLabel: 'Card', amountMinor: 8900 }], restockedUnits: 1, user: ALEX },
    { type: 'deposit_refund', id: 'ref_2', businessDate: dayOf(ago(5)), documentLabel: 'Deposit refund', invoiceId: null, invoiceNumberDisplay: null, ticketId: 'tkt_2', customerName: 'Tom Brown', reason: 'CUSTOMER_TOOK_BACK', note: null, amountMinor: 2000, moneyOut: [{ method: 'CASH', methodLabel: 'Cash', amountMinor: 2000 }], restockedUnits: 0, user: SAM },
    { type: 'void', id: 'inv_9', businessDate: dayOf(ago(8)), documentLabel: 'INV-00064 VOID', invoiceId: 'inv_9', invoiceNumberDisplay: 'INV-00064', ticketId: null, customerName: 'Walk-in', reason: 'WRONG_PRICE', note: null, amountMinor: 4500, moneyOut: [], restockedUnits: 2, user: SAM },
  ];
  return REPORT_RESPONSE_SCHEMAS.refunds.parse({
    meta: meta('refunds', search, false, rows.length),
    totals: {
      count: 3,
      amountMinor: 15400,
      byType: [
        { type: 'refund', count: 1, amountMinor: 8900 },
        { type: 'deposit_refund', count: 1, amountMinor: 2000 },
        { type: 'void', count: 1, amountMinor: 4500 },
      ],
      byReason: [
        { reason: 'FAULTY', count: 1, amountMinor: 8900 },
        { reason: 'WRONG_PRICE', count: 1, amountMinor: 4500 },
        { reason: 'CUSTOMER_TOOK_BACK', count: 1, amountMinor: 2000 },
      ],
    },
    rows,
    nextCursor: null,
  });
}

export function ticketsReport(search: URLSearchParams) {
  const days = [6, 5, 4, 3, 2, 1, 0].map((d) => dayOf(ago(d)));
  const rows = days.map((d, i) => ({ bucket: d, bucketFrom: d, bucketTo: d, checkedIn: 4 + (i % 3), completed: 3 + (i % 2), collected: 2 + (i % 3), cancelled: i === 2 ? 1 : 0, warranty: i === 4 ? 1 : 0 }));
  const tot = rows.reduce((a, r) => ({ checkedIn: a.checkedIn + r.checkedIn, completed: a.completed + r.completed, collected: a.collected + r.collected, cancelled: a.cancelled + r.cancelled, warranty: a.warranty + r.warranty }), { checkedIn: 0, completed: 0, collected: 0, cancelled: 0, warranty: 0 });
  return REPORT_RESPONSE_SCHEMAS.tickets.parse({
    meta: meta('tickets', search, false, rows.length),
    totals: tot,
    rows,
    cancelledByReason: [{ reason: 'CUSTOMER_DECLINED', count: 1 }],
    turnaround: { count: tot.completed, medianHours: 57.5, p90Hours: 140 },
    waitingForPickup: { count: tot.collected, medianHours: 19 },
    timeToPay: { count: tot.collected, medianHours: 2.5 },
    byDeviceType: [
      { deviceType: 'PHONE', completed: 18, medianHours: 49 },
      { deviceType: 'LAPTOP', completed: 4, medianHours: 96 },
      { deviceType: 'TABLET', completed: 2, medianHours: 70 },
    ],
    byBrand: [
      { brand: 'Apple', completed: 14, medianHours: 46 },
      { brand: 'Samsung', completed: 6, medianHours: 58 },
      { brand: 'Other', completed: 4, medianHours: 88 },
    ],
    openNow: [
      { statusId: 'st_new', name: 'New', category: 'OPEN', count: 3, oldest: { ticketId: 'tkt_1', numberLabel: 'T-1031', since: ago(4) } },
      { statusId: 'st_parts', name: 'Waiting for parts', category: 'WAITING', count: 2, oldest: { ticketId: 'tkt_2', numberLabel: 'T-1022', since: ago(9) } },
      { statusId: 'st_ready', name: 'Ready for pickup', category: 'READY', count: 5, oldest: { ticketId: 'tkt_3', numberLabel: 'T-1018', since: ago(6) } },
    ],
  });
}

export function techniciansReport(search: URLSearchParams, opts: { cost?: boolean } = {}) {
  const cost = opts.cost ?? true;
  const fig = (completed: number, med: number | null, rev: number, parts: number, returns: number, open: number, overdue: number) => ({
    completed,
    medianTurnaroundHours: med,
    repairRevenueMinor: rev,
    ...(cost ? { partsCostMinor: parts, grossProfitMinor: rev - parts, warrantyCostMinor: returns * 1500 } : {}),
    warrantyReturns: returns,
    warrantyRateBp: completed ? Math.round((returns / completed) * 10000) : 0,
    openNow: open,
    overdue,
  });
  const rows = [
    { person: PRIYA, unassigned: false, ...fig(16, 41, 192000, 64000, 1, 4, 1) },
    { person: SAM, unassigned: false, ...fig(7, 70, 81000, 30000, 0, 3, 0) },
    { person: null, unassigned: true, ...fig(1, 120, 6000, 0, 0, 2, 1) },
  ];
  return REPORT_RESPONSE_SCHEMAS.technicians.parse({
    meta: meta('technicians', search, cost, rows.length),
    totals: fig(24, 52, 279000, 94000, 1, 9, 2),
    rows,
  });
}

export function inventoryValueReport(search: URLSearchParams, opts: { cost?: boolean } = {}) {
  const cost = opts.cost ?? true;
  const row = (id: string, name: string, cat: string, onHand: number, avg: number | null, price: number, sold: number | null) => ({
    productId: id,
    sku: `SKU-${id}`,
    name,
    categoryId: cat === 'Screens' ? 'cat_1' : 'cat_2',
    categoryName: cat,
    archived: false,
    onHand,
    ...(cost ? { avgCostMinor: avg, valueAtCostMinor: avg === null ? null : avg * onHand } : {}),
    valueAtPriceMinor: price * onHand,
    lastSoldAt: sold === null ? null : ago(sold),
  });
  const rows = [
    row('p1', 'iPhone 13 screen (OEM)', 'Screens', 6, 3000, 6000, 2),
    row('p2', 'Galaxy S22 screen', 'Screens', 3, 5200, 9900, 21),
    row('p3', 'USB-C cable 1 m', 'Accessories', 40, 300, 990, 1),
    row('p4', 'Tempered glass protector', 'Accessories', 55, null, 990, 0),
    row('p5', 'Lightning dock connector', 'Accessories', 4, 450, 1500, 140),
  ];
  const units = rows.reduce((a, r) => a + r.onHand, 0);
  const atPrice = rows.reduce((a, r) => a + r.valueAtPriceMinor, 0);
  const atCost = rows.reduce((a, r) => a + ((r as { valueAtCostMinor?: number | null }).valueAtCostMinor ?? 0), 0);
  const byCat = (c: string) => {
    const rs = rows.filter((r) => r.categoryName === c);
    return {
      categoryId: rs[0]!.categoryId,
      categoryName: c,
      products: rs.length,
      units: rs.reduce((a, r) => a + r.onHand, 0),
      ...(cost ? { valueAtCostMinor: rs.reduce((a, r) => a + ((r as { valueAtCostMinor?: number | null }).valueAtCostMinor ?? 0), 0) } : {}),
      valueAtPriceMinor: rs.reduce((a, r) => a + r.valueAtPriceMinor, 0),
    };
  };
  return REPORT_RESPONSE_SCHEMAS['inventory-value'].parse({
    meta: meta('inventory-value', search, cost, rows.length),
    totals: { products: rows.length, units, ...(cost ? { valueAtCostMinor: atCost } : {}), valueAtPriceMinor: atPrice },
    byCategory: [byCat('Screens'), byCat('Accessories')],
    rows,
    negative: [{ ...row('p6', 'Back glass (black)', 'Screens', -1, 800, 2500, 3), valueAtPriceMinor: 0, ...(cost ? { valueAtCostMinor: 0 } : {}) }],
    ...(cost ? { costUnknown: { products: 1 } } : {}),
    priceIsToday: !!search.get('asOf') && search.get('asOf') !== TODAY,
  });
}

export function registersReport(search: URLSearchParams) {
  const row = (n: number, daysAgo: number, closer: typeof ALEX, expected: number, counted: number, note: string | null = null) => {
    const opened = ago(daysAgo, 8);
    const closed = ago(daysAgo, 18);
    return {
      sessionId: `ses_${n}`,
      registerId: 'reg_1',
      registerName: 'Front counter',
      number: n,
      openedBy: closer,
      openedAt: opened,
      closedBy: closer,
      closedAt: closed,
      closedDate: dayOf(closed),
      expectedCashMinor: expected,
      countedCashMinor: counted,
      overShortMinor: counted - expected,
      beyondThreshold: Math.abs(counted - expected) > 500,
      openingVarianceMinor: 0,
      closeNote: note,
      notesCount: note ? 1 : 0,
      cardTerminalDifferenceMinor: null,
    };
  };
  const rows = [row(41, 6, ALEX, 32050, 32050), row(42, 5, SAM, 28800, 28050, 'Gave change from the tips jar'), row(43, 3, ALEX, 41200, 41300), row(44, 2, SAM, 19950, 19950), row(45, 1, ALEX, 36100, 35600)];
  const diffs = rows.map((r) => r.overShortMinor);
  return REPORT_RESPONSE_SCHEMAS.registers.parse({
    meta: meta('registers', search, false, rows.length),
    thresholdMinor: 500,
    totals: {
      sessions: rows.length,
      overMinor: diffs.filter((d) => d > 0).reduce((a, d) => a + d, 0),
      shortMinor: diffs.filter((d) => d < 0).reduce((a, d) => a + d, 0),
      netMinor: diffs.reduce((a, d) => a + d, 0),
      beyondThreshold: rows.filter((r) => r.beyondThreshold).length,
    },
    byCloser: [
      { person: ALEX, sessions: 3, netMinor: -400, beyondThreshold: 0 },
      { person: SAM, sessions: 2, netMinor: -750, beyondThreshold: 1 },
    ],
    openSessions: [{ sessionId: 'ses_46', registerName: 'Front counter', openedAt: ago(0, 8), openedBy: ALEX }],
    rows,
  });
}

// ---------- billing ----------

export interface BillingWorld {
  state: BillingState;
  provider: 'stripe' | 'fake' | 'none';
  interval: 'month' | 'year';
  extraSeats: number;
  seatsUsed: number;
  credits: number;
  version: number;
  /** Interval of the last subscription checkout (POST /api/billing/checkout). */
  checkoutInterval?: 'month' | 'year';
  /** The fake checkout session the GET answers as expired (older than 30 minutes or replaced). */
  checkoutExpired?: boolean;
  /** The card is declined on charge-now changes (annual switch, more users): 409 BILLING_PAYMENT_FAILED, nothing changes. */
  declineChargeNow?: boolean;
}

/** Fake checkout session ids the mocked API hands out: one per kind, like the API's signed ids. */
export const FAKE_SUB_SESSION = 'fcs_sub_test_1';
export const FAKE_SMS_SESSION = 'fcs_sms_test_1';

export function billingDetails(w: BillingWorld): BillingDetails {
  const s = w.state;
  const effective = { trial: 'TRIALING', trial_ending: 'TRIALING', active: 'ACTIVE', cancelling: 'ACTIVE', past_due: 'PAST_DUE', trial_ended: 'TRIAL_ENDED', payment_failed: 'UNPAID', canceled: 'CANCELED', complimentary: 'COMPLIMENTARY' }[s];
  const sub = ['active', 'cancelling', 'past_due', 'payment_failed'].includes(s);
  const readOnly = ['trial_ended', 'payment_failed', 'canceled'].includes(s);
  const trialLeft = s === 'trial_ending' ? 3 : 10;
  const mb = meBillingFor(s);
  const nextDate = new Date(Date.now() + 31 * 86_400_000).toISOString().slice(0, 10);
  const prices = billingPricesFor('GB');
  const amount = (w.interval === 'year' ? prices.standard.year : prices.standard.month) + w.extraSeats * (w.interval === 'year' ? prices.extraUser.year : prices.extraUser.month);
  const test: Record<FakeBillingAction, boolean> = {
    checkout_pay: ['trial', 'trial_ending', 'trial_ended', 'canceled'].includes(s),
    checkout_fail: ['trial', 'trial_ending', 'trial_ended', 'canceled'].includes(s),
    cancel_at_period_end: s === 'active',
    resume: s === 'cancelling',
    make_next_payment_fail: s === 'active',
    pay_failed_payment: s === 'past_due' || s === 'payment_failed',
    end_period_now: sub,
    end_trial_now: s === 'trial' || s === 'trial_ending',
    skip_past_due_14_days: s === 'past_due',
    sms_bundle_pay: sub && !readOnly,
    end_complimentary: s === 'complimentary',
    grant_credits: true,
  };
  return BillingDetails.parse({
    mode: readOnly ? 'READ_ONLY' : 'FULL',
    reason: mb.reason,
    effectiveStatus: effective,
    banner: mb.banner,
    trialDaysLeft: s.startsWith('trial') ? (s === 'trial_ended' ? 0 : trialLeft) : null,
    trialEndsAt: s.startsWith('trial') ? new Date(Date.now() + (s === 'trial_ended' ? -86_400_000 : trialLeft * 86_400_000)).toISOString() : null,
    canManage: true,
    seats: { used: w.seatsUsed, included: 5, extra: w.extraSeats, limit: 5 + w.extraSeats },
    sms: { used: 212, allowance: 300, credits: w.credits },
    provider: w.provider,
    plan: 'STANDARD',
    status: effective === 'TRIAL_ENDED' ? 'TRIALING' : effective,
    interval: sub ? w.interval : null,
    priceRegion: 'GB',
    prices,
    hasStripeCustomer: sub || s === 'canceled',
    hasSubscription: sub,
    hasPaymentMethod: sub,
    currentPeriodEnd: sub ? `${nextDate}T00:00:00.000Z` : null,
    nextPayment: sub && s !== 'cancelling' ? { date: nextDate, amountMinor: amount, currency: 'GBP' } : null,
    cancelAtPeriodEnd: s === 'cancelling',
    cancelAt: s === 'cancelling' ? nextDate : null,
    pastDueSince: s === 'past_due' ? new Date(Date.now() - 2 * 86_400_000).toISOString() : null,
    graceEndsAt: s === 'past_due' ? new Date(Date.now() + 12 * 86_400_000).toISOString() : null,
    readOnlySince: readOnly ? new Date(Date.now() - 86_400_000).toISOString() : null,
    trial: s === 'trial' || s === 'trial_ending' ? { endsAt: new Date(Date.now() + trialLeft * 86_400_000).toISOString(), daysLeft: trialLeft, daysUsed: 14 - trialLeft } : null,
    complimentaryUntil: null,
    maxExtraSeats: 20,
    smsBundle: { available: true, segments: 1000, amountMinor: prices.smsBundle?.amountMinor ?? null },
    version: w.version,
    actions: {
      subscribe: ['trial', 'trial_ending', 'trial_ended', 'canceled'].includes(s),
      managePortal: sub,
      switchToAnnual: sub && w.interval === 'month' && s === 'active',
      changeSeats: s === 'active',
      resume: s === 'cancelling',
      buySmsBundle: sub && !readOnly,
    },
    test: w.provider === 'fake' ? test : null,
  });
}

export function billingStatus(w: BillingWorld, canManage = false): BillingStatusResponse {
  const d = billingDetails(w);
  return BillingStatusResponse.parse({
    mode: d.mode,
    reason: d.reason,
    effectiveStatus: d.effectiveStatus,
    banner: canManage ? d.banner : null,
    trialDaysLeft: d.trialDaysLeft,
    trialEndsAt: d.trialEndsAt,
    canManage,
    seats: d.seats,
    sms: d.sms,
  });
}

/** GET /api/billing/test/checkout (billing.service fakeCheckout): what the fake checkout page shows. */
export function fakeCheckoutSession(w: BillingWorld, sessionId: string, origin: string): FakeCheckoutSession {
  const prices = billingPricesFor('GB');
  const sms = sessionId === FAKE_SMS_SESSION;
  const trialKept = !sms && (w.state === 'trial' || w.state === 'trial_ending');
  return FakeCheckoutSession.parse({
    sessionId,
    kind: sms ? 'sms_bundle' : 'subscription',
    shopName: SHOP.name,
    interval: sms ? null : (w.checkoutInterval ?? w.interval),
    priceRegion: 'GB',
    currency: prices.currency,
    amountMinor: sms ? (prices.smsBundle?.amountMinor ?? 0) : (w.checkoutInterval ?? w.interval) === 'year' ? prices.standard.year : prices.standard.month,
    firstChargeAt: trialKept ? new Date(Date.now() + (w.state === 'trial_ending' ? 3 : 10) * 86_400_000).toISOString() : null,
    segments: sms ? 1000 : null,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    expired: !!w.checkoutExpired,
    successUrl: `${origin}/settings/billing?${sms ? 'bundle' : 'checkout'}=success&session_id=${encodeURIComponent(sessionId)}`,
    cancelUrl: `${origin}/settings/billing?${sms ? 'bundle' : 'checkout'}=cancelled`,
  });
}

// ---------- the fake ----------

export interface Sprint6Options {
  me?: MeResponse;
  billing?: Partial<BillingWorld>;
  /** Override a report response by key. */
  reports?: Partial<Record<ReportKey, (search: URLSearchParams) => unknown>>;
  dashboard?: Partial<DashboardSummary>;
  handlers?: Record<string, (route: Route) => Promise<void> | void>;
  /** CSV export behaviour. */
  csv?: (key: string) => { status: number; body: string; headers?: Record<string, string> };
}

export interface Sprint6Api {
  state: MockApiState;
  billing: BillingWorld;
  setBilling: (s: BillingState) => void;
  calls: (method: string, path: string) => MockApiState['calls'];
}

export async function mockSprint6(page: Page, opts: Sprint6Options = {}): Promise<Sprint6Api> {
  const billing: BillingWorld = { state: 'active', provider: 'stripe', interval: 'month', extraSeats: 0, seatsUsed: 3, credits: 0, version: 1, ...opts.billing };
  const baseMe = opts.me ?? ME_WITH_SHOP;
  const isOwner = baseMe.permissions.includes('billing.manage');
  const meNow = () => meWith({ billing: meBillingFor(billing.state, isOwner), deployment: { staging: true, billingProvider: billing.provider } }, baseMe);
  const reports: Record<string, (s: URLSearchParams) => unknown> = {
    sales: (s) => salesReport(s, { cost: baseMe.permissions.includes('inventory.view_cost') }),
    owed: (s) => owedReport(s),
    payments: (s) => paymentsReport(s),
    'low-stock': (s) => lowStockReport(s),
    tax: (s) => taxReport(s),
    items: (s) => itemsReport(s, { cost: baseMe.permissions.includes('inventory.view_cost') }),
    staff: (s) => staffReport(s),
    refunds: (s) => refundsReport(s),
    tickets: (s) => ticketsReport(s),
    technicians: (s) => techniciansReport(s, { cost: baseMe.permissions.includes('inventory.view_cost') }),
    'inventory-value': (s) => inventoryValueReport(s, { cost: baseMe.permissions.includes('inventory.view_cost') }),
    registers: (s) => registersReport(s),
    ...opts.reports,
  };
  const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, json: body });
  const handlers: Record<string, (route: Route) => Promise<void> | void> = {
    'GET /api/me': (r) => json(r, meNow()),
    'GET /api/dashboard': (r) => json(r, DashboardSummary.parse({ ...EMPTY_DASHBOARD, ...opts.dashboard })),
    'GET /api/staff': (r) => json(r, { items: [] }),
    'GET /api/registers': (r) => json(r, { items: [] }),
    'GET /api/product-categories': (r) => json(r, { items: [] }),
    'GET /api/suppliers': (r) => json(r, { items: [] }),
    'GET /api/shop/sales-settings': (r) => r.fulfill({ status: 404, json: apiError(404, 'NOT_FOUND', 'none') }),
    'GET /api/billing': (r) => json(r, billingDetails(billing)),
    'GET /api/billing/status': (r) => json(r, billingStatus(billing, isOwner)),
    // The real API (fake provider) answers `${WEB_ORIGIN}/settings/billing/test-checkout?session=<signed id>`.
    'POST /api/billing/checkout': (r) => {
      billing.checkoutInterval = ((r.request().postDataJSON() ?? {}) as { interval?: 'month' | 'year' }).interval;
      return json(r, { url: `${new URL(r.request().url()).origin}/settings/billing/test-checkout?session=${FAKE_SUB_SESSION}` });
    },
    'POST /api/billing/sms-bundles/checkout': (r) => json(r, { url: `${new URL(r.request().url()).origin}/settings/billing/test-checkout?session=${FAKE_SMS_SESSION}` }),
    'POST /api/billing/portal': (r) => json(r, { url: `${new URL(r.request().url()).origin}/settings/billing/test-portal` }),
    'GET /api/billing/test/checkout': (r) => {
      const url = new URL(r.request().url());
      const session = url.searchParams.get('session') ?? '';
      if (session !== FAKE_SUB_SESSION && session !== FAKE_SMS_SESSION) return json(r, apiError(404, 'NOT_FOUND', 'Test checkout not found'), 404);
      return json(r, fakeCheckoutSession(billing, session, url.origin));
    },
    'GET /api/billing/plan/preview': (r) => {
      const prices = billingPricesFor('GB');
      const next = prices.standard.year + billing.extraSeats * prices.extraUser.year;
      const credit = Math.round((prices.standard.month + billing.extraSeats * prices.extraUser.month) / 2);
      return json(r, { amountDueNowMinor: next - credit, creditMinor: credit, nextAmountMinor: next, nextPaymentDate: null, currency: 'GBP' });
    },
    'GET /api/billing/seats/preview': (r) => {
      const prices = billingPricesFor('GB');
      const n = Number(new URL(r.request().url()).searchParams.get('extraSeats') ?? 0);
      const per = billing.interval === 'year' ? prices.extraUser.year : prices.extraUser.month;
      const base = billing.interval === 'year' ? prices.standard.year : prices.standard.month;
      return json(r, { amountDueNowMinor: Math.max(0, Math.round(((n - billing.extraSeats) * per) / 2)), creditMinor: 0, nextAmountMinor: base + n * per, nextPaymentDate: null, currency: 'GBP' });
    },
    'POST /api/billing/sync': (r) => {
      const body = (r.request().postDataJSON() ?? {}) as { sessionId?: string };
      if (body.sessionId !== FAKE_SMS_SESSION) billing.state = 'active';
      return json(r, billingStatus(billing, true));
    },
    'POST /api/billing/resume': (r) => {
      billing.state = 'active';
      return json(r, {});
    },
    'POST /api/billing/plan': (r) => {
      if (billing.declineChargeNow) return json(r, apiError(409, 'BILLING_PAYMENT_FAILED', "The payment didn't go through, so nothing changed. Update your card in Manage billing, then try again."), 409);
      billing.interval = 'year';
      return json(r, {});
    },
    'PUT /api/billing/seats': async (r) => {
      const body = r.request().postDataJSON() as { extraSeats: number };
      if (billing.declineChargeNow && body.extraSeats > billing.extraSeats) return json(r, apiError(409, 'BILLING_PAYMENT_FAILED', "The payment didn't go through, so nothing changed. Update your card in Manage billing, then try again."), 409);
      if (5 + body.extraSeats < billing.seatsUsed) return json(r, apiError(409, 'SEATS_IN_USE', `You have ${billing.seatsUsed} users. Deactivate 1 before removing a seat.`), 409);
      billing.extraSeats = body.extraSeats;
      billing.version += 1;
      return json(r, {});
    },
    'POST /api/billing/test/:action': (r) => {
      const url = new URL(r.request().url());
      const action = url.pathname.split('/').pop() as FakeBillingAction;
      const body = (r.request().postDataJSON() ?? {}) as { sessionId?: string; segments?: number };
      const result = (o: { redirectUrl?: string | null; declined?: boolean } = {}) =>
        json(r, FakeBillingActionResult.parse({ ok: !o.declined, redirectUrl: o.redirectUrl ?? null, declined: !!o.declined, status: billingStatus(billing, true) }));
      // Like billing.service testAction: 409 when `details.test[action]` is false.
      if (!billingDetails(billing).test?.[action]) return json(r, apiError(409, 'CONFLICT', 'This test action does not apply to the current billing state.'), 409);
      if (action === 'checkout_pay' || action === 'checkout_fail' || action === 'sms_bundle_pay') {
        if (billing.checkoutExpired) return json(r, apiError(409, 'CONFLICT', 'This test checkout has expired. Start again from Billing.'), 409);
        const session = body.sessionId ?? '';
        if ((action === 'sms_bundle_pay') !== (session === FAKE_SMS_SESSION)) return json(r, apiError(409, 'CONFLICT', 'Wrong test checkout.'), 409);
        if (action === 'checkout_fail') return result({ declined: true });
        if (action === 'sms_bundle_pay') billing.credits += 1000;
        else billing.state = 'active';
        return result({ redirectUrl: fakeCheckoutSession(billing, session, url.origin).successUrl });
      }
      if (action === 'grant_credits') {
        billing.credits += body.segments ?? 1000;
        return result();
      }
      const next: Partial<Record<FakeBillingAction, BillingState>> = {
        cancel_at_period_end: 'cancelling',
        resume: 'active',
        make_next_payment_fail: 'past_due',
        pay_failed_payment: 'active',
        end_period_now: billing.state === 'cancelling' ? 'canceled' : billing.state,
        end_trial_now: 'trial_ended',
        skip_past_due_14_days: 'payment_failed',
        end_complimentary: 'canceled',
      };
      if (next[action]) billing.state = next[action]!;
      return result();
    },
    'GET /api/reports/:key': (r) => {
      const url = new URL(r.request().url());
      const key = url.pathname.split('/').pop()!;
      const f = reports[key];
      if (!f) return json(r, apiError(404, 'REPORT_NOT_FOUND', 'No such report'), 404);
      return json(r, f(url.searchParams));
    },
    'GET /api/reports/:key/export.csv': (r) => {
      const key = new URL(r.request().url()).pathname.split('/')[3]!;
      const res = opts.csv?.(key) ?? { status: 200, body: 'Day,Net sales\r\n2026-12-01,100.00\r\nTotal,100.00\r\n' };
      return r.fulfill({
        status: res.status,
        body: res.body,
        headers: { 'content-type': res.status === 200 ? 'text/csv' : 'application/json', 'content-disposition': `attachment; filename="${key}-report.csv"`, ...res.headers },
      });
    },
    ...opts.handlers,
  };
  const state = await mockApi(page, { me: meNow(), handlers });
  return {
    state,
    billing,
    setBilling: (s) => {
      billing.state = s;
    },
    calls: (method, path) => state.calls.filter((c) => c.method === method && c.path === path),
  };
}
