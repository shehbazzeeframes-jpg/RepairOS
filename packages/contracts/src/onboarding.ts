import { z } from 'zod';

/*
 * Sprint 7 onboarding, in-app help, support, What's new / announcements, feature flags and usage data (story §4, §6.2,
 * §6.3–6.5; screen spec sprint7 §5–§7, §10, §11.1, contract asks 1, 11–13, 19–20). Written by the web build ahead of
 * the accounts / beta-ops API branch; the API's names win at merge.
 */

const IsoDateTime = z.string().datetime({ offset: true });

// ---------- feature flags (PB6) ----------

export const FEATURE_FLAG_KEYS = ['import.openTickets', 'help.videos', 'security.2faPrompt', 'site.earlyAccess'] as const;
export type FeatureFlagKey = (typeof FEATURE_FLAG_KEYS)[number];
/** `me.flags`: resolved on the server. A missing key reads as off. */
export const MeFlags = z.record(z.string(), z.boolean());
export type MeFlags = z.infer<typeof MeFlags>;

// ---------- me additions ----------

/** `me.membership`: the active shop's membership (contract asks 1, 12). Ownership never comes from the role name. */
export const MeActiveMembership = z.object({ isOwner: z.boolean(), welcomeSeenAt: IsoDateTime.nullable() });
export type MeActiveMembership = z.infer<typeof MeActiveMembership>;

// ---------- getting started (OB1, contract ask 13) ----------

/** Keys the Sprint 7 checklist adds to `GETTING_STARTED_ITEMS`. */
export const GETTING_STARTED_ITEMS_S7 = ['watch_tour', 'import_customers', 'import_tickets', 'print_test', 'two_factor'] as const;
/** U24 display order (the API may send items in any order). */
export const GETTING_STARTED_ORDER = [
  'watch_tour',
  'shop_details',
  'tax_rates',
  'price_list',
  'import_customers',
  'import_tickets',
  'products',
  'invite_team',
  'print_test',
  'open_register',
  'first_ticket',
  'two_factor',
  'subscribe',
] as const;
/** U26: Subscribe and Shop details can't be skipped. */
export const SKIPPABLE_ITEMS: readonly string[] = GETTING_STARTED_ORDER.filter((k) => k !== 'subscribe' && k !== 'shop_details');

export const ONBOARDING_PATHS = {
  /** POST `{ itemKey }` → 204; DELETE → 204 (undo). Owner, shop write (read-only → 402). */
  skips: '/api/onboarding/skips',
  skip: '/api/onboarding/skips/:itemKey',
  /** POST → 204: "Watch the 3-minute tour" done. */
  tourOpened: '/api/onboarding/tour-opened',
  /** POST → 204, membership-scoped, idempotent. */
  welcomeSeen: '/api/me/welcome-seen',
} as const;

export const OnboardingSkipInput = z.object({ itemKey: z.string().min(1) });
export type OnboardingSkipInput = z.infer<typeof OnboardingSkipInput>;


// ---------- changelog and announcements (PB2, contract ask 11) ----------

export const ChangelogEntry = z.object({
  /** File name without `.md`. */
  id: z.string(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  title: z.string().min(1),
  summary: z.string().min(1),
  /** Absent = everyone. */
  roles: z.array(z.string()).optional(),
  /** Help article slug. */
  help: z.string().optional(),
  banner: z.boolean().optional(),
  startsAt: IsoDateTime.optional(),
  endsAt: IsoDateTime.optional(),
  severity: z.enum(['info', 'warning']).optional(),
  body: z.string(),
});
export type ChangelogEntry = z.infer<typeof ChangelogEntry>;
export const ChangelogFile = z.object({ entries: z.array(ChangelogEntry) });
export type ChangelogFile = z.infer<typeof ChangelogFile>;

export const ANNOUNCEMENT_PATHS = {
  /** POST → 204 (sets `lastSeenChangelogAt = now`). */
  changelogSeen: '/api/me/changelog-seen',
  /** POST → 204. */
  dismiss: '/api/me/announcements/:id/dismiss',
} as const;

// ---------- shop settings (PB4.4, contract ask 19) ----------

/** Added to the General settings profile and its PATCH input. Default on during the pilot (P8). */
export const ShopUsageAnalyticsShape = { usageAnalytics: z.boolean().optional() } as const;
