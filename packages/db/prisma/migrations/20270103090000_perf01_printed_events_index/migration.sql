-- PERF-01 (Sprint 7 load test): the dashboard's Getting started "Print a test" item asks whether the shop ever printed
-- (`EXISTS ... ticket_events WHERE "shopId" = ? AND "type" = 'printed'`). Under RLS an enum `=` cannot be an index
-- condition (PERF.md finding 1), so a shop that never printed scanned all of its timeline events (65 ms on the perf
-- shop's 400k events, the largest single cost of GET /api/dashboard). A partial index on the printed events is matched
-- through its predicate instead (0.03 ms). Prisma cannot express partial indexes: keep it if `prisma migrate dev`
-- proposes dropping it.
CREATE INDEX "ticket_events_printed_idx" ON "ticket_events" ("shopId") WHERE "type" = 'printed';
