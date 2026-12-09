-- Storage clean-up: one millisecond clock per call (fixes the flaky "purges expired staged uploads" test, and in
-- production a one-day delay for about half of the expired staged uploads plus an early stop of the worker's run).
--
-- app_due_storage_cleanup wrote the rows it moved out of expired staged uploads with "notBefore" = CURRENT_TIMESTAMP,
-- which the TIMESTAMP(3) column ROUNDS to the millisecond, then returned rows with "notBefore" <= CURRENT_TIMESTAMP
-- (microseconds). When the transaction started in the second half of a millisecond the moved rows were up to 0.5 ms in
-- the future, so the same call did not return them; the worker saw a short batch, stopped, and the files stayed until
-- the next run. Now every comparison and insert uses one UTC time truncated to milliseconds (never later than the real
-- time, so nothing becomes due early), and timestamps are compared in UTC as Prisma writes them, as in
-- app_sweep_unused_passcodes (migration 20261203100000_daily_maintenance), whatever the session TimeZone.
CREATE OR REPLACE FUNCTION app_due_storage_cleanup(p_limit integer) RETURNS TABLE ("id" text, "shopId" text, "key" text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now timestamp(3) := date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
BEGIN
  WITH expired AS (
    DELETE FROM public.staged_uploads s
     WHERE s."id" IN (SELECT x."id" FROM public.staged_uploads x WHERE x."expiresAt" < v_now
                       ORDER BY x."expiresAt" LIMIT greatest(p_limit, 1) FOR UPDATE SKIP LOCKED)
    RETURNING s."shopId", s."storageKey", s."thumbKey"
  )
  INSERT INTO public.storage_cleanup ("id", "shopId", "key", "reason", "notBefore")
  SELECT gen_random_uuid()::text, e."shopId", k, 'DELETE', v_now
    FROM expired e, LATERAL unnest(ARRAY[e."storageKey", e."thumbKey"]) AS k
   WHERE k IS NOT NULL;

  RETURN QUERY
    SELECT c."id", c."shopId", c."key" FROM public.storage_cleanup c
     WHERE c."notBefore" <= v_now
     ORDER BY c."notBefore", c."id"
     LIMIT greatest(p_limit, 1);
END $$;
REVOKE ALL ON FUNCTION app_due_storage_cleanup(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_due_storage_cleanup(integer) TO repairos_app;

-- Deletes handled clean-up rows (only due ones), returns how many. Same clock as app_due_storage_cleanup, so a row
-- that call returned is always due here.
CREATE OR REPLACE FUNCTION app_finish_storage_cleanup(p_ids text[]) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_n integer;
BEGIN
  DELETE FROM public.storage_cleanup
   WHERE "id" = ANY (p_ids) AND "notBefore" <= date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION app_finish_storage_cleanup(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_finish_storage_cleanup(text[]) TO repairos_app;
