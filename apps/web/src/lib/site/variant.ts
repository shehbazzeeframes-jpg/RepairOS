import { SiteRegion, parseSiteRegion, siteRegionFromCountry } from '@repairos/contracts';

/**
 * U4: the marketing site, legal pages and help center are prebuilt in variants (signed in or out × pricing region),
 * and `proxy.ts` rewrites each public URL to its variant. No API call, no client cookie read, no new cookie.
 *
 *   /pricing?region=uk (no session cookie)  →  /site/out-uk/pricing
 *   /help/check-in-a-device (signed in)     →  /site/in-us/help/check-in-a-device
 *
 * Only the region pages (home, features, pricing, early access) vary by region; help and legal always use `us`.
 */
export const SITE_PREFIX = '/site';

export interface SiteVariant {
  signedIn: boolean;
  region: SiteRegion;
}

export const SITE_VARIANT_KEYS = ['in', 'out'].flatMap((s) =>
  SiteRegion.options.map((r) => `${s}-${r}`),
);
/** Variants for pages that don't depend on the region. */
export const SITE_SESSION_VARIANT_KEYS = ['in-us', 'out-us'];

export function variantKey(v: SiteVariant): string {
  return `${v.signedIn ? 'in' : 'out'}-${v.region}`;
}

export function parseVariantKey(key: string): SiteVariant | null {
  const m = /^(in|out)-(us|uk|pk)$/.exec(key);
  return m ? { signedIn: m[1] === 'in', region: m[2] as SiteRegion } : null;
}

const REGION_PAGES = new Set(['/', '/features', '/pricing', '/early-access']);
const SITE_PATH = /^\/(?:features|pricing|early-access|legal(?:\/[^/]+)?|help(?:\/.*)?)?$/;

/** Is this public URL served from the prebuilt site variants? (`/` only when signed out.) */
export function isSitePath(pathname: string): boolean {
  return SITE_PATH.test(pathname);
}

/** The internal path a public site URL is rewritten to. */
export function siteRewritePath(pathname: string, v: SiteVariant): string {
  const key = variantKey({
    signedIn: v.signedIn,
    region: REGION_PAGES.has(pathname) ? v.region : 'us',
  });
  return pathname === '/' ? `${SITE_PREFIX}/${key}` : `${SITE_PREFIX}/${key}${pathname}`;
}

/** Region: a valid `?region=` wins, else the visitor's country header (MK2.2), else US. */
export function requestRegion(
  regionParam: string | null,
  countryHeader: string | null,
): SiteRegion {
  return parseSiteRegion(regionParam) ?? siteRegionFromCountry(countryHeader);
}

/** Better Auth's session cookie (`cookiePrefix: 'repairos'`; `__Secure-` on HTTPS). Presence only, never read. */
export const SESSION_COOKIE_NAMES = ['repairos.session_token', '__Secure-repairos.session_token'];

export function hasSessionCookie(cookieNames: Iterable<string>): boolean {
  for (const name of cookieNames) if (SESSION_COOKIE_NAMES.includes(name)) return true;
  return false;
}
