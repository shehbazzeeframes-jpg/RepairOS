/**
 * Sprint 6 Getting started checklist (story §P1.3, F36, screen spec §13.3). Every item is derived from data in one
 * statement; only the dismissal is stored (`shops.gettingStartedDismissedAt`). "Subscribe" comes from the billing
 * access rule (contracts `billingAccess`) the caller already computed.
 */
import { type BillingAccess, GETTING_STARTED_ITEMS, GETTING_STARTED_MIN_SERVICES, type GettingStarted, type GettingStartedItemKey } from '@repairos/contracts';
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
}

export interface GettingStartedState {
  dismissed: boolean;
  items: GettingStarted['items'];
  allDone: boolean;
}

export async function gettingStartedState(tx: ScopedTx, shopId: string, userId: string, now: Date, billing: Pick<BillingAccess, 'mode' | 'paid'>): Promise<GettingStartedState> {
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
           EXISTS (SELECT 1 FROM "tickets" t WHERE t."shopId" = s."id") AS "tickets"
      FROM "shops" s WHERE s."id" = ${shopId}`;
  const done: Record<GettingStartedItemKey, boolean> = {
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
  const items = GETTING_STARTED_ITEMS.map((key) => ({
    key,
    done: done[key],
    ...(key === 'price_list' ? { progress: { value: Math.min(r?.services ?? 0, GETTING_STARTED_MIN_SERVICES), max: GETTING_STARTED_MIN_SERVICES } } : {}),
  }));
  return { dismissed: !!r?.dismissed, items, allDone: items.every((i) => i.done) };
}
