import { z } from 'zod';
import { PriceRegion } from './billing';
import { CountryCode } from './markets';
import { Role } from './roles';

/**
 * Sprint 7 public side: marketing site, pricing regions, pilot-code sign-up, early access, help center content,
 * changelog and Contact support (story §4–§6, screens sprint7.md §2–§6, contract asks 3, 4, 5, 11, 18, 20).
 *
 * Written by the web build while the API is built in parallel: where the API's final contract differs, the API's
 * wins and this file follows.
 */

/** U5: the placeholder product name (P2). One constant for the site, auth pages, page titles and emails. */
export const PRODUCT_NAME = 'RepairOS';

// ---------- Pricing regions on the site (MK2, G26) ----------

/** `?region=` values on the site. */
export const SiteRegion = z.enum(['us', 'uk', 'pk']);
export type SiteRegion = z.infer<typeof SiteRegion>;

export const SITE_REGION_TO_PRICE_REGION: Record<SiteRegion, PriceRegion> = {
  us: 'US',
  uk: 'GB',
  pk: 'PK',
};
export const PRICE_REGION_TO_SITE_REGION: Record<PriceRegion, SiteRegion> = {
  US: 'us',
  GB: 'uk',
  PK: 'pk',
};

export const SITE_REGION_LABELS: Record<SiteRegion, string> = {
  us: 'US',
  uk: 'UK',
  pk: 'Pakistan',
};
/** "Showing prices for {the United States}." */
export const SITE_REGION_NAMES: Record<SiteRegion, string> = {
  us: 'the United States',
  uk: 'the United Kingdom',
  pk: 'Pakistan',
};

/** MK2.2: the visitor's country header (`x-vercel-ip-country`) → region; anything else → US. */
export function siteRegionFromCountry(country: string | null | undefined): SiteRegion {
  const c = (country ?? '').trim().toUpperCase();
  if (c === 'GB' || c === 'UK') return 'uk';
  if (c === 'PK') return 'pk';
  return 'us';
}

/** A `?region=` value, or null when missing or unknown (the page falls back to the default). */
export function parseSiteRegion(value: string | null | undefined): SiteRegion | null {
  const r = SiteRegion.safeParse((value ?? '').trim().toLowerCase());
  return r.success ? r.data : null;
}

// ---------- Sign-up mode and pilot codes (PB1, G28, contract asks 3–4) ----------

export const SignupMode = z.enum(['code', 'open']);
export type SignupMode = z.infer<typeof SignupMode>;

/** GET /api/public/signup-config · public, cacheable 60 s → 200. The API's mode wins over any build-time value. */
export const SignupConfigResponse = z.object({
  mode: SignupMode,
  /** Flag `site.earlyAccess`: show "Request early access" when there is no code. */
  earlyAccess: z.boolean(),
  supportEmail: z.string().email().optional(),
});
export type SignupConfigResponse = z.infer<typeof SignupConfigResponse>;

/**
 * Pilot code as typed or pasted: uppercase, spaces and stray characters removed, a hyphen after the 4th character
 * ("abcd1234" → "ABCD-1234"). Used as the user types, so a partial code stays partial ("AB" → "AB").
 */
export function normalizePilotCode(raw: string): string {
  const chars = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 16);
  return chars.length > 4 ? `${chars.slice(0, 4)}-${chars.slice(4)}` : chars;
}

export const PILOT_CODE_PATTERN = /^[A-Z0-9]{4}-[A-Z0-9]{4,12}$/;

/** A complete pilot code after normalising. */
export const PilotCodeSchema = z
  .string()
  .transform(normalizePilotCode)
  .refine((v) => PILOT_CODE_PATTERN.test(v), {
    message: 'Enter the code we sent you, like ABCD-1234.',
  });

/** POST /api/pilot-codes/check · public, rate limited 10/IP/hour. */
export const PilotCodeCheckInput = z.object({ code: PilotCodeSchema });
export type PilotCodeCheckInput = z.infer<typeof PilotCodeCheckInput>;

/** 200 for a valid code. Invalid, used-up and expired codes all answer `400 PILOT_CODE_INVALID` (same message). */
export const PilotCodeCheckResponse = z.object({
  /** The code presets the shop's country; onboarding locks it (U18). */
  market: CountryCode.optional(),
  /** Complimentary period the new shop gets; absent = the normal 14-day trial. */
  complimentaryDays: z.number().int().positive().optional(),
});
export type PilotCodeCheckResponse = z.infer<typeof PilotCodeCheckResponse>;

/** Extra field on the Better Auth sign-up body (`POST /api/auth/sign-up/email`). */
export const SignUpPilotFields = z.object({ pilotCode: PilotCodeSchema.optional() });
export type SignUpPilotFields = z.infer<typeof SignUpPilotFields>;

/** GET /api/onboarding/defaults · signed in → the market reserved by the user's pilot code, if any. */
export const OnboardingDefaultsResponse = z.object({ lockedCountry: CountryCode.optional() });
export type OnboardingDefaultsResponse = z.infer<typeof OnboardingDefaultsResponse>;

/** Error codes of the public Sprint 7 routes (string codes; the API adds them to `ApiErrorCode`). */
export const SITE_ERROR_CODES = {
  pilotCodeInvalid: 'PILOT_CODE_INVALID',
  rateLimited: 'RATE_LIMITED',
} as const;

// ---------- Early access (PB1.6, G29, contract ask 5) ----------

export const EarlyAccessCountry = z.enum(['US', 'GB', 'PK', 'OTHER']);
export type EarlyAccessCountry = z.infer<typeof EarlyAccessCountry>;
export const EARLY_ACCESS_COUNTRY_LABELS: Record<EarlyAccessCountry, string> = {
  US: 'United States',
  GB: 'United Kingdom',
  PK: 'Pakistan',
  OTHER: 'Somewhere else',
};

export const EarlyAccessStaffCount = z.enum(['1', '2-5', '6-10', '10+']);
export type EarlyAccessStaffCount = z.infer<typeof EarlyAccessStaffCount>;
export const EARLY_ACCESS_STAFF_LABELS: Record<EarlyAccessStaffCount, string> = {
  '1': 'Just me',
  '2-5': '2–5',
  '6-10': '6–10',
  '10+': 'More than 10',
};

/**
 * POST /api/early-access · public → 204 (also when the honeypot is filled: the API drops the row) · 429 (3/IP/hour,
 * `Retry-After`) · 400 VALIDATION_FAILED.
 */
export const EarlyAccessRequestInput = z.object({
  name: z.string().trim().min(1, 'Enter your name').max(100, 'Use 100 characters or fewer'),
  shopName: z
    .string()
    .trim()
    .min(1, 'Enter your shop name')
    .max(120, 'Use 120 characters or fewer'),
  email: z
    .string()
    .trim()
    .min(1, 'Enter your email address')
    .max(254)
    .email('Enter a valid email address'),
  country: EarlyAccessCountry,
  currentTool: z.string().trim().max(120, 'Use 120 characters or fewer').optional(),
  staffCount: EarlyAccessStaffCount,
  /** Honeypot ("Leave this empty"). People never see it; bots fill it. */
  website: z.string().max(500).optional(),
});
export type EarlyAccessRequestInput = z.infer<typeof EarlyAccessRequestInput>;

// ---------- Contact support (CS1, G22, contract ask 20) ----------

export const SupportTopic = z.enum(['QUESTION', 'BROKEN', 'IMPORT_HELP', 'BILLING', 'IDEA']);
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

/**
 * Context the browser adds. Shop, role, market and billing state are added by the API from the session so they
 * can't be forged. `path` is a path only (no query string, so no tokens).
 */
export const SupportRequestContext = z.object({
  path: z
    .string()
    .max(500)
    .regex(/^\/[^?#]*$/, 'A path without a query string'),
  appVersion: z.string().max(64),
  browser: z.string().max(200),
  lastErrorRequestId: z.string().max(200).optional(),
});
export type SupportRequestContext = z.infer<typeof SupportRequestContext>;

/**
 * POST /api/support/requests · any member, allow-listed in read-only shops → 201 · 429 (5 per user per hour,
 * `Retry-After`) · 400 VALIDATION_FAILED.
 */
export const SupportRequestInput = z.object({
  topic: SupportTopic,
  message: z
    .string()
    .trim()
    .min(SUPPORT_MESSAGE_MIN, 'Write at least 10 characters.')
    .max(SUPPORT_MESSAGE_MAX, 'Keep it under 5,000 characters.'),
  context: SupportRequestContext,
});
export type SupportRequestInput = z.infer<typeof SupportRequestInput>;

export const SUPPORT_REQUESTS_PATH = '/api/support/requests';

// ---------- Help center content (HC1, VD1, G19, contract ask 18) ----------

/** Areas in the story's order (HC1.1). */
export const HelpArea = z.enum([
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
]);
export type HelpArea = z.infer<typeof HelpArea>;

export const HELP_AREAS: Record<HelpArea, { label: string; purpose: string }> = {
  'getting-started': {
    label: 'Getting started',
    purpose: 'Set up your shop and learn the basics.',
  },
  tickets: {
    label: 'Tickets',
    purpose: 'Check in devices and move repairs through your statuses.',
  },
  customers: {
    label: 'Customers',
    purpose: 'Customer records, the status page and data requests.',
  },
  notifications: {
    label: 'Notifications',
    purpose: 'Email, SMS and WhatsApp updates to customers.',
  },
  printing: {
    label: 'Printing & hardware',
    purpose: 'Receipt and label printers, barcode scanners.',
  },
  inventory: { label: 'Inventory', purpose: 'Products, stock, stock takes and purchase orders.' },
  sales: {
    label: 'Sales & register',
    purpose: 'Checkout, payments, refunds and the cash register.',
  },
  reports: { label: 'Reports', purpose: 'Sales, tax, tickets and stock reports, and CSV export.' },
  billing: { label: 'Billing', purpose: 'Your trial, subscription and read-only mode.' },
  account: { label: 'Account & security', purpose: 'Your team, roles, sign-in and security.' },
  importing: {
    label: 'Importing data',
    purpose: 'Bring customers, repairs, products and services across.',
  },
};

export const HelpMarket = z.enum(['all', 'US', 'GB', 'PK']);
export type HelpMarket = z.infer<typeof HelpMarket>;
export const HELP_MARKET_HEADINGS: Record<CountryCode, string> = {
  US: 'In the US',
  GB: 'In the UK',
  PK: 'In Pakistan',
};
export const HELP_MARKET_LABELS: Record<CountryCode, string> = {
  US: 'US',
  GB: 'UK',
  PK: 'Pakistan',
};

export const HelpVideo = z.object({
  /** U10 ruling: youtube-nocookie and Vimeo players only, loaded after a click. */
  provider: z.enum(['youtube', 'vimeo', 'none']),
  id: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional(),
  title: z.string().min(1),
  durationSec: z.number().int().positive().optional(),
  /** Self-hosted poster under /public/help/video/ (never from the video provider). */
  poster: z
    .string()
    .regex(/^\/help\/video\/[A-Za-z0-9._-]+$/)
    .optional(),
});
export type HelpVideo = z.infer<typeof HelpVideo>;

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD');

/** Frontmatter of `apps/web/content/help/<slug>.md`, validated at build. */
export const HelpArticleFrontmatter = z.object({
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(240),
  area: HelpArea,
  /** Who it's for; empty = everyone. */
  roles: z.array(Role).default([]),
  markets: z.array(HelpMarket).default(['all']),
  /** App route templates it explains (`/tickets/[id]`), for contextual help. */
  routes: z.array(z.string().regex(/^\/[A-Za-z0-9/_[\]-]*$/)).default([]),
  video: HelpVideo.optional(),
  status: z.enum(['draft', 'published']),
  updated: IsoDate,
  order: z.number().int().optional(),
  related: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
});
export type HelpArticleFrontmatter = z.infer<typeof HelpArticleFrontmatter>;

/** Frontmatter of `apps/web/content/changelog/<date>-<slug>.md` (contract ask 11). */
export const ChangelogEntryFrontmatter = z
  .object({
    date: IsoDate,
    title: z.string().min(1).max(120),
    summary: z.string().min(1).max(280),
    roles: z.array(Role).default([]),
    /** Help article slug. */
    help: z.string().optional(),
    banner: z.boolean().default(false),
    startsAt: z.string().datetime().optional(),
    endsAt: z.string().datetime().optional(),
    severity: z.enum(['info', 'warning']).default('info'),
  })
  .refine(
    (e) =>
      !e.banner || (e.startsAt !== undefined && e.endsAt !== undefined && e.startsAt < e.endsAt),
    {
      message: 'A banner needs startsAt before endsAt',
    },
  );
export type ChangelogEntryFrontmatter = z.infer<typeof ChangelogEntryFrontmatter>;

/** Frontmatter of `apps/web/content/legal/<slug>.md` (MK3, G25). */
export const LegalSlug = z.enum(['terms', 'privacy', 'dpa', 'subprocessors', 'cookies']);
export type LegalSlug = z.infer<typeof LegalSlug>;
export const LegalPageFrontmatter = z.object({
  title: z.string().min(1),
  summary: z.string().min(1),
  status: z.enum(['draft', 'published']),
  updated: IsoDate,
});
export type LegalPageFrontmatter = z.infer<typeof LegalPageFrontmatter>;

/** U16: a placeholder in a legal page. A published page must contain none (build test). */
export const LEGAL_MARKER_PATTERN = /\[LEGAL:\s*([^\]]+)\]/g;
