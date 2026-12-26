-- =====================================================================================================================
-- Sprint 7: account security and beta operations (docs/stories/sprint7-beta-and-launch.md §1.5, §4.5, §6; security
-- review SEC-11, SEC-12, SEC-17).
-- 1. Prisma-generated DDL: Better Auth twoFactor table + user columns, platform tables (platform audit, pilot codes,
--    early access, announcement dismissals), tenant tables (feature flags, support requests, onboarding skips).
-- 2. RLS + grants for the new tenant tables; append-only platform audit.
-- 3. SEC-11: FORCE ROW LEVEL SECURITY on every tenant table (when the migrating role bypasses RLS itself, see below).
-- 4. SEC-12: app_stock_integrity_check needs a shop; the all-shops scan is a separate function.
-- 5. AS4.3: existing accounts are treated as verified (no lock-out).
-- =====================================================================================================================

-- AlterTable
ALTER TABLE "memberships" ADD COLUMN     "welcomeSeenAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "shops" ADD COLUMN     "pilotCodeId" TEXT,
ADD COLUMN     "tourOpenedAt" TIMESTAMP(3),
ADD COLUMN     "usageAnalytics" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "lastSeenChangelogAt" TIMESTAMP(3),
ADD COLUMN     "pendingPilotCodeId" TEXT,
ADD COLUMN     "twoFactorEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "twoFactorPromptDismissedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "two_factors" (
    "id" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "backupCodes" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "verified" BOOLEAN NOT NULL DEFAULT true,
    "failedVerificationCount" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),

    CONSTRAINT "two_factors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_audit_logs" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "userId" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pilot_codes" (
    "id" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "hint" TEXT NOT NULL,
    "market" "CountryCode",
    "complimentaryDays" INTEGER,
    "maxUses" INTEGER NOT NULL DEFAULT 1,
    "usedCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pilot_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "early_access_requests" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "shopName" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "currentTool" TEXT,
    "staffCount" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "emailedAt" TIMESTAMP(3),

    CONSTRAINT "early_access_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_announcement_dismissals" (
    "userId" TEXT NOT NULL,
    "announcementId" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "user_announcement_dismissals_pkey" PRIMARY KEY ("userId","announcementId")
);

-- CreateTable
CREATE TABLE "shop_feature_flags" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "flagKey" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_feature_flags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "support_requests" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "context" JSONB NOT NULL,
    "emailedAt" TIMESTAMP(3),
    "emailAttempts" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shop_onboarding_skips" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "skippedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shop_onboarding_skips_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "two_factors_userId_idx" ON "two_factors"("userId");

-- CreateIndex
CREATE INDEX "two_factors_secret_idx" ON "two_factors"("secret");

-- CreateIndex
CREATE INDEX "platform_audit_logs_userId_createdAt_idx" ON "platform_audit_logs"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "platform_audit_logs_action_createdAt_idx" ON "platform_audit_logs"("action", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "pilot_codes_codeHash_key" ON "pilot_codes"("codeHash");

-- CreateIndex
CREATE INDEX "early_access_requests_createdAt_idx" ON "early_access_requests"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "shop_feature_flags_shopId_flagKey_key" ON "shop_feature_flags"("shopId", "flagKey");

-- CreateIndex
CREATE INDEX "support_requests_shopId_createdAt_idx" ON "support_requests"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX "support_requests_userId_createdAt_idx" ON "support_requests"("userId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "shop_onboarding_skips_shopId_itemKey_key" ON "shop_onboarding_skips"("shopId", "itemKey");

-- CreateIndex
CREATE INDEX "shops_pilotCodeId_idx" ON "shops"("pilotCodeId");

-- AddForeignKey
ALTER TABLE "two_factors" ADD CONSTRAINT "two_factors_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_announcement_dismissals" ADD CONSTRAINT "user_announcement_dismissals_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shops" ADD CONSTRAINT "shops_pilotCodeId_fkey" FOREIGN KEY ("pilotCodeId") REFERENCES "pilot_codes"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shop_feature_flags" ADD CONSTRAINT "shop_feature_flags_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shop_onboarding_skips" ADD CONSTRAINT "shop_onboarding_skips_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- CHECKs
ALTER TABLE "pilot_codes" ADD CONSTRAINT "pilot_codes_uses_check" CHECK ("maxUses" >= 1 AND "usedCount" >= 0 AND "usedCount" <= "maxUses");
ALTER TABLE "pilot_codes" ADD CONSTRAINT "pilot_codes_comp_days_check" CHECK ("complimentaryDays" IS NULL OR ("complimentaryDays" BETWEEN 1 AND 366));
ALTER TABLE "support_requests" ADD CONSTRAINT "support_requests_topic_check" CHECK ("topic" IN ('QUESTION', 'BROKEN', 'IMPORT_HELP', 'BILLING', 'IDEA'));

-- RLS for the new tenant tables (same policy as every tenant table).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shop_feature_flags', 'support_requests', 'shop_onboarding_skips'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id())', t || '_tenant', t);
  END LOOP;
END $$;

-- Platform audit is append-only for the app role; support requests are never deleted by the app (12-month purge is
-- a support task, P9).
REVOKE UPDATE, DELETE ON "platform_audit_logs" FROM repairos_app;
REVOKE DELETE ON "support_requests" FROM repairos_app;
REVOKE DELETE ON "pilot_codes", "early_access_requests" FROM repairos_app;

-- SEC-11: FORCE RLS on every tenant table and shops. FORCE only changes what the table OWNER sees (the app role is
-- never the owner: assertAppRole). SECURITY DEFINER functions run as the owner, so FORCE would make them see zero
-- tenant rows unless the owner bypasses RLS (superuser or BYPASSRLS). Apply it only then; otherwise leave a NOTICE
-- (the schema test asserts FORCE on the test database, whose owner is the docker superuser).
DO $$
DECLARE
  t text;
  bypass boolean;
BEGIN
  SELECT rolsuper OR rolbypassrls INTO bypass FROM pg_roles WHERE rolname = current_user;
  IF NOT bypass THEN
    RAISE NOTICE 'FORCE ROW LEVEL SECURITY skipped: % does not bypass RLS, SECURITY DEFINER functions would break', current_user;
    RETURN;
  END IF;
  FOR t IN
    SELECT c.relname FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity
       AND (c.relname = 'shops' OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'shopId' AND NOT a.attisdropped))
  LOOP
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

-- SEC-12: a NULL shop no longer means "every shop". app_stock_integrity_check returns rows of one shop only (forced to
-- app_current_shop_id() inside a tenant transaction, as before); the nightly all-shops scan is its own function and
-- refuses to run inside a tenant transaction.
CREATE OR REPLACE FUNCTION app_stock_integrity_check(p_shop_id text DEFAULT NULL)
  RETURNS TABLE ("shopId" text, "productId" text, "locationId" text, "onHand" integer, "ledger" bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH scope AS (
    SELECT coalesce(public.app_current_shop_id(), p_shop_id) AS shop_id
  ),
  sums AS (
    SELECT m."shopId", m."productId", m."locationId", sum(m."quantity")::bigint AS total
      FROM public.stock_movements m, scope
     WHERE m."shopId" = scope.shop_id
     GROUP BY 1, 2, 3
  )
  SELECT coalesce(l."shopId", s."shopId"), coalesce(l."productId", s."productId"), coalesce(l."locationId", s."locationId"),
         coalesce(l."onHand", 0), coalesce(s.total, 0)
    FROM (SELECT sl.* FROM public.stock_levels sl, scope WHERE sl."shopId" = scope.shop_id) l
    FULL JOIN sums s ON s."shopId" = l."shopId" AND s."productId" = l."productId" AND s."locationId" = l."locationId"
   WHERE coalesce(l."onHand", 0) <> coalesce(s.total, 0)
$$;

CREATE OR REPLACE FUNCTION app_stock_integrity_check_all()
  RETURNS TABLE ("shopId" text, "productId" text, "locationId" text, "onHand" integer, "ledger" bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF public.app_current_shop_id() IS NOT NULL THEN
    RAISE EXCEPTION 'app_stock_integrity_check_all() is for the nightly job, not a tenant transaction' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  WITH sums AS (
    SELECT m."shopId", m."productId", m."locationId", sum(m."quantity")::bigint AS total
      FROM public.stock_movements m
     GROUP BY 1, 2, 3
  )
  SELECT coalesce(l."shopId", s."shopId"), coalesce(l."productId", s."productId"), coalesce(l."locationId", s."locationId"),
         coalesce(l."onHand", 0), coalesce(s.total, 0)::bigint
    FROM public.stock_levels l
    FULL JOIN sums s ON s."shopId" = l."shopId" AND s."productId" = l."productId" AND s."locationId" = l."locationId"
   WHERE coalesce(l."onHand", 0) <> coalesce(s.total, 0);
END
$$;
REVOKE ALL ON FUNCTION app_stock_integrity_check_all() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_stock_integrity_check_all() TO repairos_app;

-- PB6.2: `pnpm flags:set --all-pilots` needs the ids of the shops created with a pilot code (ids only, no data);
-- refuses to run inside a tenant transaction.
CREATE OR REPLACE FUNCTION app_pilot_shop_ids()
  RETURNS TABLE ("id" text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF public.app_current_shop_id() IS NOT NULL THEN
    RAISE EXCEPTION 'app_pilot_shop_ids() is for support scripts, not a tenant transaction' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT s."id" FROM public.shops s WHERE s."pilotCodeId" IS NOT NULL ORDER BY s."createdAt";
END
$$;
REVOKE ALL ON FUNCTION app_pilot_shop_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_pilot_shop_ids() TO repairos_app;

-- AS4.3: accounts that exist before email verification ships are treated as verified.
UPDATE "users" SET "emailVerified" = true WHERE "emailVerified" = false;
