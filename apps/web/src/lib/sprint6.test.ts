import { BillingBannerKind, CSV_TRUNCATION_MARKER, type BillingBanner } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { chargeNote, billingErrorCopy } from '@/components/billing/BillingPage';
import { changeText, gettingStartedDescription } from '@/components/dashboard/Sprint6Sections';
import { visibleColumns } from '@/components/reports/ReportTable';
import { chartGeometry, chartSummary } from '@/components/reports/SalesBarChart';
import { ApiRequestError, responseMeta } from './api';
import { bannerCopy, billingBadge, billingStatusText, canWriteFor, isReadOnlyError, readOnlyTooltip } from './billing';
import {
  bucketLabel,
  defaultGroupBy,
  formatRange,
  hasExtraFilters,
  longerPreset,
  parseReportUrl,
  reportApiSearch,
  reportUrlSearch,
  withFilter,
  withPreset,
} from './report-query';
import { isCompleteCsv, lastCsvLine, retryAtText } from './reports-api';
import { seatLimitCopy, shopCreationCopy } from './shop-creation';

const TODAY = '2026-12-24'; // a Thursday

describe('report URL state', () => {
  it('defaults to this month and day grouping for sales', () => {
    const s = parseReportUrl('sales', new URLSearchParams(''), TODAY, 1);
    expect(s.preset).toBe('this_month');
    expect(s.from).toBe('2026-12-01');
    expect(s.to).toBe(TODAY);
    expect(s.groupBy).toBe('day');
    expect(s.rangeError).toBeNull();
  });

  it('starts this week on Sunday for the US and Monday elsewhere (G13)', () => {
    const us = parseReportUrl('sales', new URLSearchParams('preset=this_week'), TODAY, 0);
    const gb = parseReportUrl('sales', new URLSearchParams('preset=this_week'), TODAY, 1);
    expect(us.from).toBe('2026-12-20');
    expect(gb.from).toBe('2026-12-21');
  });

  it('reads stale preset dates as custom, keeps valid filters and drops invalid ones', () => {
    const s = parseReportUrl('sales', new URLSearchParams('preset=this_month&from=2026-11-01&to=2026-11-30&registerId=reg_1&staffUserId=<bad>'), TODAY, 1);
    expect(s.preset).toBe('custom');
    expect(s.filters).toEqual({ registerId: 'reg_1' });
    expect(s.needsRewrite).toBe(true);
  });

  it('flags ranges over a year and reversed ranges without requesting', () => {
    expect(parseReportUrl('sales', new URLSearchParams('from=2025-01-01&to=2026-12-01'), TODAY, 1).rangeError).toBe('REPORT_RANGE_TOO_LONG');
    expect(parseReportUrl('sales', new URLSearchParams('from=2026-12-10&to=2026-12-01'), TODAY, 1).rangeError).toBe('INVALID_DATE_RANGE');
  });

  it('snapshot reports carry no dates', () => {
    const s = parseReportUrl('owed', new URLSearchParams('q=jane&age=over_90'), TODAY, 1);
    expect(s.snapshot).toBe(true);
    expect(reportUrlSearch(s)).toBe('q=jane&age=over_90');
    expect(reportApiSearch(s)).toBe('q=jane&age=over_90');
  });

  it('group by defaults follow the range length', () => {
    expect(defaultGroupBy('sales', 31)).toBe('day');
    expect(defaultGroupBy('sales', 90)).toBe('week');
    expect(defaultGroupBy('sales', 365)).toBe('month');
    expect(defaultGroupBy('payments', 10)).toBeUndefined();
  });

  it('filter changes drop the page cursor; presets keep filters', () => {
    const s = parseReportUrl('refunds', new URLSearchParams('type=void&cursor=abc'), TODAY, 1);
    expect(withFilter(s, 'staffUserId', 'u1').filters).toEqual({ type: 'void', staffUserId: 'u1' });
    expect(withPreset(s, 'last_7_days', TODAY, 1).filters).toEqual({ type: 'void' });
    expect(hasExtraFilters(s)).toBe(true);
    expect(longerPreset(s)).toBe('last_30_days');
    expect(longerPreset(withPreset(s, 'last_30_days', TODAY, 1))).toBe('this_year');
  });

  it('formats ranges and buckets in the shop locale', () => {
    expect(formatRange('2026-12-01', '2026-12-24', 'en-GB')).toMatch(/^1\s?–\s?24 Dec 2026$/);
    expect(bucketLabel('2026-12-01', 'month', 'en-GB')).toBe('Dec 2026');
    expect(bucketLabel('2026-12-21', 'week', 'en-GB')).toBe('Week of 21 Dec');
  });
});

describe('CSV completeness (G4, G5)', () => {
  it('needs the Total row last and no truncation marker', () => {
    expect(isCompleteCsv('Day,Net\r\n2026-12-01,10.00\r\nTotal,10.00\r\n')).toBe(true);
    expect(isCompleteCsv('\uFEFF"Total",1')).toBe(true);
    expect(isCompleteCsv(`Day,Net\n2026-12-01,10.00\n${CSV_TRUNCATION_MARKER}\n`)).toBe(false);
    expect(isCompleteCsv('Day,Net\n2026-12-01,10.00\n')).toBe(false);
    expect(lastCsvLine('a\nb\n\n')).toBe('b');
  });

  it('shows the retry time from Retry-After in the shop clock', () => {
    const now = Date.parse('2026-12-24T15:00:00Z');
    expect(retryAtText(600, 'en-GB', 'Europe/London', now)).toBe('15:10');
    expect(retryAtText(null, 'en-GB', 'Europe/London', now)).toBeNull();
  });
});

describe('response meta', () => {
  it('reads the request id and Retry-After (seconds or date)', () => {
    const now = Date.parse('2026-12-24T15:00:00Z');
    const a = responseMeta(new Response(null, { status: 429, headers: { 'x-request-id': 'req_1', 'retry-after': '120' } }), now);
    expect(a).toEqual({ requestId: 'req_1', retryAfterSeconds: 120 });
    const b = responseMeta(new Response(null, { status: 429, headers: { 'retry-after': 'Thu, 24 Dec 2026 15:01:00 GMT' } }), now);
    expect(b.retryAfterSeconds).toBe(60);
  });
});

const ro = { mode: 'READ_ONLY' as const, reason: 'TRIAL_ENDED' as const, isOwnerBilling: true, allowedWhenReadOnly: [] };

describe('read-only mode', () => {
  it('blocks writes with an explanation, except allow-listed actions', () => {
    expect(canWriteFor(null, true).canWrite).toBe(true);
    expect(canWriteFor({ ...ro, mode: 'FULL', reason: null }, true).canWrite).toBe(true);
    const w = canWriteFor(ro, true);
    expect(w.canWrite).toBe(false);
    expect(w.tooltip).toBe('Read-only: subscribe in Settings → Billing to make changes');
    expect(canWriteFor(ro, true, 'register_close').canWrite).toBe(true);
    expect(canWriteFor(ro, true, 'clock_out').canWrite).toBe(true);
    expect(canWriteFor({ ...ro, isOwnerBilling: false }, true).tooltip).toBe('Read-only: ask the owner to subscribe');
    expect(readOnlyTooltip('PAYMENT_FAILED', true)).toContain('update the card');
  });

  it('offline blocks every write', () => {
    expect(canWriteFor(null, false)).toMatchObject({ canWrite: false, reason: 'OFFLINE' });
  });

  it('recognises 402 SHOP_READ_ONLY', () => {
    expect(isReadOnlyError(new ApiRequestError({ statusCode: 402, code: 'SHOP_READ_ONLY', message: 'x' }))).toBe(true);
    expect(isReadOnlyError(new ApiRequestError({ statusCode: 409, code: 'CONFLICT', message: 'x' }))).toBe(false);
  });
});

describe('billing copy', () => {
  const banner = (kind: BillingBanner['kind'], extra: Partial<BillingBanner> = {}): BillingBanner => ({
    kind,
    tone: 'info',
    daysLeft: null,
    date: '2026-12-27',
    pastDueDays: null,
    dismiss: null,
    ...extra,
  });

  it('has copy for every banner kind, for owners and members', () => {
    for (const k of BillingBannerKind.options) {
      for (const owner of [true, false]) {
        const c = bannerCopy(banner(k, { daysLeft: 3, pastDueDays: 8 }), owner, 'en-GB');
        expect(c.title.length).toBeGreaterThan(5);
        if (!owner) expect(c.action).toBeNull();
      }
    }
    expect(bannerCopy(banner('TRIAL_ENDING', { daysLeft: 3 }), true, 'en-GB').title).toBe('Your trial ends in 3 days');
  });

  it('status text and badge', () => {
    expect(billingStatusText({ status: 'TRIALING', trialDaysLeft: 6 }, 'en-GB').text).toMatch(/6 days/);
    expect(billingStatusText({ status: 'TRIAL_ENDED', trialDaysLeft: 0 }, 'en-GB').variant).toBe('error');
    expect(billingBadge({ mode: 'FULL', status: 'ACTIVE', trialDaysLeft: null, banner: null, isOwnerBilling: true }, 'en-GB')).toBeNull();
  });

  it('charge note follows the 48 h rule (F21)', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const trial = (h: number) => ({ endsAt: new Date(now + h * 3_600_000).toISOString(), daysLeft: 3, daysUsed: 11 });
    expect(chargeNote({ trial: trial(72), status: 'TRIALING', mode: 'FULL' }, '£40.00', 'en-GB', now)).toMatch(/won't be charged until/);
    expect(chargeNote({ trial: trial(24), status: 'TRIALING', mode: 'FULL' }, '£40.00', 'en-GB', now)).toBe("You'll be charged £40.00 today.");
    expect(billingErrorCopy(new ApiRequestError({ statusCode: 502, code: 'BILLING_PROVIDER_ERROR', message: 'x' }))).toBe('Stripe is not responding. Try again in a minute.');
  });

  it('shop creation and seat limit copy', () => {
    const c = shopCreationCopy({ reason: 'UNPAID_SHOP', blockingShop: { id: 's1', name: 'Fix-It Camden' } });
    expect(c.title).toBe('Subscribe Fix-It Camden first');
    expect(c.blockingShopId).toBe('s1');
    expect(shopCreationCopy({ reason: 'CAP', blockingShop: null }).title).toBe('You own 10 shops');
    expect(seatLimitCopy({ limit: 5, canAddSeats: true, isTrial: false }, true).action?.href).toBe('/settings/billing#users');
    expect(seatLimitCopy({ limit: 5, canAddSeats: false, isTrial: true }, true).description).toMatch(/after you subscribe/);
    expect(seatLimitCopy({ limit: 7, canAddSeats: false, isTrial: false }, false).description).toBe('Your plan includes 7 users. Ask the owner to add users.');
  });
});

describe('report table and chart', () => {
  const cols = [
    { key: 'a', header: 'A', render: () => null },
    { key: 'b', header: 'B', cost: true, render: () => null },
    { key: 'c', header: 'C', optional: true, render: () => null },
  ];
  it('cost columns only with cost; optional only when picked', () => {
    expect(visibleColumns(cols, false, null).map((c) => c.key)).toEqual(['a']);
    expect(visibleColumns(cols, true, null).map((c) => c.key)).toEqual(['a', 'b']);
    expect(visibleColumns(cols, true, ['a', 'c', '-b']).map((c) => c.key)).toEqual(['a', 'c']);
  });

  it('draws negative bars below the zero line and summarises the data', () => {
    const bars = [
      { key: '1', label: '1 Dec', value: 100 },
      { key: '2', label: '2 Dec', value: -50 },
    ];
    const g = chartGeometry(bars, 100, 150);
    expect(g.zeroY).toBe(100);
    expect(g.bars[1]!.negative).toBe(true);
    expect(g.bars[1]!.y).toBe(100);
    expect(chartSummary('Net sales by day', '1–2 Dec', bars, String)).toBe('Net sales by day, 1–2 Dec. Highest 1 Dec: 100. Lowest 2 Dec: -50.');
  });
});

describe('dashboard', () => {
  it('week change words', () => {
    expect(changeText(12)).toEqual({ words: 'Up 12 % vs last week', up: true });
    expect(changeText(-4).words).toBe('Down 4 % vs last week');
    expect(changeText(0).words).toBe('Same as last week');
  });
  it('getting started descriptions', () => {
    expect(gettingStartedDescription('price_list', { country: 'GB', progress: { value: 2, max: 5 }, trialDaysLeft: 6 })).toBe('Add at least 5 repairs you do often. 2 of 5 so far.');
    expect(gettingStartedDescription('subscribe', { country: 'GB', trialDaysLeft: 6 })).toBe('6 days left in your trial.');
    expect(gettingStartedDescription('tax_rates', { country: 'GB', trialDaysLeft: 0 })).toBe('Check the tax rates we set up for the UK.');
  });
});

describe('Sprint 6 error copy (§12.2, §18)', () => {
  const err = (statusCode: number, code: string, message: string, details?: Record<string, unknown>) =>
    new ApiRequestError({ statusCode, code, message, ...(details ? { details } : {}) });

  it('SHOP_LIMIT_REACHED is keyed by details.reason, with the blocking shop name', async () => {
    const { errorMessage } = await import('./errors');
    expect(errorMessage(err(403, 'SHOP_LIMIT_REACHED', 'x', { reason: 'UNPAID_SHOP', blockingShop: { id: 's1', name: 'Fix-It Camden' } }))).toBe(
      'Each shop has its own subscription and free trial. Subscribe Fix-It Camden before you create another shop.',
    );
    expect(errorMessage(err(403, 'SHOP_LIMIT_REACHED', 'x', { reason: 'CAP', blockingShop: null }))).toMatch(/^You own 10 shops/);
    expect(errorMessage(err(403, 'SHOP_LIMIT_REACHED', 'x', { reason: 'RATE', blockingShop: null }))).toMatch(/last hour/);
    // Without details: the contract copy (10 shops).
    expect(errorMessage(err(403, 'SHOP_LIMIT_REACHED', 'x'))).toBe('You can own up to 10 shops. Contact support if you need more.');
  });

  it('SHOP_READ_ONLY explains the reason instead of a generic error', async () => {
    const { errorMessage } = await import('./errors');
    expect(errorMessage(err(402, 'SHOP_READ_ONLY', 'x', { reason: 'PAYMENT_FAILED' }))).toMatch(/because a payment failed/);
  });

  it('billing and report codes use the §18 copy; SEATS_IN_USE keeps the API sentence', async () => {
    const { errorMessage } = await import('./errors');
    expect(errorMessage(err(422, 'EXPORT_TOO_LARGE', 'x'))).toBe('This export has more than 100,000 rows. Pick a shorter period.');
    expect(errorMessage(err(409, 'SMS_BUNDLE_UNAVAILABLE', 'x'))).toBe("SMS bundles aren't available in Pakistan yet. WhatsApp messages don't use SMS.");
    expect(errorMessage(err(409, 'SEATS_IN_USE', 'You have 7 users. Deactivate 1 before removing a seat.'))).toBe('You have 7 users. Deactivate 1 before removing a seat.');
  });

  it('the request id comes from the error body when the header is missing', () => {
    const e = new ApiRequestError({ statusCode: 500, code: 'INTERNAL', message: 'x', requestId: 'req_1' });
    expect(e.requestId).toBe('req_1');
  });

  it('a CSV that starts with the BOM and ends with Total is complete', () => {
    expect(isCompleteCsv('\uFEFFDay,Net\r\n2026-12-01,1.00\r\nTotal,1.00\r\n')).toBe(true);
  });
});
