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

// ---------- billing ----------

export interface BillingWorld {
  state: BillingState;
  provider: 'stripe' | 'fake' | 'none';
  interval: 'month' | 'year';
  extraSeats: number;
  seatsUsed: number;
  credits: number;
  version: number;
  /** The fake checkout session the GET answers as expired (older than 30 minutes or replaced). */
  checkoutExpired?: boolean;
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
    interval: sms ? null : w.interval,
    priceRegion: 'GB',
    currency: prices.currency,
    amountMinor: sms ? (prices.smsBundle?.amountMinor ?? 0) : w.interval === 'year' ? prices.standard.year : prices.standard.month,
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
    'POST /api/billing/checkout': (r) => json(r, { url: `${new URL(r.request().url()).origin}/settings/billing/test-checkout?session=${FAKE_SUB_SESSION}` }),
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
      billing.interval = 'year';
      return json(r, {});
    },
    'PUT /api/billing/seats': async (r) => {
      const body = r.request().postDataJSON() as { extraSeats: number };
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
