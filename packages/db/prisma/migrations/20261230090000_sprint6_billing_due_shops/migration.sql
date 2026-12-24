-- Sprint 6 billing (B1.5, B5.9, B6): the daily billing job also visits shops whose PAST_DUE grace has just ended and
-- whose complimentary period has just ended (within the last 7 days), so it can record the derived read-only
-- transition once (audit `billing.status_changed`, actor system). Access itself is computed per request (F20); no
-- stored status changes here.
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
     OR (b."status" = 'PAST_DUE' AND b."pastDueSince" < p_now - interval '14 days' AND b."pastDueSince" > p_now - interval '22 days')
     OR (b."status" = 'COMPLIMENTARY' AND b."complimentaryUntil" < p_now AND b."complimentaryUntil" > p_now - interval '7 days')
  ORDER BY b."shopId"
$$;
REVOKE ALL ON FUNCTION app_billing_due_shops(timestamp) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_billing_due_shops(timestamp) TO repairos_app;
