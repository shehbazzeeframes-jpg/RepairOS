-- Sprint 6 polish (story §P4.1): indexes for the queries EXPLAINed on the perf dataset (packages/db/PERF-S6.md).
-- Raw SQL (partial / expression indexes Prisma cannot declare); schema.prisma documents them next to the models.

-- Ready tickets oldest-first: dashboard "Waiting for pickup over 3 days" (WHERE statusCategory = 'READY' AND
-- firstReadyAt < now - 3 days ORDER BY firstReadyAt, id LIMIT 5) and the ticket list sort=ready_asc.
-- Before: tickets_first_ready_idx walked every ticket ever ready (~88k) and filtered READY (18-20 ms).
CREATE INDEX "tickets_ready_first_ready_idx" ON "tickets" ("shopId", "firstReadyAt", "id") WHERE "statusCategory" = 'READY';

-- Product list default sort (lower(name), sku, id) for active products, keyset pages (was OFFSET + a sort of
-- every product of the shop).
CREATE INDEX "products_active_name_idx" ON "products" ("shopId", lower("name"), "sku", "id") WHERE "archivedAt" IS NULL;
