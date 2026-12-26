-- Sprint 7 code review fixes (imports S5 / N7, early-access email retry). No new tables: new columns on existing ones
-- (their RLS policies and grants are unchanged) and two SECURITY DEFINER functions for the daily jobs.
--  1. import_batches."undoStartedAt": undo deletes in chunks (S5); set once the blockers were checked and the first
--     deletes committed. A stuck UNDOING batch without it is put back (nothing was deleted); with it, it is resumed.
--  2. import_batches."rowsPurgedAt": set by the 7-day row purge (N7), so errors.csv can say the details are gone.
--  3. early_access_requests."emailAttempts": every send attempt (like support_requests); `emailedAt` = really sent.
--  4. app_stale_import_batches(): ids of stuck QUEUED / RUNNING / UNDOING batches in every shop (the sweeper).
--     early_access_requests is a platform table (no RLS): the retry reads it directly, no function needed.

ALTER TABLE "import_batches" ADD COLUMN "undoStartedAt" TIMESTAMP(3), ADD COLUMN "rowsPurgedAt" TIMESTAMP(3);
ALTER TABLE "early_access_requests" ADD COLUMN "emailAttempts" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "early_access_requests" ADD CONSTRAINT "early_access_requests_email_attempts_check" CHECK ("emailAttempts" >= 0);

-- Unsent early-access emails, oldest first (the daily retry).
CREATE INDEX "early_access_requests_unsent_idx" ON "early_access_requests"("createdAt") WHERE "emailedAt" IS NULL;

-- The 7-day purge also records that the batch's rows are gone (same condition as before).
CREATE OR REPLACE FUNCTION app_purge_import_batch_rows(p_days integer)
  RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  n integer;
  v_cutoff timestamp := (now() AT TIME ZONE 'UTC') - make_interval(days => GREATEST(p_days, 1));
BEGIN
  DELETE FROM public.import_batch_rows r
   USING public.import_batches b
   WHERE b."shopId" = r."shopId" AND b."id" = r."batchId"
     AND b."status" NOT IN ('QUEUED', 'RUNNING', 'UNDOING')
     AND coalesce(b."undoneAt", b."completedAt", b."updatedAt") < v_cutoff;
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE public.import_batches b SET "rowsPurgedAt" = now() AT TIME ZONE 'UTC'
   WHERE b."rowsPurgedAt" IS NULL
     AND b."status" NOT IN ('QUEUED', 'RUNNING', 'UNDOING')
     AND coalesce(b."undoneAt", b."completedAt", b."updatedAt") < v_cutoff;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app_purge_import_batch_rows(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_purge_import_batch_rows(integer) TO repairos_app;

-- S5 sweeper: batches in an active status that have not changed for a while, in EVERY shop (ids, shopId, status and
-- whether undo deletes started; nothing personal). The job then locks, re-checks and acts on each one inside that
-- shop's tenant transaction (RLS applies), like app_support_emails_due.
CREATE OR REPLACE FUNCTION app_stale_import_batches(p_active_minutes integer, p_undo_minutes integer, p_limit integer)
  RETURNS TABLE ("id" text, "shopId" text, "status" text, "undoStarted" boolean)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  IF public.app_current_shop_id() IS NOT NULL THEN
    RAISE EXCEPTION 'app_stale_import_batches() is for the sweeper job, not a tenant transaction' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT b."id", b."shopId", b."status", b."undoStartedAt" IS NOT NULL FROM public.import_batches b
   WHERE (b."status" IN ('QUEUED', 'RUNNING') AND b."updatedAt" < v_now - make_interval(mins => GREATEST(p_active_minutes, 1)))
      OR (b."status" = 'UNDOING' AND b."updatedAt" < v_now - make_interval(mins => GREATEST(p_undo_minutes, 1)))
   ORDER BY b."updatedAt", b."id"
   LIMIT LEAST(GREATEST(p_limit, 1), 500);
END
$$;
REVOKE ALL ON FUNCTION app_stale_import_batches(integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_stale_import_batches(integer, integer, integer) TO repairos_app;
