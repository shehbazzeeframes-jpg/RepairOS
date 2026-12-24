-- Sprint 5 printing and email (docs/stories/sprint5-pos-and-money.md §8, E30, E31).
--  * messages.html: the receipt email's HTML body (the text alternative stays in "body"); erased with the body.
--  * sales_document_prints: append-only print log of invoices, credit notes, deposit/payment receipts and Z-reports,
--    so reprints print "COPY" (E30).

ALTER TABLE "messages" ADD COLUMN "html" TEXT;

CREATE TABLE "sales_document_prints" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "document" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "copy" INTEGER NOT NULL,
    "copies" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sales_document_prints_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "sales_document_prints_shopId_document_documentId_copy_key" ON "sales_document_prints"("shopId", "document", "documentId", "copy");

ALTER TABLE "sales_document_prints" ADD CONSTRAINT "sales_document_prints_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "sales_document_prints"
  ADD CONSTRAINT "sales_document_prints_document_check" CHECK ("document" IN ('invoice', 'credit_note', 'deposit_receipt', 'payment_receipt', 'z_report')),
  ADD CONSTRAINT "sales_document_prints_format_check" CHECK ("format" IN ('THERMAL_80', 'A4', 'LETTER')),
  ADD CONSTRAINT "sales_document_prints_copy_check" CHECK ("copy" >= 1 AND "copies" BETWEEN 1 AND 5);

ALTER TABLE "sales_document_prints" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "sales_document_prints_tenant" ON "sales_document_prints"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

REVOKE ALL ON "sales_document_prints" FROM repairos_app;
GRANT SELECT, INSERT ON "sales_document_prints" TO repairos_app;
CREATE TRIGGER sales_document_prints_no_update BEFORE UPDATE ON "sales_document_prints" FOR EACH ROW EXECUTE FUNCTION app_sales_append_only();
