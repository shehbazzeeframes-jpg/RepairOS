import { z } from 'zod';
import { IsoDateTime } from './common';
import { DashboardSales } from './sales';
import { TicketCounts, TicketListItem } from './tickets';

/**
 * Dashboard (Sprint 2 story §6 DB1) and the technician queue (§5.7 TQ1).
 *
 * GET /api/dashboard · permission `tickets.view` → 200 `DashboardSummary`.
 * - `counts`: identical to GET /api/tickets/counts (same query), so tiles and list views always agree.
 *   Tiles: Open tickets = `openAndWaiting` (→ `?view=open&category=OPEN,WAITING`), Ready for pickup =
 *   `ready` (→ view `ready`), Overdue = `overdue` (→ view `overdue`), Due today = `dueToday`
 *   (→ `?view=open&category=OPEN,WAITING&dueFrom=<today>&dueTo=<today>`).
 * - `myQueue`: up to 10 tickets assigned to the caller, not closed, Urgent first then due soonest ("View all" →
 *   view `mine`); `myQueueTotal` = all such tickets.
 * - `unassigned`: when `myQueue` is empty, the top 5 of view `unassigned` (same sort) with "Take"; otherwise [].
 * Refresh on focus and every `TICKET_COUNTS_REFRESH_MS`. Users without `tickets.view` keep the Sprint 0 welcome card.
 *
 * The full technician queue is GET /api/tickets?view=mine (default sort = Urgent first, then due).
 */
export const DashboardSummary = z.object({
  counts: TicketCounts,
  myQueue: z.array(TicketListItem).max(10),
  myQueueTotal: z.number().int().min(0),
  unassigned: z.array(TicketListItem).max(5),
  /** Sprint 5 (§10.1, contract ask 14): with `pos.sell`; `salesToday` only with `reports.view`. */
  sales: DashboardSales.optional(),
  /** Sprint 6 (§P1.1, screen spec §13.1): with `reports.view` only. */
  business: z.lazy(() => DashboardBusiness).optional(),
  /** Sprint 6 (§P1.2, §13.2): with `tickets.view`. */
  waitingForPickup: z.lazy(() => WaitingForPickup).optional(),
  /** Sprint 6 (§P1.3, F36, §13.3): Owner only; absent when dismissed or all done. */
  gettingStarted: z.lazy(() => GettingStarted).optional(),
});
export type DashboardSummary = z.infer<typeof DashboardSummary>;

const Count = z.number().int().min(0);

/**
 * Sprint 6 `business` block (§P1.1, contract ask 12). Each tile links to its report with the same period and is
 * computed with the same query as that report, so tile and report always agree (test).
 */
export const DashboardBusiness = z.object({
  /** Moved from `sales.salesToday` (Sprint 5). `netMinor` = the Sales summary "Net after refunds" card (excl. tax, BUG-S6-01); `refundsMinor` = its Refunds card. */
  salesToday: z.object({ netMinor: z.number().int(), count: Count, refundsMinor: z.number().int() }),
  /** Net after refunds (excl. tax) this week so far vs the same days of last week (week start per market, F5). */
  thisWeek: z.object({
    netMinor: z.number().int(),
    lastWeekNetMinor: z.number().int(),
    /** Whole percent, null when last week was 0. */
    changePct: z.number().int().nullable(),
    /** Days compared (1 on the first day of the week). */
    daysCompared: z.number().int().min(1).max(7),
  }),
  /** Tickets first ready this week. */
  completedThisWeek: Count,
  /** Check-in → first ready, hours, last 30 days; null without completed tickets. */
  medianTurnaround30d: z.number().nullable(),
  moneyOwed: z.object({ count: Count, totalMinor: z.number().int() }),
  lowStock: Count,
  /** Net over/short of sessions closed in the last 7 days (`last_7_days`). */
  cashVariance7d: z.object({ netMinor: z.number().int(), sessions: Count, beyondThreshold: Count, thresholdMinor: z.number().int().min(0) }),
});
export type DashboardBusiness = z.infer<typeof DashboardBusiness>;

/** READY tickets first ready more than 3 days ago, oldest first (§P1.2) → `/tickets?view=ready&sort=ready_asc`. */
export const WaitingForPickupItem = z.object({
  ticketId: z.string(),
  numberLabel: z.string(),
  customerName: z.string().nullable(),
  /** "iPhone 13". */
  deviceLabel: z.string().nullable(),
  firstReadyAt: IsoDateTime,
  daysReady: Count,
  /** Sprint 5 payment state badge input. */
  paymentState: z.string().nullable(),
});
export type WaitingForPickupItem = z.infer<typeof WaitingForPickupItem>;
export const WaitingForPickup = z.object({ items: z.array(WaitingForPickupItem).max(5), total: Count });
export type WaitingForPickup = z.infer<typeof WaitingForPickup>;

/**
 * Getting started checklist (F36): every item derived from data; only the dismissal and per-item skips are stored
 * (per shop). Sprint 7 (OB1.5) order: tour, shop details, tax, price list, import customers, import open repairs
 * (flag `import.openTickets`), products, invite team, print test, open register, first check-in, 2-step verification
 * (flag `security.2faPrompt`; done when the viewing owner has 2FA on), subscribe.
 */
export const GETTING_STARTED_ITEMS = [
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
export const GettingStartedItemKey = z.enum(GETTING_STARTED_ITEMS);
export type GettingStartedItemKey = z.infer<typeof GettingStartedItemKey>;
/** Price list is done from this many active services. */
export const GETTING_STARTED_MIN_SERVICES = 5;
export const GettingStarted = z.object({
  dismissed: z.boolean(),
  items: z.array(
    z.object({
      key: GettingStartedItemKey,
      done: z.boolean(),
      /** Price list: `{ value: 2, max: 5 }`. */
      progress: z.object({ value: Count, max: Count }).optional(),
      /** Sprint 7 (OB1.2): skipped ("Not needed"); counts as done for progress. */
      skipped: z.boolean().optional(),
    }),
  ),
});
export type GettingStarted = z.infer<typeof GettingStarted>;

/** Sprint 7 (U26): every item except Shop details and Subscribe can be skipped. */
export const SKIPPABLE_ITEMS: readonly GettingStartedItemKey[] = GETTING_STARTED_ITEMS.filter((k) => k !== 'shop_details' && k !== 'subscribe');

/**
 * POST /api/onboarding/skips `{ itemKey }` · `billing.manage` (the Owner's checklist, like dismiss) → 204 (idempotent);
 * DELETE /api/onboarding/skips/:itemKey → 204. 400 ITEM_NOT_SKIPPABLE for shop_details / subscribe.
 * POST /api/onboarding/tour-opened → 204: marks `watch_tour` done for the shop.
 */
export const OnboardingSkipInput = z.object({ itemKey: GettingStartedItemKey }).strict();
export type OnboardingSkipInput = z.infer<typeof OnboardingSkipInput>;

/**
 * POST /api/dashboard/getting-started/dismiss · Owner → 204; DELETE (undo) → 204. Stored on
 * `shops.gettingStartedDismissedAt`.
 */
export const DASHBOARD_GETTING_STARTED_DISMISS_PATH = '/api/dashboard/getting-started/dismiss';

export const DASHBOARD_PATH = '/api/dashboard';
export const DASHBOARD_QUEUE_SIZE = 10;
export const DASHBOARD_UNASSIGNED_SIZE = 5;
