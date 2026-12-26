-- Sprint 7 (CS1 follow-up): daily retry of support-inbox emails that were not sent. The row already records send state
-- (`emailedAt`, `emailAttempts`), so no column is added. The job runs as the app role without a shop context and
-- needs the ids of due requests across shops (ids + shopId only, like app_due_messages); it then reads, claims and
-- marks each request inside that shop's tenant transaction (RLS applies).
CREATE OR REPLACE FUNCTION app_support_emails_due(p_max_attempts integer, p_min_age_minutes integer, p_max_age_days integer, p_limit integer)
  RETURNS TABLE ("id" text, "shopId" text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_now timestamp := now() AT TIME ZONE 'UTC';
BEGIN
  IF public.app_current_shop_id() IS NOT NULL THEN
    RAISE EXCEPTION 'app_support_emails_due() is for the daily job, not a tenant transaction' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
  SELECT r."id", r."shopId" FROM public.support_requests r
   WHERE r."emailedAt" IS NULL
     AND r."emailAttempts" < p_max_attempts
     AND r."createdAt" < v_now - make_interval(mins => GREATEST(p_min_age_minutes, 0))
     AND r."createdAt" >= v_now - make_interval(days => GREATEST(p_max_age_days, 1))
   ORDER BY r."createdAt", r."id"
   LIMIT LEAST(GREATEST(p_limit, 1), 500);
END
$$;
REVOKE ALL ON FUNCTION app_support_emails_due(integer, integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_support_emails_due(integer, integer, integer, integer) TO repairos_app;
