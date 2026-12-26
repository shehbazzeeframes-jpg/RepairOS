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
