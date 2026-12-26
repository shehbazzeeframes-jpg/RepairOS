/**
 * Sprint 6 Getting started checklist (story §P1.3, F36, screen spec §13.3). Every item is derived from data in one
 * statement; only the dismissal is stored (`shops.gettingStartedDismissedAt`). "Subscribe" comes from the billing
 * access rule (contracts `billingAccess`) the caller already computed.
 */
import { type BillingAccess, GETTING_STARTED_ITEMS, GETTING_STARTED_MIN_SERVICES, type GettingStarted, type FeatureFlags, type GettingStartedItemKey, SKIPPABLE_ITEMS } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { utcTs } from './business';

interface Row {
  dismissed: boolean;
  shopDetails: boolean;
  taxReviewed: boolean;
  services: number;
  team: boolean;
  products: boolean;
  register: boolean;
  tickets: boolean;
  tour: boolean;
  printed: boolean;
  twoFactor: boolean;
  importedCustomers: boolean;
  importedTickets: boolean;
  skips: string[] | null;
  flagOverrides: Record<string, boolean> | null;
}

export interface GettingStartedState {
  dismissed: boolean;
  items: GettingStarted['items'];
  allDone: boolean;
}

/**
 * Sprint 7 (OB1, G21): + watch_tour (tour opened), print_test (any print logged: ticket `printed` event or a sales
 * document print), two_factor (the viewing owner has 2FA on), import_customers / import_tickets (a COMPLETED or
 * COMPLETED_WITH_ERRORS import batch of that kind; an undone batch no longer counts; import_tickets is listed only with
 * the `import.openTickets` flag, two_factor only with `security.2faPrompt`). A
 * skipped item counts as done (`skipped: true`); skips are stored per shop (shop_onboarding_skips).
 */
export async function gettingStartedState(
  tx: ScopedTx,
  shopId: string,
  userId: string,
  now: Date,
  billing: Pick<BillingAccess, 'mode' | 'paid'>,
  /** Resolves the shop's flag overrides (read in this statement) with the env switches and the defaults. */
  flagsFor: (overrides: Record<string, boolean>) => Pick<FeatureFlags, 'import.openTickets' | 'security.2faPrompt'> = () => ({
    'import.openTickets': false,
    'security.2faPrompt': true,
  }),
): Promise<GettingStartedState> {
  const [r] = await tx.$queryRaw<Row[]>`
    SELECT (s."gettingStartedDismissedAt" IS NOT NULL) AS "dismissed",
           (s."addressLine1" IS NOT NULL AND btrim(s."addressLine1") <> '' AND s."phone" IS NOT NULL AND EXISTS (
              SELECT 1 FROM "shop_print_settings" ps JOIN "attachments" a ON a."shopId" = ps."shopId" AND a."id" = ps."logoAttachmentId"
               WHERE ps."shopId" = s."id" AND a."deletedAt" IS NULL)) AS "shopDetails",
           (s."taxReviewedAt" IS NOT NULL) AS "taxReviewed",
           (SELECT count(*)::int FROM (SELECT 1 FROM "services" sv WHERE sv."shopId" = s."id" AND sv."archivedAt" IS NULL LIMIT ${GETTING_STARTED_MIN_SERVICES}) x) AS "services",
           (EXISTS (SELECT 1 FROM "memberships" m WHERE m."shopId" = s."id" AND m."userId" <> ${userId} AND m."status" = 'ACTIVE')
             OR EXISTS (SELECT 1 FROM "invitations" iv WHERE iv."shopId" = s."id" AND iv."status" = 'PENDING' AND iv."expiresAt" > ${utcTs(now)})) AS "team",
           EXISTS (SELECT 1 FROM "products" p WHERE p."shopId" = s."id") AS "products",
           EXISTS (SELECT 1 FROM "register_sessions" rs WHERE rs."shopId" = s."id") AS "register",
           EXISTS (SELECT 1 FROM "tickets" t WHERE t."shopId" = s."id") AS "tickets",
           (s."tourOpenedAt" IS NOT NULL) AS "tour",
           (EXISTS (SELECT 1 FROM "ticket_events" te WHERE te."shopId" = s."id" AND te."type" = 'printed')
             OR EXISTS (SELECT 1 FROM "sales_document_prints" sp WHERE sp."shopId" = s."id")) AS "printed",
           EXISTS (SELECT 1 FROM "import_batches" ib WHERE ib."shopId" = s."id" AND ib."kind" = 'CUSTOMERS' AND ib."status" IN ('COMPLETED', 'COMPLETED_WITH_ERRORS')) AS "importedCustomers",
           EXISTS (SELECT 1 FROM "import_batches" ib WHERE ib."shopId" = s."id" AND ib."kind" = 'TICKETS' AND ib."status" IN ('COMPLETED', 'COMPLETED_WITH_ERRORS')) AS "importedTickets",
           COALESCE((SELECT u."twoFactorEnabled" FROM "users" u WHERE u."id" = ${userId}), false) AS "twoFactor",
           (SELECT array_agg(k."itemKey") FROM "shop_onboarding_skips" k WHERE k."shopId" = s."id") AS "skips",
           (SELECT json_object_agg(f."flagKey", f."enabled") FROM "shop_feature_flags" f WHERE f."shopId" = s."id") AS "flagOverrides"
      FROM "shops" s WHERE s."id" = ${shopId}`;
  const done: Record<GettingStartedItemKey, boolean> = {
    watch_tour: !!r?.tour,
    import_customers: !!r?.importedCustomers,
    import_tickets: !!r?.importedTickets,
    print_test: !!r?.printed,
    two_factor: !!r?.twoFactor,
    shop_details: !!r?.shopDetails,
    tax_rates: !!r?.taxReviewed,
    price_list: (r?.services ?? 0) >= GETTING_STARTED_MIN_SERVICES,
    invite_team: !!r?.team,
    products: !!r?.products,
    open_register: !!r?.register,
    first_ticket: !!r?.tickets,
    // Paid or complimentary with full access; a trial (even with days left) is not "subscribed".
    subscribe: billing.mode === 'FULL' && billing.paid,
  };
  const skips = new Set(r?.skips ?? []);
  const flags = flagsFor(r?.flagOverrides ?? {});
  const listed = (key: GettingStartedItemKey) =>
    (key !== 'import_tickets' || flags['import.openTickets']) && (key !== 'two_factor' || flags['security.2faPrompt']);
  const items = GETTING_STARTED_ITEMS.filter(listed).map((key) => ({
    key,
    done: done[key],
    ...(key === 'price_list' ? { progress: { value: Math.min(r?.services ?? 0, GETTING_STARTED_MIN_SERVICES), max: GETTING_STARTED_MIN_SERVICES } } : {}),
    ...(SKIPPABLE_ITEMS.includes(key) && skips.has(key) && !done[key] ? { skipped: true } : {}),
  }));
  return { dismissed: !!r?.dismissed, items, allDone: items.every((i) => i.done || i.skipped === true) };
}
