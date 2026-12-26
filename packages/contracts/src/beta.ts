import { z } from 'zod';
import { IsoDateTime, LocalDate } from './common';
import { CountryCode } from './markets';
import { Role } from './roles';

/**
 * Sprint 7 §6 beta operations: sign-up mode and pilot codes (PB1, G28), early access (G29), feature flags (PB6, G31),
 * Contact support (CS1, G22), changelog / announcements (PB2, G30) and help-article frontmatter (HC1, G19).
 */

// ---------- Sign-up mode (G28) ----------

/** `code`: sign-up needs a pilot code (production default during the beta); `open`: anyone (dev/test/staging default). */
export const SignupMode = z.enum(['code', 'open']);
export type SignupMode = z.infer<typeof SignupMode>;

/** GET /api/public/signup-config · public, `Cache-Control: public, max-age=60` → 200. */
export const SignupConfigResponse = z.object({
  mode: SignupMode,
  /** Flag `site.earlyAccess` (global value): show "Request early access" without a code. */
  earlyAccess: z.boolean(),
  /** SUPPORT_EMAIL when set (signed-out "Email support"). */
  supportEmail: z.string().email().optional(),
});
export type SignupConfigResponse = z.infer<typeof SignupConfigResponse>;

export const SIGNUP_CONFIG_PATH = '/api/public/signup-config';

// ---------- Pilot codes (PB1) ----------

/**
 * A pilot code as typed or linked: case, spaces and hyphens don't matter ("abcd 1234" = "ABCD-1234"). Normalised to
 * upper-case letters/digits in groups of 4 joined by "-". 8–16 letters or digits.
 */
export const PilotCodeSchema = z
  .string()
  .max(40)
  .transform((v) => v.toUpperCase().replace(/[^A-Z0-9]/g, ''))
  .refine((v) => v.length >= 8 && v.length <= 16, { message: "This code isn't valid. Check the link or contact us." })
  .transform(formatPilotCode);
export type PilotCode = z.infer<typeof PilotCodeSchema>;

/** "ABCD1234" → "ABCD-1234". */
export function formatPilotCode(raw: string): string {
  const v = raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return (v.match(/.{1,4}/g) ?? []).join('-');
}

/** POST /api/pilot-codes/check · public, 10 per IP per hour → 200 `PilotCodeCheckResponse` or 400 PILOT_CODE_INVALID (every reason). */
export const PilotCodeCheckInput = z.object({ code: PilotCodeSchema }).strict();
export type PilotCodeCheckInput = z.infer<typeof PilotCodeCheckInput>;
export const PilotCodeCheckResponse = z.object({
  valid: z.literal(true),
  market: CountryCode.optional(),
  complimentaryDays: z.number().int().positive().optional(),
});
export type PilotCodeCheckResponse = z.infer<typeof PilotCodeCheckResponse>;
export const PILOT_CODE_CHECK_PATH = '/api/pilot-codes/check';
/** Pilot code checks per IP per hour (PB1.2). Sign-up attempts with a code count against the same bucket. */
export const PILOT_CODE_CHECKS_PER_HOUR = 10;
export const MAX_COMPLIMENTARY_DAYS = 366;

/**
 * GET /api/onboarding/defaults · signed in → 200. `lockedCountry` is the market of the pilot code this user signed up
 * with (not yet used for a shop): the onboarding wizard presets it and the API refuses another country (400).
 */
export const OnboardingDefaultsResponse = z.object({
  lockedCountry: CountryCode.optional(),
  pilot: z.object({ complimentaryDays: z.number().int().positive().nullable() }).optional(),
});
export type OnboardingDefaultsResponse = z.infer<typeof OnboardingDefaultsResponse>;

// ---------- Early access (PB1.6, G29) ----------

export const EarlyAccessCountry = z.enum(['US', 'GB', 'PK', 'OTHER']);
export const StaffCountBucket = z.enum(['1', '2-5', '6-10', '10+']);

/**
 * POST /api/early-access · public, 3 per IP per hour (429 + Retry-After) → 204. `website` is a honeypot: when filled
 * the answer is the same 204 and nothing is stored or sent.
 */
export const EarlyAccessRequestInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    shopName: z.string().trim().min(1).max(120),
    email: z.string().trim().toLowerCase().email().max(254),
    country: EarlyAccessCountry,
    currentTool: z.string().trim().max(120).optional(),
    staffCount: StaffCountBucket,
    website: z.string().max(200).optional(),
  })
  .strict();
export type EarlyAccessRequestInput = z.infer<typeof EarlyAccessRequestInput>;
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

export const SUPPORT_TOPICS = ['QUESTION', 'BROKEN', 'IMPORT_HELP', 'BILLING', 'IDEA'] as const;
export const SupportTopic = z.enum(SUPPORT_TOPICS);
export type SupportTopic = z.infer<typeof SupportTopic>;
export const SUPPORT_TOPIC_LABELS: Record<SupportTopic, string> = {
  QUESTION: 'Question',
  BROKEN: "Something's broken",
  IMPORT_HELP: 'Import help',
  BILLING: 'Billing',
  IDEA: 'Feature idea',
};
export const SUPPORT_MESSAGE_MIN = 10;
export const SUPPORT_MESSAGE_MAX = 5000;
export const SUPPORT_REQUESTS_PER_HOUR = 5;

/**
 * POST /api/support/requests · any member of the active shop (also read-only shops) → 201 `SupportRequestCreated`.
 * `context.path` loses its query string and fragment server-side (no tokens). Shop, role, market and billing state are
 * added by the API. 429 RATE_LIMITED with Retry-After after 5 per user per hour.
 */
export const SupportRequestInput = z
  .object({
    topic: SupportTopic,
    message: z.string().trim().min(SUPPORT_MESSAGE_MIN).max(SUPPORT_MESSAGE_MAX),
    context: z
      .object({
        path: z.string().max(300),
        appVersion: z.string().max(80).optional(),
        browser: z.string().max(300).optional(),
        lastErrorRequestId: z.string().regex(/^[\w-]{1,64}$/).optional(),
      })
      .strict(),
  })
  .strict();
export type SupportRequestInput = z.infer<typeof SupportRequestInput>;
export const SupportRequestCreated = z.object({ id: z.string(), createdAt: IsoDateTime });
export type SupportRequestCreated = z.infer<typeof SupportRequestCreated>;
export const SUPPORT_REQUESTS_PATH = '/api/support/requests';

/** What the API stores and emails as context (CS1.2). */
export const SupportRequestContext = z.object({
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
export type SupportRequestContext = z.infer<typeof SupportRequestContext>;

/** Strips query and fragment from a page path ("/tickets/abc?x=1#y" → "/tickets/abc"). */
export function supportSafePath(path: string): string {
  const p = path.split(/[?#]/)[0] ?? '';
  return p.startsWith('/') ? p.slice(0, 300) : `/${p}`.slice(0, 300);
}

// ---------- Changelog and announcements (PB2, G30) ----------

export const AnnouncementSeverity = z.enum(['info', 'warning']);

/** Frontmatter of `apps/web/content/changelog/*.md` (validated at build). */
export const ChangelogEntryFrontmatter = z
  .object({
    date: LocalDate,
    title: z.string().min(1).max(120),
    summary: z.string().min(1).max(300),
    roles: z.array(Role).optional(),
    help: z.string().regex(/^[a-z0-9-]+$/).optional(),
    banner: z.boolean().optional(),
    startsAt: IsoDateTime.optional(),
    endsAt: IsoDateTime.optional(),
    severity: AnnouncementSeverity.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.banner && (!v.startsAt || !v.endsAt)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['startsAt'], message: 'A banner needs startsAt and endsAt' });
    if (v.startsAt && v.endsAt && v.endsAt <= v.startsAt) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['endsAt'], message: 'endsAt must be after startsAt' });
  });
export type ChangelogEntryFrontmatter = z.infer<typeof ChangelogEntryFrontmatter>;

// ---------- Help articles (HC1, G19) ----------

export const HELP_AREAS = [
  'getting-started',
  'tickets',
  'customers',
  'notifications',
  'printing',
  'inventory',
  'sales',
  'reports',
  'billing',
  'account',
  'importing',
] as const;
export const HelpArea = z.enum(HELP_AREAS);
export type HelpArea = z.infer<typeof HelpArea>;

export const HelpVideo = z
  .object({
    provider: z.enum(['youtube', 'none']),
    id: z.string().regex(/^[\w-]{6,20}$/).optional(),
    title: z.string().min(1).max(120),
    durationSec: z.number().int().positive().optional(),
    poster: z.string().optional(),
  })
  .strict()
  .refine((v) => v.provider === 'none' || !!v.id, { message: 'A YouTube video needs an id', path: ['id'] });

/** Frontmatter of `apps/web/content/help/*.md` (validated at build). `routes` are app route templates ("/tickets/[id]"). */
export const HelpArticleFrontmatter = z
  .object({
    title: z.string().min(1).max(120),
    summary: z.string().min(1).max(300),
    area: HelpArea,
    roles: z.array(Role).min(1),
    markets: z.array(z.enum(['all', 'US', 'GB', 'PK'])).min(1),
    routes: z.array(z.string().regex(/^\/[\w\-/[\]]*$/)).default([]),
    video: HelpVideo.optional(),
    status: z.enum(['draft', 'published']),
    updated: LocalDate,
    order: z.number().int().optional(),
    related: z.array(z.string().regex(/^[a-z0-9-]+$/)).optional(),
    keywords: z.array(z.string().max(40)).optional(),
  })
  .strict();
export type HelpArticleFrontmatter = z.infer<typeof HelpArticleFrontmatter>;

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
