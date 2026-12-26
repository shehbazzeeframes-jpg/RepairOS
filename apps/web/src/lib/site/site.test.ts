import { describe, expect, it } from 'vitest';
import { assertSitePublicAllowed, isIndexable, siteConfig, sitePublicProblems } from './config';
import {
  annualPerMonth,
  annualSavingPct,
  extraUserLine,
  planPrice,
  smsBundle,
  spokenPlanPrice,
} from './prices';
import {
  hasSessionCookie,
  isSitePath,
  parseVariantKey,
  requestRegion,
  siteRewritePath,
} from './variant';

describe('site variants (U4)', () => {
  it('rewrites public URLs to their prebuilt variant', () => {
    expect(siteRewritePath('/', { signedIn: false, region: 'uk' })).toBe('/site/out-uk');
    expect(siteRewritePath('/pricing', { signedIn: true, region: 'pk' })).toBe(
      '/site/in-pk/pricing',
    );
    // Help and legal don't vary by region.
    expect(siteRewritePath('/help/check-in-a-device', { signedIn: false, region: 'uk' })).toBe(
      '/site/out-us/help/check-in-a-device',
    );
    expect(siteRewritePath('/legal/terms', { signedIn: true, region: 'pk' })).toBe(
      '/site/in-us/legal/terms',
    );
  });

  it('knows which paths are site paths', () => {
    for (const p of [
      '/',
      '/features',
      '/pricing',
      '/early-access',
      '/legal/terms',
      '/help',
      '/help/c/tickets',
      '/help/whats-new',
    ]) {
      expect(isSitePath(p)).toBe(true);
    }
    for (const p of [
      '/tickets',
      '/sign-in',
      '/settings/billing',
      '/pricingx',
      '/s/abc',
      '/legal/a/b',
    ]) {
      expect(isSitePath(p)).toBe(false);
    }
  });

  it('takes the region from ?region= first, then the country header', () => {
    expect(requestRegion('uk', 'US')).toBe('uk');
    expect(requestRegion('xx', 'PK')).toBe('pk');
    expect(requestRegion(null, 'DE')).toBe('us');
    expect(parseVariantKey('in-uk')).toEqual({ signedIn: true, region: 'uk' });
    expect(parseVariantKey('maybe-us')).toBeNull();
  });

  it('detects the session cookie by name only', () => {
    expect(hasSessionCookie(['repairos.session_token'])).toBe(true);
    expect(hasSessionCookie(['__Secure-repairos.session_token'])).toBe(true);
    expect(hasSessionCookie(['other'])).toBe(false);
  });
});

describe('site prices (MK2.3)', () => {
  it('formats PLAN_DISPLAY_PRICES per region', () => {
    expect(planPrice('us', 'month')).toBe('$50');
    expect(planPrice('uk', 'year')).toBe('£384');
    expect(planPrice('pk', 'month')).toBe('$20');
    expect(annualPerMonth('us')).toBe('$40');
    expect(annualPerMonth('uk')).toBe('£32');
    expect(annualSavingPct('us')).toBe(20);
    expect(extraUserLine('us')).toBe('$5 a month ($48 a year)');
    expect(extraUserLine('pk')).toBe('$2 a month ($19.20 a year)');
    expect(smsBundle('pk')).toBeNull();
    expect(smsBundle('uk')).toEqual({ segments: 1000, price: '£12' });
    expect(spokenPlanPrice('us', 'month')).toBe(
      '50 US dollars a store a month, plus sales tax where applicable',
    );
  });
});

describe('SITE_PUBLIC guard (G24)', () => {
  const drafts = [{ slug: 'terms', status: 'draft' as const }];
  it('refuses SITE_PUBLIC=1 with draft legal pages or unconfirmed prices', () => {
    expect(() => assertSitePublicAllowed(drafts, { SITE_PUBLIC: '1' }, true)).toThrow(/terms/);
    expect(() => assertSitePublicAllowed([], { SITE_PUBLIC: '1' }, false)).toThrow(
      /PRICES_CONFIRMED/,
    );
    expect(() => assertSitePublicAllowed(drafts, {}, false)).not.toThrow();
    expect(sitePublicProblems([{ slug: 'terms', status: 'published' }], true)).toEqual([]);
  });

  it('never indexes staging', () => {
    expect(isIndexable({ SITE_PUBLIC: '1' })).toBe(true);
    expect(isIndexable({ SITE_PUBLIC: '1', REPAIROS_ENV: 'staging' })).toBe(false);
    expect(isIndexable({})).toBe(false);
    expect(siteConfig({}).signupMode).toBe('code');
    expect(
      siteConfig({ NEXT_PUBLIC_STATUS_PAGE_URL: 'javascript:alert(1)' }).statusPageUrl,
    ).toBeNull();
  });
});
