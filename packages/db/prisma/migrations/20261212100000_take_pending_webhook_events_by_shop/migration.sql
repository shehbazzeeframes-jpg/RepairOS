-- Review L3: early status callbacks are taken only for the shop whose message got the provider id (provider message
-- ids are unique per provider account, not across shops' subaccounts). The caller's shop context must match.
DROP FUNCTION IF EXISTS app_take_pending_webhook_events(text, text);

CREATE OR REPLACE FUNCTION app_take_pending_webhook_events(p_shop_id text, p_provider text, p_provider_message_id text)
  RETURNS TABLE ("eventId" text, "payload" jsonb)
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.provider_webhook_events e SET "processedAt" = now() AT TIME ZONE 'UTC'
   WHERE e."shopId" = p_shop_id AND p_shop_id = app_current_shop_id()
     AND e."provider" = p_provider AND e."providerMessageId" = p_provider_message_id AND e."processedAt" IS NULL
     AND e."payload" IS NOT NULL
  RETURNING e."eventId", e."payload"
$$;
REVOKE ALL ON FUNCTION app_take_pending_webhook_events(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_take_pending_webhook_events(text, text, text) TO repairos_app;
