-- Sprint 5 review fixes.
--
-- Register close (RG3.5, review item 8): the close stores the app-computed expected cash; the guard now recomputes it
-- in SQL at OPEN → CLOSED and refuses a close whose "expectedCashMinor" differs (binds the owner too). The close holds
-- the session FOR UPDATE and every money writer holds it FOR SHARE, so nothing can land between the two computations.

-- Drawer cash of a session: float ± pay-ins/outs + every CASH payment (amount + rounding), voided-invoice SALE cash
-- excluded. Mirror of contracts `expectedCash`; `sessionExpectedCash` (packages/db src/sales.ts) calls this.
-- SECURITY INVOKER: RLS applies for the app role; the explicit shop filter keeps it right for the owner.
CREATE OR REPLACE FUNCTION app_session_expected_cash(p_shop_id text, p_session_id text) RETURNS integer
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT (s."openingFloatMinor"
    + coalesce((SELECT sum(CASE m."kind" WHEN 'PAY_IN' THEN m."amountMinor" ELSE -m."amountMinor" END)
                  FROM public.cash_movements m WHERE m."shopId" = s."shopId" AND m."sessionId" = s."id"), 0)
    + coalesce((SELECT sum(p."amountMinor" + p."roundingMinor") FROM public.payments p
                 LEFT JOIN public.invoices i ON i."shopId" = p."shopId" AND i."id" = p."invoiceId"
                 WHERE p."shopId" = s."shopId" AND p."sessionId" = s."id" AND p."method" = 'CASH'
                   AND NOT (p."kind" = 'SALE' AND i."voidedAt" IS NOT NULL)), 0))::integer
    FROM public.register_sessions s WHERE s."id" = p_session_id AND s."shopId" = p_shop_id
$$;
GRANT EXECUTE ON FUNCTION app_session_expected_cash(text, text) TO repairos_app;

CREATE OR REPLACE FUNCTION app_register_sessions_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old_n integer := jsonb_array_length(OLD."countAttempts");
BEGIN
  IF OLD."status" = 'CLOSED' THEN
    RAISE EXCEPTION 'a closed register session cannot change' USING ERRCODE = '42501';
  END IF;
  IF (NEW."id", NEW."shopId", NEW."registerId", NEW."number", NEW."openedByUserId", NEW."openedAt", NEW."openingFloatMinor",
      NEW."openingDenominations", NEW."openingVarianceMinor", NEW."businessDateOpened")
     IS DISTINCT FROM (OLD."id", OLD."shopId", OLD."registerId", OLD."number", OLD."openedByUserId", OLD."openedAt", OLD."openingFloatMinor",
      OLD."openingDenominations", OLD."openingVarianceMinor", OLD."businessDateOpened") THEN
    RAISE EXCEPTION 'register session opening details are immutable' USING ERRCODE = '42501';
  END IF;
  IF jsonb_array_length(NEW."countAttempts") < v_old_n
     OR coalesce((SELECT jsonb_agg(e ORDER BY i) FROM jsonb_array_elements(NEW."countAttempts") WITH ORDINALITY AS t(e, i) WHERE i <= v_old_n), '[]'::jsonb)
        IS DISTINCT FROM OLD."countAttempts" THEN
    RAISE EXCEPTION 'register session count attempts are append-only' USING ERRCODE = '42501';
  END IF;
  IF NEW."status" = 'CLOSED' AND NEW."expectedCashMinor" IS NOT NULL
     AND NEW."expectedCashMinor" IS DISTINCT FROM public.app_session_expected_cash(NEW."shopId", NEW."id") THEN
    RAISE EXCEPTION 'REGISTER_EXPECTED_CASH_MISMATCH: stored expected cash % is not the session''s cash %',
      NEW."expectedCashMinor", public.app_session_expected_cash(NEW."shopId", NEW."id") USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
