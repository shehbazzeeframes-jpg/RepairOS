import { describe, expect, it } from 'vitest';
import {
  ChangelogEntryFrontmatter,
  EarlyAccessRequestInput,
  PilotCodeSchema,
  SupportRequestInput,
  normalizePilotCode,
  parseSiteRegion,
  siteRegionFromCountry,
} from './site';

describe('site contracts', () => {
  it('normalises pilot codes as typed', () => {
    expect(normalizePilotCode('abcd1234')).toBe('ABCD-1234');
    expect(normalizePilotCode(' ab cd-12 34 ')).toBe('ABCD-1234');
    expect(normalizePilotCode('AB')).toBe('AB');
    expect(normalizePilotCode('ABCD')).toBe('ABCD');
    expect(PilotCodeSchema.parse('abcd 1234')).toBe('ABCD-1234');
    expect(PilotCodeSchema.safeParse('ABC').success).toBe(false);
  });

  it('maps the visitor country header to a region, defaulting to US', () => {
    expect(siteRegionFromCountry('GB')).toBe('uk');
    expect(siteRegionFromCountry('pk')).toBe('pk');
    expect(siteRegionFromCountry('DE')).toBe('us');
    expect(siteRegionFromCountry(null)).toBe('us');
    expect(parseSiteRegion('UK')).toBe('uk');
    expect(parseSiteRegion('fr')).toBeNull();
  });

  it('keeps the support path free of query strings', () => {
    const base = {
      topic: 'QUESTION',
      message: 'The printer prints blank labels.',
      context: { appVersion: 'abc', browser: 'Chrome' },
    };
    expect(
      SupportRequestInput.safeParse({
        ...base,
        context: { ...base.context, path: '/tickets/[id]' },
      }).success,
    ).toBe(true);
    expect(
      SupportRequestInput.safeParse({
        ...base,
        context: { ...base.context, path: '/s/abc?token=x' },
      }).success,
    ).toBe(false);
    expect(
      SupportRequestInput.safeParse({
        ...base,
        message: 'short',
        context: { ...base.context, path: '/' },
      }).success,
    ).toBe(false);
  });

  it('validates early access and changelog banners', () => {
    expect(
      EarlyAccessRequestInput.safeParse({
        name: 'Sara',
        shopName: 'Fix-It',
        email: 'sara@fixit.co.uk',
        country: 'GB',
        staffCount: '2-5',
      }).success,
    ).toBe(true);
    expect(
      ChangelogEntryFrontmatter.safeParse({
        date: '2026-12-20',
        title: 'Maintenance',
        summary: 'x',
        banner: true,
      }).success,
    ).toBe(false);
  });
});
