-- Review S6 (SEC-11) and S8 (SEC-12).
--
-- SEC-11 as first shipped applied FORCE ROW LEVEL SECURITY only when the migrating role was a superuser or BYPASSRLS,
-- i.e. only where FORCE changes nothing. This migration makes it bind:
--   * repairos_owner   NOLOGIN, NOSUPERUSER, NOBYPASSRLS: owns every table in schema public (not _prisma_migrations).
--                      With FORCE, the table owner is subject to the tenant policies like the app role.
--   * repairos_definer NOLOGIN, NOSUPERUSER, BYPASSRLS: owns every SECURITY DEFINER function in public, so the
--                      cross-shop jobs, token lookups, search and erase keep working under FORCE (each function
--                      still filters by shop itself; the allow-list is in apps/api/test/schema.test.ts).
--   * FORCE ROW LEVEL SECURITY on every table with "shopId" and on shops, unconditionally.
-- The migrating login keeps working through role membership (INHERIT on repairos_owner, SET on repairos_definer); a
-- role's BYPASSRLS attribute is never inherited through membership. `app_secure_schema()` re-applies all of this and
-- runs after every `prisma migrate deploy` (scripts/sync-app-role.ts), so tables and DEFINER functions added by later
-- migrations are covered too.
--
-- Hosted Postgres: creating a BYPASSRLS role needs a superuser, or (PG 16+) a CREATEROLE role that itself has
-- BYPASSRLS. If the migrating role can do neither, create repairos_definer once by hand (packages/db/README.md,
-- "Database roles"; docs/DEPLOY.md) and re-run the migration. The migration refuses to continue without it rather
-- than leave FORCE off.

DO $$
DECLARE
  me text := current_user;
  is_super boolean;
BEGIN
  SELECT rolsuper INTO is_super FROM pg_roles WHERE rolname = me;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repairos_owner') THEN
    BEGIN
      CREATE ROLE repairos_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
    EXCEPTION WHEN duplicate_object THEN NULL; -- created concurrently by another database's migration (roles are cluster-wide)
    END;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repairos_definer') THEN
    BEGIN
      CREATE ROLE repairos_definer NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION;
    EXCEPTION
      WHEN duplicate_object THEN NULL;
      WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'SEC-11: role % cannot create repairos_definer with BYPASSRLS. Create it once as a role that has BYPASSRLS: CREATE ROLE repairos_definer NOLOGIN NOSUPERUSER BYPASSRLS; GRANT repairos_definer TO %; then re-run the migration (packages/db/README.md, "Database roles").', me, me
          USING ERRCODE = '42501';
    END;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repairos_owner' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'SEC-11: repairos_owner must be NOLOGIN, NOSUPERUSER and NOBYPASSRLS' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'repairos_definer' AND (rolsuper OR rolcanlogin OR NOT rolbypassrls)) THEN
    RAISE EXCEPTION 'SEC-11: repairos_definer must be NOLOGIN, NOSUPERUSER and BYPASSRLS' USING ERRCODE = '42501';
  END IF;

  -- The migrating login must be able to act as the new owners (ALTER ... OWNER TO needs SET on the new owner; later
  -- migrations need the owner's privileges to ALTER its tables). A superuser already can.
  IF NOT is_super THEN
    EXECUTE format('GRANT repairos_owner TO %I WITH INHERIT TRUE, SET TRUE', me);
    EXECUTE format('GRANT repairos_definer TO %I WITH INHERIT FALSE, SET TRUE', me);
  END IF;
END $$;

-- ALTER ... OWNER TO needs CREATE on the schema for the new owner.
GRANT USAGE, CREATE ON SCHEMA public TO repairos_owner, repairos_definer;

-- What the DEFINER functions did as the old owner, they now do as repairos_definer.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO repairos_definer;
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO repairos_definer;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO repairos_definer;
REVOKE ALL ON TABLE "_prisma_migrations" FROM repairos_definer;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO repairos_definer;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO repairos_definer;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO repairos_definer;

-- Re-applied after every migration (scripts/sync-app-role.ts). Run by the migrating login only (no EXECUTE for
-- PUBLIC or the app role). Idempotent; returns how many objects it changed.
CREATE OR REPLACE FUNCTION app_secure_schema() RETURNS integer
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  r record;
  changed integer := 0;
BEGIN
  -- 1. Tables (and their owned sequences, which follow) and standalone sequences/views → repairos_owner.
  FOR r IN
    SELECT c.oid::regclass AS rel, c.relkind
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace
       AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
       AND c.relname <> '_prisma_migrations'
       AND c.relowner <> 'repairos_owner'::regrole
       AND NOT (c.relkind = 'S' AND EXISTS (
             SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')))
  LOOP
    EXECUTE format('ALTER %s %s OWNER TO repairos_owner',
      CASE r.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' ELSE 'TABLE' END, r.rel);
    changed := changed + 1;
  END LOOP;

  -- 2. SECURITY DEFINER functions → repairos_definer (BYPASSRLS): they must see every shop to do their one job.
  FOR r IN
    SELECT p.oid::regprocedure AS fn
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
       AND p.proowner <> 'repairos_definer'::regrole
  LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO repairos_definer', r.fn);
    changed := changed + 1;
  END LOOP;

  -- 3. FORCE on every tenant table (a "shopId" column) and shops. RLS itself (ENABLE + policy) is each migration's job;
  --    the schema test fails on a tenant table without it.
  FOR r IN
    SELECT c.oid::regclass AS rel
      FROM pg_class c
     WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND NOT c.relforcerowsecurity
       AND (c.relname = 'shops' OR EXISTS (
             SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'shopId' AND NOT a.attisdropped))
  LOOP
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', r.rel);
    changed := changed + 1;
  END LOOP;

  RETURN changed;
END
$$;
REVOKE ALL ON FUNCTION app_secure_schema() FROM PUBLIC;
REVOKE ALL ON FUNCTION app_secure_schema() FROM repairos_definer;

SELECT app_secure_schema();

-- S8 (SEC-12): one shop's stock check answers for the shop of the current tenant context only.
--  * inside a tenant transaction: that shop; a different p_shop_id returns nothing;
--  * without one: 42501, unless the login is a maintenance connection (superuser or BYPASSRLS: the owner/migration
--    login, which can read every shop directly anyway); then p_shop_id is checked.
-- The nightly all-shops scan stays app_stock_integrity_check_all().
DROP FUNCTION IF EXISTS app_stock_integrity_check(text);
CREATE FUNCTION app_stock_integrity_check(p_shop_id text DEFAULT NULL)
  RETURNS TABLE ("shopId" text, "productId" text, "locationId" text, "onHand" integer, "ledger" bigint)
  LANGUAGE plpgsql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_shop text := public.app_current_shop_id();
BEGIN
  IF v_shop IS NULL THEN
    -- session_user is the login (current_user is this function's owner here).
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = session_user AND (r.rolsuper OR r.rolbypassrls)) THEN
      RAISE EXCEPTION 'app_stock_integrity_check() needs a tenant transaction' USING ERRCODE = '42501';
    END IF;
    v_shop := p_shop_id;
    IF v_shop IS NULL THEN
      RETURN;
    END IF;
  ELSIF p_shop_id IS NOT NULL AND p_shop_id <> v_shop THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH sums AS (
    SELECT m."shopId", m."productId", m."locationId", sum(m."quantity")::bigint AS total
      FROM public.stock_movements m
     WHERE m."shopId" = v_shop
     GROUP BY 1, 2, 3
  )
  SELECT coalesce(l."shopId", s."shopId"), coalesce(l."productId", s."productId"), coalesce(l."locationId", s."locationId"),
         coalesce(l."onHand", 0), coalesce(s.total, 0)::bigint
    FROM (SELECT sl.* FROM public.stock_levels sl WHERE sl."shopId" = v_shop) l
    FULL JOIN sums s ON s."shopId" = l."shopId" AND s."productId" = l."productId" AND s."locationId" = l."locationId"
   WHERE coalesce(l."onHand", 0) <> coalesce(s.total, 0);
END
$$;
ALTER FUNCTION app_stock_integrity_check(text) OWNER TO repairos_definer;
REVOKE ALL ON FUNCTION app_stock_integrity_check(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_stock_integrity_check(text) TO repairos_app;
