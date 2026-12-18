-- Serverless notifications (deploy/staging, Vercel Queues): with no always-on worker ticking every 15 s, each
-- notification tick asks when the next piece of work falls due and schedules one delayed tick for that moment.
-- Mirrors the conditions of app_due_messages / app_pending_notification_outbox; returns NULL when nothing is pending.
-- Times are naive UTC like the columns. SECURITY DEFINER: one value across every shop, no ids or content.
CREATE OR REPLACE FUNCTION app_next_notification_work_at()
  RETURNS timestamp
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT min(t) FROM (
    SELECT (now() AT TIME ZONE 'UTC')::timestamp AS t
     WHERE EXISTS (SELECT 1 FROM public.notification_outbox o WHERE o."processedAt" IS NULL AND o."attempts" < 10)
    UNION ALL
    SELECT min(m."scheduledFor") FROM public.messages m WHERE m."status" IN ('PLANNED', 'SCHEDULED')
    UNION ALL
    SELECT min(COALESCE(m."nextAttemptAt", (now() AT TIME ZONE 'UTC')::timestamp)) FROM public.messages m
     WHERE m."status" = 'QUEUED' AND m."sendStartedAt" IS NULL
    UNION ALL
    SELECT min(m."sendStartedAt" + interval '10 minutes') FROM public.messages m
     WHERE m."status" = 'QUEUED' AND m."sendStartedAt" IS NOT NULL AND m."providerMessageId" IS NULL
    UNION ALL
    SELECT min(m."createdAt" + interval '24 hours') FROM public.messages m WHERE m."status" = 'TO_SEND'
  ) x
$$;
REVOKE ALL ON FUNCTION app_next_notification_work_at() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_next_notification_work_at() TO repairos_app;
