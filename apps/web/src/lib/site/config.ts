import { PRICES_CONFIRMED, SignupMode } from '@repairos/contracts';

/**
 * Build-time site settings (story G24, G28, U38). The site is static, so these are read when Next prerenders; the
 * proxy reads `isIndexable` again at request time for the `X-Robots-Tag` header.
 *
 * - `SITE_PUBLIC=1`: allow indexing. Refused at build while a legal page is a draft or prices aren't confirmed.
 * - `REPAIROS_ENV=staging`: always `noindex`, whatever the flags.
 * - `SIGNUP_MODE` (`code` | `open`, default `code`): the site's CTAs. The sign-up page asks the API instead.
 * - `SITE_EARLY_ACCESS=0`: flag `site.earlyAccess` off for the static site (no early-access form).
 * - `NEXT_PUBLIC_SUPPORT_EMAIL`, `NEXT_PUBLIC_STATUS_PAGE_URL`: links hidden when unset.
 */
export interface SiteConfig {
  sitePublic: boolean;
  indexable: boolean;
  signupMode: SignupMode;
  earlyAccess: boolean;
  supportEmail: string | null;
  statusPageUrl: string | null;
  appUrl: string;
}

type Env = Record<string, string | undefined>;

export function isIndexable(env: Env = process.env): boolean {
  return env.SITE_PUBLIC === '1' && env.REPAIROS_ENV !== 'staging';
}

function clean(value: string | undefined): string | null {
  const v = value?.trim();
  return v ? v : null;
}

export function siteConfig(env: Env = process.env): SiteConfig {
  const mode = SignupMode.safeParse(env.SIGNUP_MODE);
  const status = clean(env.NEXT_PUBLIC_STATUS_PAGE_URL);
  return {
    sitePublic: env.SITE_PUBLIC === '1',
    indexable: isIndexable(env),
    signupMode: mode.success ? mode.data : 'code',
    earlyAccess: env.SITE_EARLY_ACCESS !== '0',
    supportEmail: clean(env.NEXT_PUBLIC_SUPPORT_EMAIL),
    statusPageUrl: status && /^https:\/\//.test(status) ? status : null,
    appUrl: (clean(env.APP_URL) ?? 'http://localhost:3000').replace(/\/$/, ''),
  };
}

/** Why `SITE_PUBLIC=1` isn't allowed yet (G24); empty = allowed. */
export function sitePublicProblems(
  legalPages: readonly { slug: string; status: 'draft' | 'published' }[],
  pricesConfirmed: boolean = PRICES_CONFIRMED,
): string[] {
  const problems = legalPages
    .filter((p) => p.status !== 'published')
    .map((p) => `legal page "${p.slug}" is a draft`);
  if (!pricesConfirmed) problems.push('PRICES_CONFIRMED is false in packages/contracts');
  return problems;
}

/** Throws during the build when `SITE_PUBLIC=1` is set too early. Called from robots.ts (prerendered once). */
export function assertSitePublicAllowed(
  legalPages: readonly { slug: string; status: 'draft' | 'published' }[],
  env: Env = process.env,
  pricesConfirmed: boolean = PRICES_CONFIRMED,
): void {
  if (env.SITE_PUBLIC !== '1') return;
  const problems = sitePublicProblems(legalPages, pricesConfirmed);
  if (problems.length > 0) throw new Error(`SITE_PUBLIC=1 refused: ${problems.join('; ')}.`);
}
