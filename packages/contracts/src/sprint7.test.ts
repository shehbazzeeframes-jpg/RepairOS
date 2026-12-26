import { describe, expect, it } from 'vitest';
import {
  buildRouteHelpMap,
  EarlyAccessRequestInput,
  expiredFlags,
  FEATURE_FLAG_KEYS,
  FEATURE_FLAGS,
  formatPlanPrice,
  parseFlagList,
  parseUserAgent,
  PilotCodeSchema,
  resolveFlags,
  shouldPromptTwoFactor,
  SKIPPABLE_ITEMS,
  SupportRequestInput,
  supportSafePath,
} from './index';

describe('Sprint 7 contracts', () => {
  it('pilot codes normalise case, spaces and hyphens', () => {
    expect(PilotCodeSchema.parse('abcd 1234')).toBe('ABCD-1234');
    expect(PilotCodeSchema.parse('ABCD-1234-efgh')).toBe('ABCD-1234EFGH');
    expect(PilotCodeSchema.safeParse('abc').success).toBe(false);
  });

  it('feature flags: env kill switch → shop override → default; unknown keys throw', () => {
    expect(resolveFlags({ forceOff: [], forceOn: [] })['security.2faPrompt']).toBe(true);
    expect(resolveFlags({ forceOff: [], forceOn: [], shopOverrides: { 'help.videos': true } })['help.videos']).toBe(true);
    expect(resolveFlags({ forceOff: ['help.videos'], forceOn: ['help.videos'], shopOverrides: { 'help.videos': true } })['help.videos']).toBe(false);
    expect(parseFlagList(' help.videos , site.earlyAccess')).toEqual(['help.videos', 'site.earlyAccess']);
    expect(() => parseFlagList('nope')).toThrow(/Unknown feature flag/);
  });

  it('PB6.1: every flag has an owner and a removal date; this test fails once one is overdue', () => {
    for (const k of FEATURE_FLAG_KEYS) {
      expect(FEATURE_FLAGS[k].owner).toBeTruthy();
      expect(FEATURE_FLAGS[k].removeBy).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
    expect(expiredFlags(new Date().toISOString().slice(0, 10))).toEqual([]);
  });

  it('2FA prompt: owners without 2FA, again 14 days after dismissal', () => {
    const now = new Date('2027-01-20T00:00:00Z');
    expect(shouldPromptTwoFactor({ isOwner: true, twoFactorEnabled: false, flagOn: true, dismissedAt: null, now })).toBe(true);
    expect(shouldPromptTwoFactor({ isOwner: false, twoFactorEnabled: false, flagOn: true, dismissedAt: null, now })).toBe(false);
    expect(shouldPromptTwoFactor({ isOwner: true, twoFactorEnabled: false, flagOn: true, dismissedAt: new Date('2027-01-10T00:00:00Z'), now })).toBe(false);
    expect(shouldPromptTwoFactor({ isOwner: true, twoFactorEnabled: false, flagOn: true, dismissedAt: new Date('2027-01-06T00:00:00Z'), now })).toBe(true);
  });

  it('user agents and support paths', () => {
    expect(parseUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toMatchObject({ browser: 'Safari', deviceKind: 'phone' });
    expect(parseUserAgent(null)).toEqual({ browser: null, os: null, deviceKind: 'unknown' });
    expect(supportSafePath('/tickets/abc?token=x#y')).toBe('/tickets/abc');
  });

  it('OBS-6: support paths never keep a token', () => {
    const t = 'AbCdEfGhIjKlMnOpQrStUv';
    expect(supportSafePath(`/s/${t}`)).toBe('/s/:token');
    expect(supportSafePath(`/u/${t}`)).toBe('/u/:token');
    expect(supportSafePath(`/invite/${t}`)).toBe('/invite/:token');
    expect(supportSafePath(`/invite/${t}/accept`)).toBe('/invite/:token/accept');
    expect(supportSafePath(`/reset-password/${t}`)).toBe('/reset-password/:token');
    expect(supportSafePath('/reset-password?token=secret')).toBe('/reset-password');
    expect(supportSafePath('/api/auth/verify-email?token=secret&callbackURL=x')).toBe('/api/auth/verify-email');
    expect(supportSafePath(`/api/auth/reset-password/${t}`)).toBe('/api/auth/reset-password/:token');
    expect(supportSafePath(`/api/invites/${t}/accept`)).toBe('/api/invites/:token/accept');
    expect(supportSafePath(`/api/public/s/${t}`)).toBe('/api/public/s/:token');
    expect(supportSafePath(`/api/public/unsubscribe/${t}`)).toBe('/api/public/unsubscribe/:token');
    expect(supportSafePath(`/api/webhooks/twilio/${t}`)).toBe('/api/webhooks/twilio/:token');
    // Spellings: case, doubled slashes, encoded letters, a prefix in front.
    expect(supportSafePath(`/S/${t}`)).toBe('/S/:token');
    expect(supportSafePath(`//invite//${t}`)).toBe('/invite/:token');
    expect(supportSafePath(`/%73/${t}`)).toBe('/%73/:token');
    expect(supportSafePath(`/app/s/${t}`)).toBe('/app/s/:token');
    // Ordinary app paths are kept.
    expect(supportSafePath('/tickets/cm1abc2def')).toBe('/tickets/cm1abc2def');
    expect(supportSafePath('/settings/staff')).toBe('/settings/staff');
    expect(supportSafePath('/')).toBe('/');
    for (const p of [`/s/${t}`, `/invite/${t}`, `/u/${t}?x=1`]) expect(supportSafePath(p)).not.toContain(t);
  });

  it('early access and support inputs', () => {
    expect(EarlyAccessRequestInput.safeParse({ name: 'A', shopName: 'B', email: 'a@b.co', country: 'US', staffCount: '1' }).success).toBe(true);
    expect(EarlyAccessRequestInput.safeParse({ name: 'A', shopName: 'B', email: 'a@b.co', country: 'FR', staffCount: '1' }).success).toBe(false);
    expect(SupportRequestInput.safeParse({ topic: 'IDEA', message: 'too short', context: { path: '/', appVersion: 'w', browser: 'b' } }).success).toBe(false);
    expect(SupportRequestInput.safeParse({ topic: 'IDEA', message: 'A long enough idea', context: { path: '/', appVersion: 'w', browser: 'b' } }).success).toBe(true);
  });

  it('skippable checklist items exclude shop details and subscribe', () => {
    expect(SKIPPABLE_ITEMS).not.toContain('shop_details');
    expect(SKIPPABLE_ITEMS).not.toContain('subscribe');
    expect(SKIPPABLE_ITEMS).toContain('two_factor');
  });

  it('formatPlanPrice', () => {
    expect(formatPlanPrice('US', 'month')).toMatch(/^\$\d/);
    expect(formatPlanPrice('GB', 'month')).toMatch(/^£\d/);
  });

  it('buildRouteHelpMap is exported', () => {
    expect(typeof buildRouteHelpMap).toBe('function');
  });
});
