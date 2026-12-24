-- =====================================================================================================================
-- Sprint 6 foundation: billing tables, report columns and indexes (docs/stories/sprint6-reports-billing-polish.md
-- §3 F13, §8.2, B11 "Data (billing)", F18–F35; packages/db/README.md lock order levels 1a and 7).
-- 1. Prisma-generated DDL (tables, columns, plain indexes, FKs).
-- 2. CHECK constraints, partial indexes, RLS and grants.
-- 3. Functions: trial end (SQL mirror of contracts trialEndsAtFor), billing defaults, first-ready trigger + backfill,
--    SECURITY DEFINER lookups for the Stripe webhook and the daily job.
-- 4. Backfill: a billing row per existing shop (TRIALING 14 days from now; seed demo shops COMPLIMENTARY, F19/R5),
--    shop_sms_credits at 0, tickets.firstReadyAt from status history.
-- =====================================================================================================================

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "creditCharged" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "shops" ADD COLUMN     "gettingStartedDismissedAt" TIMESTAMP(3),
ADD COLUMN     "taxReviewedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "sms_usage_months" ADD COLUMN     "creditSegments" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "tickets" ADD COLUMN     "firstReadyAssigneeUserId" TEXT,
ADD COLUMN     "firstReadyAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "shop_billing" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "plan" TEXT NOT NULL DEFAULT 'STANDARD',
    "status" TEXT NOT NULL DEFAULT 'TRIALING',
    "trialEndsAt" TIMESTAMP(3) NOT NULL,
    "trialReminderSentAt" TIMESTAMP(3),
    "trialEndedEmailSentAt" TIMESTAMP(3),
    "priceRegion" TEXT,
    "interval" TEXT,
    "stripeCustomerId" TEXT,
    "stripeSubscriptionId" TEXT,
    "stripeStatus" TEXT,
    "hasPaymentMethod" BOOLEAN NOT NULL DEFAULT false,
    "currentPeriodEnd" TIMESTAMP(3),
    "cancelAtPeriodEnd" BOOLEAN NOT NULL DEFAULT false,
    "pastDueSince" TIMESTAMP(3),
    "extraSeats" INTEGER NOT NULL DEFAULT 0,
    "pendingCheckoutSessionId" TEXT,
    "pendingCheckoutCreatedAt" TIMESTAMP(3),
    "complimentaryUntil" TIMESTAMP(3),
    "complimentaryNote" TEXT,
    "stripeSyncedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_billing_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "billing_webhook_events" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "shopId" TEXT,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "billing_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sms_credit_grants" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "segments" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "stripeCheckoutSessionId" TEXT,
    "amountMinor" INTEGER,
    "currency" TEXT,
    "note" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sms_credit_grants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shop_sms_credits" (
    "shopId" TEXT NOT NULL,
    "balance" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_sms_credits_pkey" PRIMARY KEY ("shopId")
);

-- CreateIndex
CREATE UNIQUE INDEX "shop_billing_shopId_key" ON "shop_billing"("shopId");

-- CreateIndex
CREATE UNIQUE INDEX "shop_billing_stripeCustomerId_key" ON "shop_billing"("stripeCustomerId");

-- CreateIndex
CREATE UNIQUE INDEX "shop_billing_stripeSubscriptionId_key" ON "shop_billing"("stripeSubscriptionId");

-- CreateIndex
CREATE INDEX "shop_billing_status_trialEndsAt_idx" ON "shop_billing"("status", "trialEndsAt");

-- CreateIndex
CREATE UNIQUE INDEX "shop_billing_shopId_id_key" ON "shop_billing"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_webhook_events_eventId_key" ON "billing_webhook_events"("eventId");

-- CreateIndex
CREATE INDEX "billing_webhook_events_receivedAt_idx" ON "billing_webhook_events"("receivedAt");

-- CreateIndex
CREATE UNIQUE INDEX "sms_credit_grants_stripeCheckoutSessionId_key" ON "sms_credit_grants"("stripeCheckoutSessionId");

-- CreateIndex
CREATE INDEX "sms_credit_grants_shopId_createdAt_idx" ON "sms_credit_grants"("shopId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "invoices_staff_date_idx" ON "invoices"("shopId", "createdByUserId", "businessDate");

-- CreateIndex
CREATE INDEX "refunds_business_date_idx" ON "refunds"("shopId", "businessDate");

-- CreateIndex
CREATE INDEX "tickets_first_ready_idx" ON "tickets"("shopId", "firstReadyAt");

-- CreateIndex
CREATE INDEX "tickets_first_ready_assignee_idx" ON "tickets"("shopId", "firstReadyAssigneeUserId", "firstReadyAt");

-- AddForeignKey
ALTER TABLE "shop_billing" ADD CONSTRAINT "shop_billing_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sms_credit_grants" ADD CONSTRAINT "sms_credit_grants_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shop_sms_credits" ADD CONSTRAINT "shop_sms_credits_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- =====================================================================================================================
-- 2. Constraints, partial indexes, RLS, grants
-- =====================================================================================================================

-- ---------- CHECK constraints (values = contracts enums) ----------
ALTER TABLE "shop_billing"
  ADD CONSTRAINT "shop_billing_plan_chk" CHECK ("plan" IN ('STANDARD')),
  ADD CONSTRAINT "shop_billing_status_chk" CHECK ("status" IN ('TRIALING', 'ACTIVE', 'PAST_DUE', 'UNPAID', 'CANCELED', 'COMPLIMENTARY')),
  ADD CONSTRAINT "shop_billing_price_region_chk" CHECK ("priceRegion" IS NULL OR "priceRegion" IN ('US', 'GB', 'PK')),
  ADD CONSTRAINT "shop_billing_interval_chk" CHECK ("interval" IS NULL OR "interval" IN ('month', 'year')),
  ADD CONSTRAINT "shop_billing_stripe_status_chk" CHECK ("stripeStatus" IS NULL OR "stripeStatus" IN
    ('trialing', 'active', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete', 'incomplete_expired')),
  ADD CONSTRAINT "shop_billing_extra_seats_chk" CHECK ("extraSeats" BETWEEN 0 AND 20),
  ADD CONSTRAINT "shop_billing_version_chk" CHECK ("version" >= 1),
  -- PAST_DUE always knows since when (the 14-day grace, B6).
  ADD CONSTRAINT "shop_billing_past_due_chk" CHECK ("status" <> 'PAST_DUE' OR "pastDueSince" IS NOT NULL);

ALTER TABLE "sms_credit_grants"
  ADD CONSTRAINT "sms_credit_grants_source_chk" CHECK ("source" IN ('BUNDLE', 'SUPPORT')),
  ADD CONSTRAINT "sms_credit_grants_segments_chk" CHECK ("segments" <> 0),
  -- A bundle is a positive grant tied to its Checkout Session (one grant per session).
  ADD CONSTRAINT "sms_credit_grants_bundle_chk" CHECK ("source" <> 'BUNDLE' OR ("segments" > 0 AND "stripeCheckoutSessionId" IS NOT NULL)),
  ADD CONSTRAINT "sms_credit_grants_amount_chk" CHECK (("amountMinor" IS NULL) = ("currency" IS NULL) AND ("amountMinor" IS NULL OR "amountMinor" >= 0)),
  ADD CONSTRAINT "sms_credit_grants_currency_chk" CHECK ("currency" IS NULL OR "currency" IN ('USD', 'GBP', 'PKR'));

ALTER TABLE "shop_sms_credits"
  ADD CONSTRAINT "shop_sms_credits_balance_chk" CHECK ("balance" >= 0);

ALTER TABLE "sms_usage_months"
  ADD CONSTRAINT "sms_usage_months_credit_chk" CHECK ("creditSegments" >= 0);
ALTER TABLE "messages"
  ADD CONSTRAINT "messages_credit_charged_chk" CHECK ("creditCharged" >= 0);

-- Set together (F13): who was assigned is only meaningful with the time.
ALTER TABLE "tickets"
  ADD CONSTRAINT "tickets_first_ready_chk" CHECK ("firstReadyAssigneeUserId" IS NULL OR "firstReadyAt" IS NOT NULL);

-- ---------- Partial indexes (§8.2.4) ----------
-- Technician performance, repair revenue per technician:
--   WHERE "shopId" = $1 AND "technicianUserId" IS NOT NULL (joined to invoices in the period) GROUP BY "technicianUserId"
CREATE INDEX "invoice_lines_technician_idx" ON "invoice_lines" ("shopId", "technicianUserId") WHERE "technicianUserId" IS NOT NULL;
-- Register sessions and variance, dashboard cash variance (closed in the period, newest first):
--   WHERE "shopId" = $1 AND "status" = 'CLOSED' AND "closedAt" >= $2 AND "closedAt" < $3 ORDER BY "closedAt" DESC
CREATE INDEX "register_sessions_closed_idx" ON "register_sessions" ("shopId", "closedAt" DESC) WHERE "status" = 'CLOSED';

-- ---------- Row-Level Security ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shop_billing', 'sms_credit_grants', 'shop_sms_credits'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id())', t || '_tenant', t);
  END LOOP;
END $$;

-- Platform table (like provider_webhook_events): an event is recorded before its shop is known, so the app role
-- writes it only through the SECURITY DEFINER functions below. The policy lets a shop-scoped transaction read its own
-- shop's events (support lookups); rows with a null shopId are invisible to the app role.
ALTER TABLE "billing_webhook_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY billing_webhook_events_tenant ON "billing_webhook_events"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

-- ---------- Grants (the default privileges grant everything; narrow them) ----------
REVOKE ALL ON "shop_billing", "sms_credit_grants", "shop_sms_credits", "billing_webhook_events" FROM repairos_app;
-- The billing row is created with the shop and never deleted by the app (cascades with the shop).
GRANT SELECT, INSERT, UPDATE ON "shop_billing" TO repairos_app;
-- Ledger: append-only (B7).
GRANT SELECT, INSERT ON "sms_credit_grants" TO repairos_app;
-- Cached balance: only the balance moves.
GRANT SELECT, INSERT ON "shop_sms_credits" TO repairos_app;
GRANT UPDATE ("balance", "updatedAt") ON "shop_sms_credits" TO repairos_app;
GRANT SELECT ON "billing_webhook_events" TO repairos_app;

-- =====================================================================================================================
-- 3. Functions
-- =====================================================================================================================

-- F18 trial end: the last millisecond of the shop-local day `p_days` after the local date of `p_start`, as a UTC
-- timestamp (the column type). Mirror of contracts `trialEndsAtFor`, kept equal by a test (packages/db).
CREATE OR REPLACE FUNCTION app_trial_ends_at(p_start timestamptz, p_tz text, p_days integer DEFAULT 14)
  RETURNS timestamp
  LANGUAGE sql IMMUTABLE
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT ((((p_start AT TIME ZONE p_tz)::date + p_days + 1)::timestamp AT TIME ZONE p_tz) - interval '1 millisecond') AT TIME ZONE 'UTC'
$$;
GRANT EXECUTE ON FUNCTION app_trial_ends_at(timestamptz, text, integer) TO repairos_app;

-- Billing defaults of one shop (shop creation, the migration backfill, seeds): a TRIALING row ending 14 shop-local
-- days from now, and the SMS credit balance at 0. Idempotent. SECURITY INVOKER: the API calls it inside the new
-- shop's scoped transaction, so RLS applies.
CREATE OR REPLACE FUNCTION app_ensure_billing_defaults(p_shop_id text) RETURNS void
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_tz text;
BEGIN
  SELECT s."timezone" INTO v_tz FROM public.shops s WHERE s."id" = p_shop_id;
  IF v_tz IS NULL THEN RETURN; END IF;
  INSERT INTO public.shop_billing ("id", "shopId", "status", "trialEndsAt", "updatedAt")
  VALUES (gen_random_uuid()::text, p_shop_id, 'TRIALING', app_trial_ends_at(now(), v_tz, 14), now() AT TIME ZONE 'UTC')
  ON CONFLICT ("shopId") DO NOTHING;
  INSERT INTO public.shop_sms_credits ("shopId", "balance", "updatedAt")
  VALUES (p_shop_id, 0, now() AT TIME ZONE 'UTC')
  ON CONFLICT ("shopId") DO NOTHING;
END $$;
REVOKE ALL ON FUNCTION app_ensure_billing_defaults(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_ensure_billing_defaults(text) TO repairos_app;

-- ---------- First ready (F13) ----------
-- Set once, in the transaction that moves the ticket into a READY-category status (every status-change path:
-- ticket status change, quote auto-transition, check-in into a READY status, reopen into READY), so no code path can
-- forget it. Time = the ticket's new statusChangedAt when the update sets it, else the transaction time. Once set,
-- neither column changes again (reopen and later READY moves keep the first). A status re-categorised to READY later
-- (ON UPDATE CASCADE of statusCategory, statusId unchanged) does not count as a move.
-- The backfill may set the columns explicitly on rows where they are still null.
CREATE OR REPLACE FUNCTION app_tickets_first_ready() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD."firstReadyAt" IS NOT NULL THEN
    NEW."firstReadyAt" := OLD."firstReadyAt";
    NEW."firstReadyAssigneeUserId" := OLD."firstReadyAssigneeUserId";
    RETURN NEW;
  END IF;
  IF NEW."firstReadyAt" IS NULL AND NEW."statusCategory" = 'READY'
     AND (TG_OP = 'INSERT' OR NEW."statusId" IS DISTINCT FROM OLD."statusId") THEN
    NEW."firstReadyAt" := CASE
      WHEN TG_OP = 'INSERT' OR NEW."statusChangedAt" IS DISTINCT FROM OLD."statusChangedAt" THEN NEW."statusChangedAt"
      ELSE now() AT TIME ZONE 'UTC' END;
    NEW."firstReadyAssigneeUserId" := NEW."assigneeUserId";
  END IF;
  IF NEW."firstReadyAt" IS NULL THEN NEW."firstReadyAssigneeUserId" := NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tickets_first_ready BEFORE INSERT OR UPDATE ON "tickets"
  FOR EACH ROW EXECUTE FUNCTION app_tickets_first_ready();

-- Backfill from status history (migration and seeds): the earliest event that moved the ticket into a status whose
-- CURRENT category is READY (created into it, status_changed/reopened to it); the assignee at that moment is the
-- last `assigned` event at or before it, else the "from" of the first later `assigned` event, else the current
-- assignee. Only rows still null. p_shop_id null = every shop. Returns the rows set.
CREATE OR REPLACE FUNCTION app_backfill_first_ready(p_shop_id text) RETURNS integer
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  WITH ready AS (
    SELECT DISTINCT ON (e."ticketId") e."shopId", e."ticketId", e."createdAt" AS at
    FROM public.ticket_events e
    JOIN public.ticket_statuses s
      ON s."shopId" = e."shopId"
     AND s."id" = COALESCE(e."data"->>'toStatusId', CASE WHEN e."type" = 'created' THEN e."data"->>'statusId' END)
    WHERE (p_shop_id IS NULL OR e."shopId" = p_shop_id)
      AND e."type" IN ('created', 'status_changed', 'reopened')
      AND s."category" = 'READY'
    ORDER BY e."ticketId", e."createdAt", e."id"
  )
  UPDATE public.tickets t
  SET "firstReadyAt" = r.at,
      "firstReadyAssigneeUserId" = COALESCE(
        (SELECT a."data"->>'toUserId' FROM public.ticket_events a
          WHERE a."shopId" = t."shopId" AND a."ticketId" = t."id" AND a."type" = 'assigned' AND a."createdAt" <= r.at
          ORDER BY a."createdAt" DESC, a."id" DESC LIMIT 1),
        (SELECT a."data"->>'fromUserId' FROM public.ticket_events a
          WHERE a."shopId" = t."shopId" AND a."ticketId" = t."id" AND a."type" = 'assigned' AND a."createdAt" > r.at
          ORDER BY a."createdAt", a."id" LIMIT 1),
        CASE WHEN NOT EXISTS (SELECT 1 FROM public.ticket_events a
                               WHERE a."shopId" = t."shopId" AND a."ticketId" = t."id" AND a."type" = 'assigned')
             THEN t."assigneeUserId" END)
  FROM ready r
  WHERE t."shopId" = r."shopId" AND t."id" = r."ticketId" AND t."firstReadyAt" IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION app_backfill_first_ready(text) FROM PUBLIC;

-- ---------- SECURITY DEFINER: Stripe webhook and daily job (no shop session) ----------
-- Each returns ids/booleans only; the caller then works through the scoped client of that shop.

-- B5.3 idempotency: records the event; false when it was already recorded (duplicate → 200, do nothing). Call it
-- inside the processing transaction: if processing fails the transaction rolls back, the row disappears and Stripe
-- retries.
CREATE OR REPLACE FUNCTION app_record_billing_webhook_event(p_event_id text, p_type text, p_shop_id text)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.billing_webhook_events ("id", "eventId", "type", "shopId", "receivedAt")
  VALUES (gen_random_uuid()::text, p_event_id, p_type, p_shop_id, now() AT TIME ZONE 'UTC')
  ON CONFLICT ("eventId") DO NOTHING;
  RETURN FOUND;
END $$;
REVOKE ALL ON FUNCTION app_record_billing_webhook_event(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_record_billing_webhook_event(text, text, text) TO repairos_app;

CREATE OR REPLACE FUNCTION app_mark_billing_webhook_event_processed(p_event_id text, p_shop_id text)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.billing_webhook_events
  SET "processedAt" = now() AT TIME ZONE 'UTC', "shopId" = COALESCE(p_shop_id, "shopId")
  WHERE "eventId" = p_event_id
$$;
REVOKE ALL ON FUNCTION app_mark_billing_webhook_event_processed(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_mark_billing_webhook_event_processed(text, text) TO repairos_app;

-- Daily job: events older than the retention (30 days) are deleted. Returns the rows deleted.
CREATE OR REPLACE FUNCTION app_purge_billing_webhook_events(p_before timestamp)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_count integer;
BEGIN
  DELETE FROM public.billing_webhook_events WHERE "receivedAt" < p_before;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;
REVOKE ALL ON FUNCTION app_purge_billing_webhook_events(timestamp) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_purge_billing_webhook_events(timestamp) TO repairos_app;

-- Webhook: the shop behind a Stripe customer or subscription id (B5.5 cross-checks metadata.shopId with it).
CREATE OR REPLACE FUNCTION app_billing_shop_by_stripe_ids(p_customer_id text, p_subscription_id text)
  RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT b."shopId" FROM public.shop_billing b
  WHERE (p_customer_id IS NOT NULL AND b."stripeCustomerId" = p_customer_id)
     OR (p_subscription_id IS NOT NULL AND b."stripeSubscriptionId" = p_subscription_id)
  ORDER BY (b."stripeSubscriptionId" = p_subscription_id) DESC NULLS LAST
  LIMIT 1
$$;
REVOKE ALL ON FUNCTION app_billing_shop_by_stripe_ids(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing_shop_by_stripe_ids(text, text) TO repairos_app;

-- Daily job: shops with billing work due (B1 reminders 3 days before the end, the trial-ended email, a subscription
-- not synced from the provider for 24 hours). The job then works per shop through the scoped client.
CREATE OR REPLACE FUNCTION app_billing_due_shops(p_now timestamp)
  RETURNS TABLE ("shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT b."shopId" FROM public.shop_billing b
  WHERE (b."status" = 'TRIALING' AND b."stripeSubscriptionId" IS NULL
         AND ((b."trialReminderSentAt" IS NULL AND b."trialEndsAt" < p_now + interval '4 days')
              OR (b."trialEndedEmailSentAt" IS NULL AND b."trialEndsAt" < p_now)))
     OR (b."stripeSubscriptionId" IS NOT NULL AND (b."stripeSyncedAt" IS NULL OR b."stripeSyncedAt" < p_now - interval '24 hours'))
  ORDER BY b."shopId"
$$;
REVOKE ALL ON FUNCTION app_billing_due_shops(timestamp) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing_due_shops(timestamp) TO repairos_app;

-- =====================================================================================================================
-- 4. Backfill
-- =====================================================================================================================

-- F19: every existing shop gets a 14-day trial from now (shop-local end of day)...
SELECT app_ensure_billing_defaults(s."id") FROM "shops" s;
-- ...except the demo seed shops, which are complimentary with no end (R5: staging demo data keeps working).
UPDATE "shop_billing" SET "status" = 'COMPLIMENTARY', "complimentaryNote" = 'Demo seed shop'
WHERE "shopId" LIKE 'seed\_shop\_%';

-- F13: first ready from status history (rows that the trigger could not see).
SELECT app_backfill_first_ready(NULL);
