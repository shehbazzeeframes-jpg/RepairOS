-- Sprint 4 LS3 low-stock digest (integrations): the daily cron step and the hourly worker job walk every shop without a
-- tenant context, so this SECURITY DEFINER function lists the candidate shops: digest switched on (Settings →
-- Inventory) and at least one active tracked product. It returns ids only; everything else (the low list, the
-- recipients, the once-per-local-date marker) is read and written per shop through the RLS-scoped client.
CREATE OR REPLACE FUNCTION app_low_stock_digest_shops()
  RETURNS TABLE ("shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT s."shopId"
    FROM public.shop_inventory_settings s
   WHERE s."lowStockDigestEnabled"
     AND EXISTS (SELECT 1 FROM public.products p WHERE p."shopId" = s."shopId" AND p."trackStock" AND p."archivedAt" IS NULL)
   ORDER BY s."shopId"
$$;
REVOKE ALL ON FUNCTION app_low_stock_digest_shops() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_low_stock_digest_shops() TO repairos_app;
