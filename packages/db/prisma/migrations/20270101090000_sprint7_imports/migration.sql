-- =====================================================================================================================
-- Sprint 7 §3: customer/device and open-ticket imports (docs/stories/sprint7-beta-and-launch.md §3.6, G13–G18).
-- 1. Columns on customers, devices, tickets, ticket_items, ticket_notes; the `imported` timeline event.
-- 2. Tenant tables import_batches / import_batch_rows (RLS, composite FKs, grants).
-- 3. Partial indexes: one active import per shop, external ids/refs unique per shop, batch filters, trigram search.
-- 4. app_purge_import_batch_rows (DEFINER, daily job).
-- =====================================================================================================================

-- Not in the outbox trigger's WHEN list (created, status_changed, cancelled, reopened, approval_requested), so an
-- imported ticket never plans a customer notification (IM4.10).
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'imported';

ALTER TABLE "customers" ADD COLUMN "externalId" TEXT, ADD COLUMN "importBatchId" TEXT;
ALTER TABLE "devices" ADD COLUMN "importBatchId" TEXT;
ALTER TABLE "ticket_items" ADD COLUMN "importBatchId" TEXT;
ALTER TABLE "ticket_notes" ADD COLUMN "importBatchId" TEXT;
ALTER TABLE "tickets" ADD COLUMN "externalRef" TEXT,
  ADD COLUMN "importBatchId" TEXT,
  ADD COLUMN "importedDepositMinor" INTEGER,
  ADD COLUMN "originalCheckedInAt" TIMESTAMP(3);

ALTER TABLE "customers" ADD CONSTRAINT "customers_external_id_check" CHECK ("externalId" IS NULL OR length("externalId") BETWEEN 1 AND 64);
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_external_ref_check" CHECK ("externalRef" IS NULL OR length("externalRef") BETWEEN 1 AND 40);
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_imported_deposit_check" CHECK ("importedDepositMinor" IS NULL OR "importedDepositMinor" > 0);
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_imported_fields_check"
  CHECK ("importBatchId" IS NOT NULL OR ("externalRef" IS NULL AND "originalCheckedInAt" IS NULL AND "importedDepositMinor" IS NULL));

CREATE TABLE "import_batches" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "fileName" TEXT NOT NULL,
    "previewId" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "rowCount" INTEGER NOT NULL,
    "createdCount" INTEGER NOT NULL DEFAULT 0,
    "updatedCount" INTEGER NOT NULL DEFAULT 0,
    "skippedCount" INTEGER NOT NULL DEFAULT 0,
    "errorCount" INTEGER NOT NULL DEFAULT 0,
    "devicesCreatedCount" INTEGER NOT NULL DEFAULT 0,
    "customersCreatedCount" INTEGER NOT NULL DEFAULT 0,
    "mergedCount" INTEGER NOT NULL DEFAULT 0,
    "warningCount" INTEGER NOT NULL DEFAULT 0,
    "progressRows" INTEGER NOT NULL DEFAULT 0,
    "mapping" JSONB NOT NULL,
    "existingMode" TEXT NOT NULL DEFAULT 'SKIP',
    "statusMapping" JSONB,
    "createdByUserId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "undoneAt" TIMESTAMP(3),
    "undoneByUserId" TEXT,
    "ticketNumberFrom" INTEGER,
    "ticketNumberTo" INTEGER,
    "lastError" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "import_batches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "import_batches_kind_check" CHECK ("kind" IN ('CUSTOMERS', 'TICKETS')),
    CONSTRAINT "import_batches_status_check" CHECK ("status" IN ('QUEUED', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'UNDOING', 'UNDONE')),
    CONSTRAINT "import_batches_existing_mode_check" CHECK ("existingMode" IN ('SKIP', 'FILL_EMPTY')),
    CONSTRAINT "import_batches_counts_check" CHECK ("rowCount" >= 0 AND "progressRows" >= 0 AND "progressRows" <= "rowCount"),
    CONSTRAINT "import_batches_undone_check" CHECK (("status" = 'UNDONE') = ("undoneAt" IS NOT NULL)),
    CONSTRAINT "import_batches_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "import_batches_creator_fkey" FOREIGN KEY ("createdByUserId", "shopId") REFERENCES "memberships"("userId", "shopId") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "import_batches_shopId_createdAt_id_idx" ON "import_batches"("shopId", "createdAt" DESC, "id");
CREATE UNIQUE INDEX "import_batches_shopId_id_key" ON "import_batches"("shopId", "id");
CREATE UNIQUE INDEX "import_batches_shopId_previewId_key" ON "import_batches"("shopId", "previewId");
CREATE UNIQUE INDEX "import_batches_shopId_idempotencyKey_key" ON "import_batches"("shopId", "idempotencyKey");
-- §3.3.4: one running import (or undo) per shop. A second commit/resume/undo hits this index → 409 IMPORT_IN_PROGRESS.
CREATE UNIQUE INDEX "import_batches_one_active_key" ON "import_batches"("shopId") WHERE "status" IN ('QUEUED', 'RUNNING', 'UNDOING');

CREATE TABLE "import_batch_rows" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowKey" TEXT NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "position" INTEGER NOT NULL,
    "outcome" TEXT NOT NULL,
    "payload" JSONB,
    "entityIds" JSONB,
    "messages" JSONB NOT NULL DEFAULT '[]',
    "appliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "import_batch_rows_pkey" PRIMARY KEY ("id"),
    -- No raw row data after commit: the payload goes when the row is applied.
    CONSTRAINT "import_batch_rows_payload_check" CHECK ("appliedAt" IS NULL OR "payload" IS NULL),
    CONSTRAINT "import_batch_rows_messages_check" CHECK (jsonb_typeof("messages") = 'array'),
    CONSTRAINT "import_batch_rows_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "import_batch_rows_batch_fkey" FOREIGN KEY ("shopId", "batchId") REFERENCES "import_batches"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "import_batch_rows_shopId_batchId_position_idx" ON "import_batch_rows"("shopId", "batchId", "position");
CREATE UNIQUE INDEX "import_batch_rows_shopId_id_key" ON "import_batch_rows"("shopId", "id");
CREATE UNIQUE INDEX "import_batch_rows_batchId_rowKey_key" ON "import_batch_rows"("batchId", "rowKey");

-- Same-shop references from the imported records to their batch (batches are never deleted by the app).
ALTER TABLE "customers" ADD CONSTRAINT "customers_import_batch_fkey" FOREIGN KEY ("shopId", "importBatchId") REFERENCES "import_batches"("shopId", "id") ON DELETE RESTRICT;
ALTER TABLE "devices" ADD CONSTRAINT "devices_import_batch_fkey" FOREIGN KEY ("shopId", "importBatchId") REFERENCES "import_batches"("shopId", "id") ON DELETE RESTRICT;
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_import_batch_fkey" FOREIGN KEY ("shopId", "importBatchId") REFERENCES "import_batches"("shopId", "id") ON DELETE RESTRICT;
ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_import_batch_fkey" FOREIGN KEY ("shopId", "importBatchId") REFERENCES "import_batches"("shopId", "id") ON DELETE RESTRICT;
ALTER TABLE "ticket_notes" ADD CONSTRAINT "ticket_notes_import_batch_fkey" FOREIGN KEY ("shopId", "importBatchId") REFERENCES "import_batches"("shopId", "id") ON DELETE RESTRICT;

-- Batch filters (`?importBatchId=`) and undo lookups.
CREATE INDEX "customers_import_batch_idx" ON "customers" ("shopId", "importBatchId") WHERE "importBatchId" IS NOT NULL;
CREATE INDEX "devices_import_batch_idx" ON "devices" ("shopId", "importBatchId") WHERE "importBatchId" IS NOT NULL;
CREATE INDEX "tickets_import_batch_idx" ON "tickets" ("shopId", "importBatchId") WHERE "importBatchId" IS NOT NULL;
CREATE INDEX "ticket_items_import_batch_idx" ON "ticket_items" ("shopId", "importBatchId") WHERE "importBatchId" IS NOT NULL;
CREATE INDEX "ticket_notes_import_batch_idx" ON "ticket_notes" ("shopId", "importBatchId") WHERE "importBatchId" IS NOT NULL;
-- `external_id` matching (in-file duplicates and later imports) and "Previous system #4512" exact lookups.
CREATE UNIQUE INDEX "customers_external_id_key" ON "customers" ("shopId", lower("externalId")) WHERE "externalId" IS NOT NULL;
CREATE UNIQUE INDEX "tickets_external_ref_key" ON "tickets" ("shopId", lower("externalRef")) WHERE "externalRef" IS NOT NULL;
CREATE INDEX "tickets_external_ref_trgm_idx" ON "tickets" USING gin (lower("externalRef") gin_trgm_ops) WHERE "externalRef" IS NOT NULL;

-- ---------- Row-Level Security ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['import_batches', 'import_batch_rows'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id())', t || '_tenant', t);
  END LOOP;
END $$;

-- ---------- Grants (default privileges grant everything; narrow them) ----------
REVOKE ALL ON "import_batches", "import_batch_rows" FROM repairos_app;
-- A batch is history: never deleted by the app (undo marks it UNDONE, the records it created are deleted).
GRANT SELECT, INSERT, UPDATE ON "import_batches" TO repairos_app;
-- Rows are working state: purged 7 days after the batch finished.
GRANT SELECT, INSERT, UPDATE, DELETE ON "import_batch_rows" TO repairos_app;

-- ---------- Daily purge (worker maintenance queue / API daily cron, no shop context) ----------
-- Deletes the rows of batches that finished (or failed / were undone) more than `p_days` days ago, and any payload
-- left on them. Returns the number of rows deleted. Batches keep only their counts (nothing personal).
CREATE OR REPLACE FUNCTION app_purge_import_batch_rows(p_days integer)
  RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.import_batch_rows r
   USING public.import_batches b
   WHERE b."shopId" = r."shopId" AND b."id" = r."batchId"
     AND b."status" NOT IN ('QUEUED', 'RUNNING', 'UNDOING')
     AND coalesce(b."undoneAt", b."completedAt", b."updatedAt") < (now() AT TIME ZONE 'UTC') - make_interval(days => GREATEST(p_days, 1));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$$;
REVOKE ALL ON FUNCTION app_purge_import_batch_rows(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_purge_import_batch_rows(integer) TO repairos_app;
