import { z } from 'zod';
import { IsoDateTime } from './common';
import { CountryCode } from './markets';
import { Role, ROLE_LABELS } from './roles';
import { type HelpArticleFrontmatter, normalizePilotCode } from './site';

/**
 * Sprint 7 §6 beta operations, API side: pilot codes (PB1, G28), early access limits (G29), feature flags (PB6, G31),
 * Contact support storage (CS1, G22) and the help route map (HC2). The request/response schemas the web builds on
 * (SignupConfigResponse, PilotCodeSchema, PilotCodeCheck*, OnboardingDefaultsResponse, EarlyAccessRequestInput,
 * SupportRequestInput, ChangelogEntryFrontmatter, Help*) live in `./site` and are the single source.
 */

export const SIGNUP_CONFIG_PATH = '/api/public/signup-config';

// ---------- Pilot codes (PB1) ----------

/** "ABCD1234" → "ABCD-1234" (same as the web's `normalizePilotCode`). */
export function formatPilotCode(raw: string): string {
  return normalizePilotCode(raw);
}

export const PILOT_CODE_CHECK_PATH = '/api/pilot-codes/check';
/** Pilot code checks per IP per hour (PB1.2). Sign-up attempts with a code count against the same bucket. */
export const PILOT_CODE_CHECKS_PER_HOUR = 10;
export const MAX_COMPLIMENTARY_DAYS = 366;

// ---------- Early access (PB1.6, G29) ----------

export const EARLY_ACCESS_PATH = '/api/early-access';
export const EARLY_ACCESS_PER_HOUR = 3;

// ---------- Feature flags (PB6, G31) ----------

export interface FeatureFlagDef {
  description: string;
  default: boolean;
  owner: string;
  /** Flags are temporary: a test fails after this date (PB6.5). */
  removeBy: string;
}

export const FEATURE_FLAG_KEYS = ['import.openTickets', 'help.videos', 'security.2faPrompt', 'site.earlyAccess'] as const;
export const FeatureFlagKey = z.enum(FEATURE_FLAG_KEYS);
export type FeatureFlagKey = z.infer<typeof FeatureFlagKey>;

export const FEATURE_FLAGS: Record<FeatureFlagKey, FeatureFlagDef> = {
  'import.openTickets': { description: 'Open-ticket import (§3.2); on for pilots', default: false, owner: 'tech lead', removeBy: '2027-06-30' },
  'help.videos': { description: 'Video slots on help articles and the welcome dialog', default: false, owner: 'tech lead', removeBy: '2027-06-30' },
  'security.2faPrompt': { description: 'Owner banner and checklist item for two-step verification', default: true, owner: 'tech lead', removeBy: '2027-06-30' },
  'site.earlyAccess': { description: '"Request early access" without a pilot code', default: true, owner: 'tech lead', removeBy: '2027-06-30' },
};

export type FeatureFlags = Record<FeatureFlagKey, boolean>;
export const FeatureFlagsSchema = z.record(FeatureFlagKey, z.boolean());

/** Env kill switches: comma-separated keys (`FLAGS_FORCE_OFF` wins over `FLAGS_FORCE_ON`). Unknown keys throw. */
export function parseFlagList(raw: string | undefined): FeatureFlagKey[] {
  const keys = (raw ?? '').split(',').map((k) => k.trim()).filter(Boolean);
  for (const k of keys) if (!FeatureFlagKey.safeParse(k).success) throw new Error(`Unknown feature flag "${k}" (contracts FEATURE_FLAGS)`);
  return keys as FeatureFlagKey[];
}

/** PB6.2: env kill switch → per-shop override → declared default. */
export function resolveFlags(input: {
  forceOff: readonly FeatureFlagKey[];
  forceOn: readonly FeatureFlagKey[];
  shopOverrides?: Partial<Record<string, boolean>>;
}): FeatureFlags {
  const out = {} as FeatureFlags;
  for (const key of FEATURE_FLAG_KEYS) {
    if (input.forceOff.includes(key)) out[key] = false;
    else if (input.forceOn.includes(key)) out[key] = true;
    else out[key] = input.shopOverrides?.[key] ?? FEATURE_FLAGS[key].default;
  }
  return out;
}

/** Flags whose `removeBy` date is before `today` (YYYY-MM-DD). */
export function expiredFlags(today: string): FeatureFlagKey[] {
  return FEATURE_FLAG_KEYS.filter((k) => FEATURE_FLAGS[k].removeBy < today);
}

// ---------- Contact support (CS1, G22) ----------

export const SUPPORT_REQUESTS_PER_HOUR = 5;

export const SupportRequestCreated = z.object({ id: z.string(), createdAt: IsoDateTime });
export type SupportRequestCreated = z.infer<typeof SupportRequestCreated>;

/** What the API stores and emails as context (CS1.2): the browser's `SupportRequestContext` plus server facts. */
export const SupportRequestStoredContext = z.object({
  shopId: z.string(),
  shopName: z.string(),
  role: Role,
  market: CountryCode,
  billingState: z.string(),
  path: z.string(),
  appVersion: z.string().nullable(),
  apiVersion: z.string(),
  browser: z.string().nullable(),
  lastErrorRequestId: z.string().nullable(),
});
export type SupportRequestStoredContext = z.infer<typeof SupportRequestStoredContext>;

/** The context rows of the support-inbox email (label, value), in order; the API and the retry job use the same rows. */
export function supportRequestContextLines(c: SupportRequestStoredContext): [string, string][] {
  return [
    ['Shop', `${c.shopName} (${c.shopId})`],
    ['Role', ROLE_LABELS[c.role]],
    ['Market', c.market],
    ['Billing', c.billingState],
    ['Page', c.path],
    ['App version', c.appVersion ?? '—'],
    ['API version', c.apiVersion],
    ['Browser', c.browser ?? '—'],
    ['Last error request', c.lastErrorRequestId ?? '—'],
  ];
}

/**
 * Support-inbox email retry (daily job, apps/worker `support-email-retry` and the Vercel daily cron): a request whose
 * email was not sent (`emailedAt` null) is retried while it has had fewer than SUPPORT_EMAIL_MAX_ATTEMPTS attempts
 * (the first send in the request counts), is older than SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES (never races the request
 * that is still sending it) and younger than SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS (an inbox configured late is not flooded
 * with stale requests).
 */
export const SUPPORT_EMAIL_MAX_ATTEMPTS = 5;
export const SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES = 15;
export const SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS = 14;

/**
 * Sprint 7 review: early-access requests (PB1.6, a platform table) are emailed to the support inbox the same way:
 * `emailedAt` only when the send worked, `emailAttempts` counts every try, and the same daily job retries unsent ones
 * with the same bounds.
 */
export const EARLY_ACCESS_EMAIL_MAX_ATTEMPTS = SUPPORT_EMAIL_MAX_ATTEMPTS;
export const EARLY_ACCESS_EMAIL_RETRY_MIN_AGE_MINUTES = SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES;
export const EARLY_ACCESS_EMAIL_RETRY_MAX_AGE_DAYS = SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS;

/** What a token segment becomes in a stored support path. */
export const SUPPORT_PATH_TOKEN = ':token';

/**
 * Path prefixes (lower case, segments) whose next segment is a secret: public status links and unsubscribe links,
 * staff invites, password reset and email verification links (web pages and their API routes), the Twilio webhook key.
 */
const SUPPORT_TOKEN_PREFIXES: readonly (readonly string[])[] = [
  ['s'],
  ['u'],
  ['invite'],
  ['invites'],
  ['reset-password'],
  ['verify-email'],
  ['api', 'invites'],
  ['api', 'auth', 'reset-password'],
  ['api', 'auth', 'verify-email'],
  ['api', 'public', 's'],
  ['api', 'public', 'unsubscribe'],
  ['api', 'webhooks', 'twilio'],
];

/**
 * The page path stored and emailed with a support request (OBS-6): query and fragment dropped (they can carry
 * `?token=`), `//` collapsed, and the token segment of a token-bearing path replaced by `:token`
 * ("/s/abc…" → "/s/:token", "/invite/<t>/accept" → "/invite/:token/accept"), wherever the prefix appears. Prefixes
 * match case-insensitively and after percent-decoding. At most 300 characters.
 */
export function supportSafePath(path: string): string {
  const raw = path.split(/[?#]/)[0] ?? '';
  const segments = raw.split('/').filter((seg) => seg !== '');
  const key = (seg: string) => {
    try {
      return decodeURIComponent(seg).toLowerCase();
    } catch {
      return seg.toLowerCase();
    }
  };
  // Any position (a path pasted with a prefix, e.g. "/app/s/<token>", is redacted too); over-redacting is harmless.
  for (let at = 0; at < segments.length; at++) {
    for (const prefix of SUPPORT_TOKEN_PREFIXES) {
      const next = at + prefix.length;
      if (next < segments.length && prefix.every((p, i) => key(segments[at + i]!) === p)) segments[next] = SUPPORT_PATH_TOKEN;
    }
  }
  return `/${segments.join('/')}`.slice(0, 300);
}

/**
 * Route template → article slug for contextual help (HC2). Only published articles count unless `includeDrafts`;
 * the first article (by `order`, then slug) wins when several list the same route.
 */
export function buildRouteHelpMap(
  articles: readonly { slug: string; frontmatter: Pick<HelpArticleFrontmatter, 'routes' | 'status' | 'order'> }[],
  opts: { includeDrafts?: boolean } = {},
): Record<string, string> {
  const sorted = [...articles].sort((a, b) => (a.frontmatter.order ?? 1e9) - (b.frontmatter.order ?? 1e9) || a.slug.localeCompare(b.slug));
  const out: Record<string, string> = {};
  for (const a of sorted) {
    if (a.frontmatter.status !== 'published' && !opts.includeDrafts) continue;
    for (const r of a.frontmatter.routes ?? []) out[r] ??= a.slug;
  }
  return out;
}
