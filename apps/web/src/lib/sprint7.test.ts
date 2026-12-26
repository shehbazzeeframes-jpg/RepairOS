import { describe, expect, it } from 'vitest';
import type { ChangelogEntry, MeResponse } from '@repairos/contracts';
import { ApiRequestError } from './api';
import { emailVerified, groupKey, lockedUntil, normaliseTotp, securityErrorCopy, showTwoFactorPrompt, sortSessions, totpSecret } from './account-security';
import { activeAnnouncements, articlesForRoute, entriesForRole, helpHref, isUnseen } from './help';
import { isSettled, isSkippable, orderItems } from './onboarding';
import { safeNextPath, signedOutTarget } from './redirects';
import { shortcutAreasFor } from './shortcuts';
import { browserLabel, routeTemplate } from './support';
import { duplicateTargets, mappingProblem, uploadProblem } from '@/components/imports/ImportWizardPage';
import { qrPath } from '@/components/security/SecurityParts';
import { announcementWindow } from '@/components/FrameBanners';

const entry = (o: Partial<ChangelogEntry> & { id: string; date: string }): ChangelogEntry => ({ title: o.id, summary: 's', body: '', ...o }) as ChangelogEntry;

describe('account security helpers', () => {
  it('reads the TOTP secret and groups it in fours', () => {
    const uri = 'otpauth://totp/RepairOS:owner%40shop.test?secret=JBSWY3DPEHPK3PXP&issuer=RepairOS';
    expect(totpSecret(uri)).toBe('JBSWY3DPEHPK3PXP');
    expect(groupKey('JBSWY3DPEHPK3PXP')).toBe('JBSW Y3DP EHPK 3PXP');
    expect(totpSecret('not a uri')).toBeNull();
  });

  it('keeps only six digits of a typed or pasted code', () => {
    expect(normaliseTotp('123 456')).toBe('123456');
    expect(normaliseTotp('12-34-56-78')).toBe('123456');
  });

  it('maps 429 to a lockout time from Retry-After', () => {
    const err = new ApiRequestError({ statusCode: 429, code: 'RATE_LIMITED', message: 'x' }, { retryAfterSeconds: 60 });
    expect(lockedUntil(err, 1_000)?.getTime()).toBe(61_000);
    expect(lockedUntil(new Error('x'))).toBeNull();
    expect(securityErrorCopy(new ApiRequestError({ statusCode: 401, code: 'INVALID_CODE', message: 'x' }))).toMatch(/code/i);
  });

  it('puts this device first, then newest activity', () => {
    const s = (id: string, isCurrent: boolean, lastActiveAt: string) => ({ id, isCurrent, lastActiveAt }) as Parameters<typeof sortSessions>[0][number];
    const sorted = sortSessions([s('a', false, '2026-12-20T10:00:00Z'), s('b', true, '2026-12-01T10:00:00Z'), s('c', false, '2026-12-25T10:00:00Z')]);
    expect(sorted.map((x) => x.id)).toEqual(['b', 'c', 'a']);
  });

  it('shows the owner 2FA prompt only when flagged, off and not snoozed', () => {
    const base = {
      user: { id: 'u', name: 'O', email: 'o@x.test', twoFactorEnabled: false },
      flags: { 'security.2faPrompt': true },
      activeShop: { id: 's1' },
      memberships: [{ shopId: 's1', isOwner: true, welcomeSeenAt: null }],
      permissions: [],
    } as unknown as MeResponse;
    const now = Date.parse('2026-12-26T12:00:00Z');
    expect(showTwoFactorPrompt(base, now)).toBe(true);
    expect(showTwoFactorPrompt({ ...base, flags: {} }, now)).toBe(false);
    expect(showTwoFactorPrompt({ ...base, memberships: [{ ...base.memberships[0]!, isOwner: false }] }, now)).toBe(false);
    // The API's computed value wins, but never with the flag off.
    expect(showTwoFactorPrompt({ ...base, user: { ...base.user, showTwoFactorPrompt: false } }, now)).toBe(false);
    expect(showTwoFactorPrompt({ ...base, flags: {}, user: { ...base.user, showTwoFactorPrompt: true } }, now)).toBe(false);
    expect(showTwoFactorPrompt({ ...base, user: { ...base.user, twoFactorPromptDismissedAt: '2026-12-20T12:00:00Z' } }, now)).toBe(false);
    expect(showTwoFactorPrompt({ ...base, user: { ...base.user, twoFactorPromptDismissedAt: '2026-12-01T12:00:00Z' } }, now)).toBe(true);
  });

  it('treats a missing emailVerified as verified', () => {
    expect(emailVerified({ user: { id: 'u', name: 'n', email: 'e' } } as MeResponse)).toBe(true);
    expect(emailVerified({ user: { id: 'u', name: 'n', email: 'e', emailVerified: false } } as MeResponse)).toBe(false);
  });

  it('draws a QR path for an otpauth URI', () => {
    const q = qrPath('otpauth://totp/RepairOS:a?secret=JBSWY3DPEHPK3PXP');
    expect(q.size).toBeGreaterThan(20);
    expect(q.d).toMatch(/^M/);
  });
});

describe('sign-in redirects', () => {
  it('accepts same-origin paths only', () => {
    expect(safeNextPath('/tickets/42?x=1')).toBe('/tickets/42');
    expect(safeNextPath('//evil.test')).toBeNull();
    expect(safeNextPath('https://evil.test')).toBeNull();
    expect(safeNextPath('/sign-in')).toBeNull();
    expect(safeNextPath('/api/me')).toBeNull();
  });

  it('builds the signed-out target', () => {
    expect(signedOutTarget('/tickets/42')).toBe('/sign-in?signedOut=1&next=%2Ftickets%2F42');
    expect(signedOutTarget('/')).toBe('/sign-in?signedOut=1');
  });
});

describe('help', () => {
  it('maps ids out of paths', () => {
    expect(routeTemplate('/tickets/tkt_123')).toBe('/tickets/[id]');
    expect(routeTemplate('/tickets/new')).toBe('/tickets/new');
    expect(routeTemplate('/customers/import')).toBe('/customers/import');
    expect(routeTemplate('/settings/imports/b_1')).toBe('/settings/imports/[batchId]');
    expect(routeTemplate('/reports/sales-summary')).toBe('/reports/[key]');
  });

  it('finds published articles for a route from the build route map', () => {
    const art = (slug: string, status: 'draft' | 'published' = 'published') => ({ slug, title: slug, summary: '', area: 'imports', roles: [], markets: [], routes: [], status });
    const index = { articles: [art('a'), art('b', 'draft')], routes: { '/tickets/[id]': ['a', 'b', 'missing'] } };
    expect(articlesForRoute(index, '/tickets/tkt_1').map((a) => a.slug)).toEqual(['a']);
    expect(articlesForRoute(index, '/sales')).toEqual([]);
    expect(helpHref('set-up-tax', 'GB')).toBe('/help/set-up-tax?market=GB');
  });

  it('filters the changelog by role and seen date', () => {
    const list = [entry({ id: 'a', date: '2026-12-20' }), entry({ id: 'b', date: '2026-12-26', roles: ['OWNER'] })];
    expect(entriesForRole(list, 'TECHNICIAN').map((e) => e.id)).toEqual(['a']);
    expect(entriesForRole(list, 'OWNER').map((e) => e.id)).toEqual(['b', 'a']);
    expect(isUnseen(list[1]!, '2026-12-21T00:00:00Z')).toBe(true);
    expect(isUnseen(list[0]!, '2026-12-21T00:00:00Z')).toBe(false);
    expect(isUnseen(list[0]!, null)).toBe(true);
  });

  it('shows announcements inside their window, warnings first, not dismissed', () => {
    const now = Date.parse('2026-12-28T12:00:00Z');
    const list = [
      entry({ id: 'info', date: '2026-12-27', banner: true, startsAt: '2026-12-27T00:00:00Z', endsAt: '2026-12-30T00:00:00Z', severity: 'info' }),
      entry({ id: 'warn', date: '2026-12-26', banner: true, startsAt: '2026-12-26T00:00:00Z', endsAt: '2026-12-29T00:00:00Z', severity: 'warning' }),
      entry({ id: 'past', date: '2026-12-01', banner: true, startsAt: '2026-12-01T00:00:00Z', endsAt: '2026-12-02T00:00:00Z' }),
    ];
    expect(activeAnnouncements(list, 'OWNER', [], now).map((e) => e.id)).toEqual(['warn', 'info']);
    expect(activeAnnouncements(list, 'OWNER', ['warn'], now).map((e) => e.id)).toEqual(['info']);
  });

  it('formats an announcement window in the shop zone', () => {
    const t = announcementWindow({ startsAt: '2026-12-29T03:00:00Z', endsAt: '2026-12-29T03:30:00Z' }, 'en-GB', 'Europe/London');
    expect(t).toContain('29 Dec');
    expect(t).toContain('03:00');
    expect(t).toContain('03:30');
  });


  it('describes a browser without the full user agent', () => {
    expect(browserLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36')).toBe('Chrome 131 on Windows');
    expect(browserLabel('')).toBe('Unknown browser');
  });

  it('lists only the shortcuts my permissions allow', () => {
    const none = shortcutAreasFor([]).flatMap((a) => a.rows.map((r) => r.action));
    const all = shortcutAreasFor(['tickets.edit', 'tickets.view', 'pos.discount', 'reports.export'] as never).flatMap((a) => a.rows.map((r) => r.action));
    expect(all.length).toBeGreaterThan(none.length);
  });
});

describe('onboarding', () => {
  it('orders the checklist and knows what can be skipped', () => {
    const items = [
      { key: 'two_factor', done: false },
      { key: 'shop_details', done: true },
      { key: 'watch_tour', done: false, skipped: true },
    ] as Parameters<typeof orderItems>[0];
    expect(orderItems(items)[0]!.key).toBe('watch_tour');
    expect(isSkippable('shop_details')).toBe(false);
    expect(isSkippable('import_customers')).toBe(true);
    expect(items.filter(isSettled).length).toBe(2);
  });
});

describe('imports wizard rules', () => {
  const cols = [
    { index: 0, header: 'Name' },
    { index: 1, header: 'Mobile' },
    { index: 2, header: 'Phone' },
  ];
  it('flags a second column mapped to the same field', () => {
    const d = duplicateTargets(cols, { 0: 'full_name', 1: 'phone', 2: 'phone' });
    expect(d.get(2)).toBe('Mobile');
    expect(d.has(1)).toBe(false);
  });
  it('uses the shared mapping rules (customers need a name or phone)', () => {
    const one = [{ index: 0, header: 'A' }];
    expect(mappingProblem('customers', one, { 0: 'email' })).toBeTruthy();
    expect(mappingProblem('customers', one, { 0: 'phone' })).toBeNull();
    // A duplicate is shown on the column, not as the page rule.
    expect(mappingProblem('customers', cols, { 0: 'full_name', 1: 'phone', 2: 'phone' })).toBeNull();
  });
  it('turns upload errors into field or banner copy', () => {
    const tooBig = new ApiRequestError({ statusCode: 413, code: 'IMPORT_TOO_LARGE' as never, message: 'x', details: { rowCount: 34000, maxRows: 20000 } });
    expect(uploadProblem(tooBig, 'customers', 'en-GB').banner?.title).toBe('This file has 34,000 rows');
    expect(uploadProblem(tooBig, 'customers', 'en-GB').banner?.description).toMatch(/20,000/);
    const bytes = new ApiRequestError({ statusCode: 413, code: 'FILE_TOO_LARGE' as never, message: 'x' });
    expect(uploadProblem(bytes, 'customers', 'en-GB').field?.message).toMatch(/4 MB/);
    const off = new ApiRequestError({ statusCode: 404, code: 'NOT_FOUND' as never, message: 'x' });
    expect(uploadProblem(off, 'tickets', 'en-GB').banner?.title).toMatch(/isn't available/);
    const bad = new ApiRequestError({ statusCode: 400, code: 'CSV_INVALID' as never, message: 'unreadable' });
    expect(uploadProblem(bad, 'customers', 'en-GB').field?.message).toMatch(/CSV UTF-8/);
    const net = new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR' as never, message: 'x' });
    expect(uploadProblem(net, 'customers', 'en-GB').banner?.title).toBe('The upload failed');
  });
});
