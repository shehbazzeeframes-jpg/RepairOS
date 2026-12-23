-- Review S4-9: app_stock_integrity_check is SECURITY DEFINER (the nightly worker calls it without a tenant context),
-- so a caller inside a tenant transaction could pass another shop's id (or NULL = every shop) and read that shop's
-- product/location ids and quantities. When app_current_shop_id() is set, the requested shop is forced to it.
-- No timestamps are compared here, so the TIMESTAMP(3) vs CURRENT_TIMESTAMP rounding trap (docs/BACKLOG.md) does
-- not apply.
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
     WHERE scope.shop_id IS NULL OR m."shopId" = scope.shop_id
     GROUP BY 1, 2, 3
  )
  SELECT coalesce(l."shopId", s."shopId"), coalesce(l."productId", s."productId"), coalesce(l."locationId", s."locationId"),
         coalesce(l."onHand", 0), coalesce(s.total, 0)
    FROM (SELECT sl.* FROM public.stock_levels sl, scope WHERE scope.shop_id IS NULL OR sl."shopId" = scope.shop_id) l
    FULL JOIN sums s ON s."shopId" = l."shopId" AND s."productId" = l."productId" AND s."locationId" = l."locationId"
   WHERE coalesce(l."onHand", 0) <> coalesce(s.total, 0)
$$;
REVOKE ALL ON FUNCTION app_stock_integrity_check(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_stock_integrity_check(text) TO repairos_app;
