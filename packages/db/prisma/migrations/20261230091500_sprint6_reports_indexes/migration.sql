-- Sprint 6 reports (story §3.1 cut item 3 "time in status", §8.2): status changes in a period are read by
--   WHERE "shopId" = $1 AND "createdAt" >= $2 AND "createdAt" < $3 AND "type" = 'status_changed'
-- The existing (shopId, ticketId, createdAt, id) index only serves one ticket's timeline.
CREATE INDEX "ticket_events_created_idx" ON "ticket_events"("shopId", "createdAt");
