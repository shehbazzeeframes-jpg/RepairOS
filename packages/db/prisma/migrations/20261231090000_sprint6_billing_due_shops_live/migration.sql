-- Sprint 6 review fix 2: the daily billing job re-syncs only subscriptions that can still change (live, or a first
-- payment still pending). A canceled / incomplete_expired subscription is final: re-syncing it used to apply the old
-- canceled state over a support COMPLIMENTARY period. Everything else is as in 20261230090000.
CREATE OR REPLACE FUNCTION app_billing_due_shops(p_now timestamp)
  RETURNS TABLE ("shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT b."shopId" FROM public.shop_billing b
  WHERE (b."status" = 'TRIALING' AND b."stripeSubscriptionId" IS NULL
         AND ((b."trialReminderSentAt" IS NULL AND b."trialEndsAt" < p_now + interval '4 days')
              OR (b."trialEndedEmailSentAt" IS NULL AND b."trialEndsAt" < p_now)))
     OR (b."stripeSubscriptionId" IS NOT NULL
         AND coalesce(b."stripeStatus", '') NOT IN ('canceled', 'incomplete_expired')
         AND (b."stripeSyncedAt" IS NULL OR b."stripeSyncedAt" < p_now - interval '24 hours'))
     OR (b."status" = 'PAST_DUE' AND b."pastDueSince" < p_now - interval '14 days' AND b."pastDueSince" > p_now - interval '22 days')
     OR (b."status" = 'COMPLIMENTARY' AND b."complimentaryUntil" < p_now AND b."complimentaryUntil" > p_now - interval '7 days')
  ORDER BY b."shopId"
$$;
REVOKE ALL ON FUNCTION app_billing_due_shops(timestamp) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing_due_shops(timestamp) TO repairos_app;

-- Review fix 12: `pnpm billing:clear-fake` (staging switched from BILLING_PROVIDER=fake to stripe) lists the shops that
-- still hold fake provider ids (`fcus_…` / `fsub_…`), then clears them per shop through RLS.
CREATE OR REPLACE FUNCTION app_billing_fake_shops()
  RETURNS TABLE ("shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT b."shopId" FROM public.shop_billing b
  WHERE b."stripeCustomerId" LIKE 'fcus\_%' OR b."stripeSubscriptionId" LIKE 'fsub\_%'
  ORDER BY b."shopId"
$$;
REVOKE ALL ON FUNCTION app_billing_fake_shops() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing_fake_shops() TO repairos_app;

-- Review fix 11: GET /api/me ("Create a new shop" state, F28) reads the billing snapshot of every shop the CURRENT
-- user (app.user_id, set by userTx) owns in ONE query instead of one tenant transaction per shop. Same columns as
-- loadBillingSnapshot (packages/db/src/billing.ts) plus the shop name, oldest membership first.
CREATE OR REPLACE FUNCTION app_owned_shops_billing()
  RETURNS TABLE ("shopId" text, "shopName" text, "exists" boolean, "status" text, "trialEndsAt" timestamp,
                 "hasSubscription" boolean, "hasPaymentMethod" boolean, "cancelAtPeriodEnd" boolean,
                 "currentPeriodEnd" timestamp, "pastDueSince" timestamp, "complimentaryUntil" timestamp,
                 "extraSeats" integer, "timezone" text, "country" text, "stripeCustomerId" text, "stripeStatus" text,
                 "interval" text, "priceRegion" text, "version" integer)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s."id", s."name", (b."id" IS NOT NULL), COALESCE(b."status", 'TRIALING'),
         COALESCE(b."trialEndsAt", public.app_trial_ends_at(s."createdAt" AT TIME ZONE 'UTC', s."timezone", 14)),
         (b."stripeSubscriptionId" IS NOT NULL), COALESCE(b."hasPaymentMethod", false), COALESCE(b."cancelAtPeriodEnd", false),
         b."currentPeriodEnd", b."pastDueSince", b."complimentaryUntil", COALESCE(b."extraSeats", 0)::int, s."timezone",
         s."country"::text, b."stripeCustomerId", b."stripeStatus", b."interval", b."priceRegion", COALESCE(b."version", 0)::int
  FROM public.memberships m
  JOIN public.shops s ON s."id" = m."shopId"
  LEFT JOIN public.shop_billing b ON b."shopId" = s."id"
  WHERE m."userId" = public.app_current_user_id() AND m."status" = 'ACTIVE' AND m."role" = 'OWNER'
  ORDER BY m."createdAt", m."id"
$$;
REVOKE ALL ON FUNCTION app_owned_shops_billing() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_owned_shops_billing() TO repairos_app;
