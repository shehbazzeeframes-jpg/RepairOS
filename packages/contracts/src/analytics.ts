import { z } from 'zod';
import { BillingInterval } from './billing';
import { StatusCategory } from './ticket-statuses';

/**
 * Sprint 7 PB4.3 (G32): the only product-analytics events the web app may send to PostHog, with their only
 * properties. No names, emails, phones, ticket text, ids of customers/tickets or amounts of individual sales.
 * The distinct id is the user id and the group is the shop id (set by the client, never as event properties).
 * Anything not listed here is dropped by `track()` (apps/web/src/lib/analytics.ts); a unit test checks every call site.
 */
const rowBucket = z.enum(['1-100', '101-1000', '1001-5000', '5001-20000', '20000+']);

export const ANALYTICS_EVENTS = {
  ticket_created: z.object({ durationMs: z.number().int().min(0).max(86_400_000), path: z.enum(['returning', 'new']) }).strict(),
  ticket_status_changed: z.object({ category: StatusCategory }).strict(),
  checkout_completed: z.object({ tenderCount: z.number().int().min(0).max(20) }).strict(),
  register_closed: z.object({}).strict(),
  report_viewed: z.object({ key: z.string().regex(/^[a-z0-9-]{1,40}$/) }).strict(),
  report_exported: z.object({ key: z.string().regex(/^[a-z0-9-]{1,40}$/) }).strict(),
  import_completed: z.object({ kind: z.enum(['customers', 'tickets', 'products', 'services']), rows: rowBucket }).strict(),
  invite_sent: z.object({}).strict(),
  subscription_started: z.object({ interval: BillingInterval }).strict(),
  help_article_viewed: z.object({ slug: z.string().regex(/^[a-z0-9-]{1,80}$/) }).strict(),
  help_article_helpful: z.object({ slug: z.string().regex(/^[a-z0-9-]{1,80}$/), helpful: z.enum(['yes', 'no']) }).strict(),
  support_request_sent: z.object({ topic: z.string().regex(/^[a-z0-9_-]{1,40}$/) }).strict(),
  onboarding_item_done: z.object({ key: z.string().regex(/^[a-zA-Z0-9_.-]{1,40}$/) }).strict(),
} as const;

export type AnalyticsEvent = keyof typeof ANALYTICS_EVENTS;
export type AnalyticsProps<E extends AnalyticsEvent> = z.infer<(typeof ANALYTICS_EVENTS)[E]>;
export const ANALYTICS_EVENT_NAMES = Object.keys(ANALYTICS_EVENTS) as AnalyticsEvent[];

/** Import sizes are sent as a bucket, never the exact count. */
export function rowCountBucket(n: number): z.infer<typeof rowBucket> {
  if (n <= 100) return '1-100';
  if (n <= 1000) return '101-1000';
  if (n <= 5000) return '1001-5000';
  if (n <= 20000) return '5001-20000';
  return '20000+';
}

/** Page views are sent with a path template (`/tickets/[id]`), never real ids, tokens or query strings. */
export function analyticsPathTemplate(pathname: string): string {
  const path = pathname.split(/[?#]/)[0] ?? '/';
  return (
    path
      .split('/')
      .map((seg, i) => {
        if (i === 0 || seg === '') return seg;
        // ids (cuid/uuid/numbers/tokens): anything with a digit and 8+ characters, or purely numeric
        if (/^\d+$/.test(seg) || (seg.length >= 8 && /\d/.test(seg)) || seg.length > 32) return '[id]';
        return seg;
      })
      .join('/') || '/'
  );
}
