import { z } from 'zod';

/*
 * Sprint 7 onboarding, in-app help, support, What's new / announcements, feature flags and usage data (story §4, §6.2,
 * §6.3–6.5; screen spec sprint7 §5–§7, §10, §11.1, contract asks 1, 11–13, 19–20). Written by the web build ahead of
 * the accounts / beta-ops API branch. Flags, membership fields and usage data now come from beta.ts / shops.ts.
 */

const IsoDateTime = z.string().datetime({ offset: true });

// ---------- getting started (OB1, contract ask 13) ----------

/** U24 display order (the API sends GETTING_STARTED_ITEMS order; kept for sorting older responses). */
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

export const ONBOARDING_PATHS = {
  /** POST `{ itemKey }` → 204; DELETE → 204 (undo). Owner, shop write (read-only → 402). */
  skips: '/api/onboarding/skips',
  skip: '/api/onboarding/skips/:itemKey',
  /** POST → 204: "Watch the 3-minute tour" done. */
  tourOpened: '/api/onboarding/tour-opened',
  /** POST → 204, membership-scoped, idempotent. */
  welcomeSeen: '/api/me/welcome-seen',
} as const;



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
