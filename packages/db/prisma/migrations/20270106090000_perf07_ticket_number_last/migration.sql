-- PERF-07 (load test Run 2): check-in takes the per-shop ticket number LAST.
--
-- The `shop_ticket_settings` row lock that keeps ticket numbers gapless is held until COMMIT. Check-in used to take it
-- just before the ticket insert, then wrote issues, checklist, lines, stock (product locks), photos, counters and read
-- the response under it, so a shop's check-ins queued on that row under load. Now the ticket is inserted with a
-- PROVISIONAL negative number (unique per in-flight check-in), everything else runs, and the last statement takes the
-- real number and writes it to the ticket in one statement (`assignTicketNumber`, packages/db/src/tickets.ts). The
-- lock is held for that statement and the COMMIT only. A failed check-in rolls the counter back, so numbers stay
-- gapless.
--
-- A provisional number never commits: the CHECK allows negative numbers only inside a transaction, and a deferred
-- constraint trigger refuses the COMMIT of any ticket whose number is still below 1.

ALTER TABLE "tickets" DROP CONSTRAINT "tickets_number_check";
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_number_check" CHECK ("number" >= 1 OR "number" < 0);

CREATE OR REPLACE FUNCTION app_ticket_number_assigned() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  -- Runs at COMMIT (deferred), so it reads the row as it is then, not as it was inserted.
  IF EXISTS (SELECT 1 FROM public.tickets t WHERE t."id" = NEW."id" AND t."number" < 1) THEN
    RAISE EXCEPTION 'ticket % would be committed with a provisional number', NEW."id"
      USING ERRCODE = '23514', CONSTRAINT = 'tickets_number_assigned';
  END IF;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER tickets_number_assigned
  AFTER INSERT OR UPDATE OF "number" ON "tickets"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."number" < 1)
  EXECUTE FUNCTION app_ticket_number_assigned();
