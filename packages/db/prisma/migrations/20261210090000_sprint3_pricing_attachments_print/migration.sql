-- Sprint 3 A: price list, parts, ticket lines, quote revisions/decisions, attachments, staged uploads, storage
-- clean-up, print settings, terms versions, shop counters. Prisma-generated part first, hand-written part below.

-- CreateEnum
CREATE TYPE "TaxClass" AS ENUM ('GOODS', 'SERVICES', 'EXEMPT');

-- CreateEnum
CREATE TYPE "PartChargeMode" AS ENUM ('INCLUDED', 'SEPARATE');

-- CreateEnum
CREATE TYPE "ProductKind" AS ENUM ('PART', 'ACCESSORY');

-- CreateEnum
CREATE TYPE "TicketItemKind" AS ENUM ('SERVICE', 'PART', 'CUSTOM');

-- CreateEnum
CREATE TYPE "StockState" AS ENUM ('NOT_TRACKED');

-- CreateEnum
CREATE TYPE "AttachmentVisibility" AS ENUM ('INTERNAL', 'CUSTOMER');

-- AlterEnum


ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'item_changed';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'attachment_deleted';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'attachment_visibility_changed';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'signature_captured';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'printed';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'message_received';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'public_link_shared';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'public_link_revoked';

-- AlterTable
ALTER TABLE "shop_ticket_settings" ADD COLUMN     "intakeSignature" TEXT NOT NULL DEFAULT 'OPTIONAL',
ADD COLUMN     "pickupSignature" TEXT NOT NULL DEFAULT 'OFF',
ADD COLUMN     "quoteApprovedStatusId" TEXT,
ADD COLUMN     "quoteDeclinedStatusId" TEXT,
ADD COLUMN     "quoteSentStatusId" TEXT,
ADD COLUMN     "quoteValidityDays" INTEGER NOT NULL DEFAULT 14;

-- AlterTable
ALTER TABLE "tickets" ADD COLUMN     "itemsVersion" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "pricesIncludeTax" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "quoteDeclinedAt" TIMESTAMP(3),
ADD COLUMN     "quoteTotalMinor" INTEGER;

-- CreateTable
CREATE TABLE "services" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "deviceType" "DeviceType",
    "brand" TEXT,
    "model" TEXT,
    "modelKey" TEXT,
    "issueCode" TEXT,
    "priceMinor" INTEGER NOT NULL,
    "taxClass" "TaxClass" NOT NULL DEFAULT 'SERVICES',
    "taxRateId" TEXT,
    "durationMinutes" INTEGER,
    "warrantyDays" INTEGER NOT NULL DEFAULT 90,
    "notes" TEXT,
    "archivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "searchText" TEXT NOT NULL,

    CONSTRAINT "services_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "service_parts" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "chargeMode" "PartChargeMode" NOT NULL DEFAULT 'INCLUDED',
    "position" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "service_parts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "kind" "ProductKind" NOT NULL DEFAULT 'PART',
    "name" TEXT NOT NULL,
    "sku" TEXT NOT NULL,
    "costMinor" INTEGER,
    "priceMinor" INTEGER NOT NULL,
    "taxClass" "TaxClass" NOT NULL DEFAULT 'GOODS',
    "deviceType" "DeviceType",
    "brand" TEXT,
    "model" TEXT,
    "modelKey" TEXT,
    "archivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "searchText" TEXT NOT NULL,

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_items" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" "TicketItemKind" NOT NULL,
    "serviceId" TEXT,
    "productId" TEXT,
    "parentItemId" TEXT,
    "chargeMode" "PartChargeMode",
    "description" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "listUnitPriceMinor" INTEGER,
    "unitPriceMinor" INTEGER NOT NULL,
    "priceOverrideReason" TEXT,
    "priceOverrideNote" TEXT,
    "discountMinor" INTEGER NOT NULL DEFAULT 0,
    "discountPercentBp" INTEGER,
    "discountReason" TEXT,
    "discountNote" TEXT,
    "taxClass" "TaxClass" NOT NULL,
    "taxRateId" TEXT,
    "taxRateName" TEXT,
    "rateMilliPct" INTEGER NOT NULL,
    "grossMinor" INTEGER NOT NULL,
    "netMinor" INTEGER NOT NULL,
    "taxMinor" INTEGER NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "warrantyDays" INTEGER,
    "stockState" "StockState" NOT NULL DEFAULT 'NOT_TRACKED',
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quote_revisions" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "currency" "CurrencyCode" NOT NULL,
    "pricesIncludeTax" BOOLEAN NOT NULL,
    "termsVersionId" TEXT,
    "sentVia" TEXT,
    "requestedChannel" TEXT,
    "sentAt" TIMESTAMP(3),
    "messageId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "quote_decisions" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "decision" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "via" TEXT,
    "signerName" TEXT,
    "reason" TEXT,
    "ip" INET,
    "userAgent" TEXT,
    "signatureAttachmentId" TEXT,
    "recordedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "quote_decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "attachments" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "ticketId" TEXT,
    "kind" TEXT NOT NULL,
    "visibility" "AttachmentVisibility" NOT NULL DEFAULT 'INTERNAL',
    "caption" TEXT,
    "containsPersonalData" BOOLEAN NOT NULL DEFAULT false,
    "storageKey" TEXT NOT NULL,
    "thumbKey" TEXT,
    "contentType" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "uploadedByUserId" TEXT,
    "signatureContext" TEXT,
    "termsVersionId" TEXT,
    "signerName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedAt" TIMESTAMP(3),
    "deletedByUserId" TEXT,
    "deleteReason" TEXT,
    "deleteNote" TEXT,

    CONSTRAINT "attachments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staged_uploads" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "thumbKey" TEXT,
    "contentType" TEXT NOT NULL,
    "width" INTEGER NOT NULL,
    "height" INTEGER NOT NULL,
    "byteSize" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "visibility" "AttachmentVisibility" NOT NULL DEFAULT 'INTERNAL',
    "caption" TEXT,
    "containsPersonalData" BOOLEAN NOT NULL DEFAULT false,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "staged_uploads_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "storage_cleanup" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "notBefore" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "storage_cleanup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shop_print_settings" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "logoAttachmentId" TEXT,
    "receiptFooter" TEXT,
    "paperSize" TEXT NOT NULL,
    "defaultReceiptFormat" TEXT NOT NULL DEFAULT 'THERMAL_80',
    "labelSize" TEXT NOT NULL DEFAULT '57x32',
    "afterCheckIn" TEXT NOT NULL DEFAULT 'NONE',
    "showQrCode" BOOLEAN NOT NULL DEFAULT true,
    "vatNumber" TEXT,
    "ntn" TEXT,
    "strn" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_print_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "terms_versions" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "body" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "terms_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shop_counters" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "shop_counters_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "services_shopId_deviceType_brand_modelKey_idx" ON "services"("shopId", "deviceType", "brand", "modelKey");

-- CreateIndex
CREATE INDEX "services_shopId_issueCode_idx" ON "services"("shopId", "issueCode");

-- CreateIndex
CREATE INDEX "services_search_trgm_idx" ON "services" USING GIN ("searchText" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "services_shopId_id_key" ON "services"("shopId", "id");

-- CreateIndex
CREATE INDEX "service_parts_shopId_serviceId_position_idx" ON "service_parts"("shopId", "serviceId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "service_parts_serviceId_productId_key" ON "service_parts"("serviceId", "productId");

-- CreateIndex
CREATE INDEX "products_search_trgm_idx" ON "products" USING GIN ("searchText" gin_trgm_ops);

-- CreateIndex
CREATE UNIQUE INDEX "products_shopId_id_key" ON "products"("shopId", "id");

-- CreateIndex
CREATE INDEX "ticket_items_shopId_ticketId_position_idx" ON "ticket_items"("shopId", "ticketId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_items_shopId_id_key" ON "ticket_items"("shopId", "id");

-- CreateIndex
CREATE INDEX "quote_revisions_shopId_state_expiresAt_idx" ON "quote_revisions"("shopId", "state", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "quote_revisions_shopId_id_key" ON "quote_revisions"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "quote_revisions_shopId_ticketId_number_key" ON "quote_revisions"("shopId", "ticketId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "quote_decisions_revisionId_key" ON "quote_decisions"("revisionId");

-- CreateIndex
CREATE INDEX "quote_decisions_shopId_ticketId_idx" ON "quote_decisions"("shopId", "ticketId");

-- CreateIndex
CREATE INDEX "attachments_shopId_ticketId_createdAt_idx" ON "attachments"("shopId", "ticketId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "attachments_shopId_id_key" ON "attachments"("shopId", "id");

-- CreateIndex
CREATE INDEX "staged_uploads_shopId_userId_idx" ON "staged_uploads"("shopId", "userId");

-- CreateIndex
CREATE INDEX "staged_uploads_expiresAt_idx" ON "staged_uploads"("expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "staged_uploads_shopId_id_key" ON "staged_uploads"("shopId", "id");

-- CreateIndex
CREATE INDEX "storage_cleanup_shopId_key_idx" ON "storage_cleanup"("shopId", "key");

-- CreateIndex
CREATE INDEX "storage_cleanup_notBefore_idx" ON "storage_cleanup"("notBefore");

-- CreateIndex
CREATE UNIQUE INDEX "shop_print_settings_shopId_key" ON "shop_print_settings"("shopId");

-- CreateIndex
CREATE UNIQUE INDEX "terms_versions_shopId_id_key" ON "terms_versions"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "terms_versions_shopId_number_key" ON "terms_versions"("shopId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "shop_counters_shopId_name_key" ON "shop_counters"("shopId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "tax_rates_shopId_id_key" ON "tax_rates"("shopId", "id");


-- =====================================================================================================
-- Sprint 3 A (pricing, line items, quotes, attachments, signatures, printing): hand-written part.
-- =====================================================================================================

-- ---------- Same-shop references (composite FKs; FK checks bypass RLS, so these stop cross-shop links) ----------

ALTER TABLE "services" ADD CONSTRAINT "services_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "services" ADD CONSTRAINT "services_shopId_taxRateId_fkey" FOREIGN KEY ("shopId", "taxRateId") REFERENCES "tax_rates"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "products" ADD CONSTRAINT "products_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_parts" ADD CONSTRAINT "service_parts_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_parts" ADD CONSTRAINT "service_parts_shopId_serviceId_fkey" FOREIGN KEY ("shopId", "serviceId") REFERENCES "services"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "service_parts" ADD CONSTRAINT "service_parts_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_shopId_serviceId_fkey" FOREIGN KEY ("shopId", "serviceId") REFERENCES "services"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_shopId_taxRateId_fkey" FOREIGN KEY ("shopId", "taxRateId") REFERENCES "tax_rates"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- Removing a service line keeps (or deletes, by the API) its parts; a kept part loses only its parent link.
ALTER TABLE "ticket_items" ADD CONSTRAINT "ticket_items_shopId_parentItemId_fkey" FOREIGN KEY ("shopId", "parentItemId") REFERENCES "ticket_items"("shopId", "id") ON DELETE SET NULL ("parentItemId") ON UPDATE CASCADE;

ALTER TABLE "terms_versions" ADD CONSTRAINT "terms_versions_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "quote_revisions" ADD CONSTRAINT "quote_revisions_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "quote_revisions" ADD CONSTRAINT "quote_revisions_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "quote_revisions" ADD CONSTRAINT "quote_revisions_shopId_termsVersionId_fkey" FOREIGN KEY ("shopId", "termsVersionId") REFERENCES "terms_versions"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "quote_decisions" ADD CONSTRAINT "quote_decisions_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "quote_decisions" ADD CONSTRAINT "quote_decisions_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "quote_decisions" ADD CONSTRAINT "quote_decisions_shopId_revisionId_fkey" FOREIGN KEY ("shopId", "revisionId") REFERENCES "quote_revisions"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "attachments" ADD CONSTRAINT "attachments_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "attachments" ADD CONSTRAINT "attachments_shopId_termsVersionId_fkey" FOREIGN KEY ("shopId", "termsVersionId") REFERENCES "terms_versions"("shopId", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "quote_decisions" ADD CONSTRAINT "quote_decisions_shopId_signatureAttachmentId_fkey" FOREIGN KEY ("shopId", "signatureAttachmentId") REFERENCES "attachments"("shopId", "id") ON DELETE SET NULL ("signatureAttachmentId") ON UPDATE CASCADE;
ALTER TABLE "staged_uploads" ADD CONSTRAINT "staged_uploads_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "storage_cleanup" ADD CONSTRAINT "storage_cleanup_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shop_print_settings" ADD CONSTRAINT "shop_print_settings_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shop_print_settings" ADD CONSTRAINT "shop_print_settings_shopId_logoAttachmentId_fkey" FOREIGN KEY ("shopId", "logoAttachmentId") REFERENCES "attachments"("shopId", "id") ON DELETE SET NULL ("logoAttachmentId") ON UPDATE CASCADE;
ALTER TABLE "shop_counters" ADD CONSTRAINT "shop_counters_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Quote status targets must be this shop's statuses.
ALTER TABLE "shop_ticket_settings" ADD CONSTRAINT "shop_ticket_settings_quoteSent_fkey" FOREIGN KEY ("shopId", "quoteSentStatusId") REFERENCES "ticket_statuses"("shopId", "id") ON DELETE SET NULL ("quoteSentStatusId") ON UPDATE CASCADE;
ALTER TABLE "shop_ticket_settings" ADD CONSTRAINT "shop_ticket_settings_quoteApproved_fkey" FOREIGN KEY ("shopId", "quoteApprovedStatusId") REFERENCES "ticket_statuses"("shopId", "id") ON DELETE SET NULL ("quoteApprovedStatusId") ON UPDATE CASCADE;
ALTER TABLE "shop_ticket_settings" ADD CONSTRAINT "shop_ticket_settings_quoteDeclined_fkey" FOREIGN KEY ("shopId", "quoteDeclinedStatusId") REFERENCES "ticket_statuses"("shopId", "id") ON DELETE SET NULL ("quoteDeclinedStatusId") ON UPDATE CASCADE;

-- ---------- Uniqueness the Prisma schema cannot express ----------
-- PL1.4: one ACTIVE service per (name, type, brand, model); NULL = "any".
CREATE UNIQUE INDEX "services_active_match_key" ON "services" (
  "shopId", lower("name"), "deviceType", lower("brand"), "modelKey"
) NULLS NOT DISTINCT WHERE "archivedAt" IS NULL;
CREATE UNIQUE INDEX "services_code_key" ON "services" ("shopId", lower("code")) WHERE "code" IS NOT NULL;
-- PA1.1: SKU unique per shop, case-insensitive, archived parts included.
CREATE UNIQUE INDEX "products_sku_key" ON "products" ("shopId", lower("sku"));
-- One INTAKE signature per ticket (SG1.5 → 409 SIGNATURE_EXISTS), deleted rows aside.
CREATE UNIQUE INDEX "attachments_one_intake_signature_key" ON "attachments" ("shopId", "ticketId")
  WHERE "kind" = 'SIGNATURE' AND "signatureContext" = 'INTAKE' AND "deletedAt" IS NULL;

-- ---------- CHECKs ----------
ALTER TABLE "shop_ticket_settings"
  ADD CONSTRAINT "shop_ticket_settings_quote_validity_check" CHECK ("quoteValidityDays" BETWEEN 1 AND 90),
  ADD CONSTRAINT "shop_ticket_settings_intake_signature_check" CHECK ("intakeSignature" IN ('OFF', 'OPTIONAL', 'REQUIRED')),
  ADD CONSTRAINT "shop_ticket_settings_pickup_signature_check" CHECK ("pickupSignature" IN ('OFF', 'OPTIONAL', 'REQUIRED'));
ALTER TABLE "tickets"
  ADD CONSTRAINT "tickets_items_version_check" CHECK ("itemsVersion" >= 0),
  ADD CONSTRAINT "tickets_quote_total_check" CHECK ("quoteTotalMinor" IS NULL OR "quoteTotalMinor" >= 0);
ALTER TABLE "services"
  ADD CONSTRAINT "services_price_check" CHECK ("priceMinor" BETWEEN 0 AND 100000000),
  ADD CONSTRAINT "services_name_check" CHECK (char_length("name") BETWEEN 1 AND 80),
  ADD CONSTRAINT "services_code_check" CHECK ("code" IS NULL OR "code" ~ '^[A-Za-z0-9._-]{1,20}$'),
  ADD CONSTRAINT "services_model_check" CHECK ("model" IS NULL OR ("deviceType" IS NOT NULL AND "brand" IS NOT NULL)),
  ADD CONSTRAINT "services_duration_check" CHECK ("durationMinutes" IS NULL OR "durationMinutes" BETWEEN 5 AND 43200),
  ADD CONSTRAINT "services_warranty_check" CHECK ("warrantyDays" BETWEEN 0 AND 730),
  ADD CONSTRAINT "services_exempt_rate_check" CHECK ("taxClass" <> 'EXEMPT' OR "taxRateId" IS NULL);
ALTER TABLE "service_parts"
  ADD CONSTRAINT "service_parts_quantity_check" CHECK ("quantity" BETWEEN 1 AND 99);
ALTER TABLE "products"
  ADD CONSTRAINT "products_price_check" CHECK ("priceMinor" BETWEEN 0 AND 100000000),
  ADD CONSTRAINT "products_cost_check" CHECK ("costMinor" IS NULL OR "costMinor" BETWEEN 0 AND 100000000),
  ADD CONSTRAINT "products_name_check" CHECK (char_length("name") BETWEEN 1 AND 120),
  ADD CONSTRAINT "products_sku_check" CHECK (char_length("sku") BETWEEN 1 AND 40);
ALTER TABLE "ticket_items"
  ADD CONSTRAINT "ticket_items_quantity_check" CHECK ("quantity" BETWEEN 1 AND 999),
  ADD CONSTRAINT "ticket_items_description_check" CHECK (char_length("description") BETWEEN 1 AND 120),
  ADD CONSTRAINT "ticket_items_amounts_check" CHECK (
    "unitPriceMinor" >= 0 AND "discountMinor" >= 0 AND "discountMinor" <= "grossMinor" AND "rateMilliPct" >= 0
    AND "netMinor" >= 0 AND "taxMinor" >= 0 AND "totalMinor" >= 0),
  ADD CONSTRAINT "ticket_items_source_check" CHECK (
    ("kind" = 'SERVICE' AND "serviceId" IS NOT NULL AND "productId" IS NULL)
    OR ("kind" = 'PART' AND "productId" IS NOT NULL AND "serviceId" IS NULL)
    OR ("kind" = 'CUSTOM' AND "serviceId" IS NULL AND "productId" IS NULL));
ALTER TABLE "quote_revisions"
  ADD CONSTRAINT "quote_revisions_state_check" CHECK ("state" IN ('PENDING', 'APPROVED', 'DECLINED', 'SUPERSEDED', 'EXPIRED')),
  ADD CONSTRAINT "quote_revisions_sent_via_check" CHECK ("sentVia" IS NULL OR "sentVia" IN ('SMS', 'WHATSAPP', 'EMAIL', 'COPIED', 'NONE')),
  ADD CONSTRAINT "quote_revisions_number_check" CHECK ("number" >= 1);
ALTER TABLE "quote_decisions"
  ADD CONSTRAINT "quote_decisions_decision_check" CHECK ("decision" IN ('APPROVED', 'DECLINED')),
  ADD CONSTRAINT "quote_decisions_channel_check" CHECK ("channel" IN ('LINK', 'PHONE', 'IN_PERSON')),
  ADD CONSTRAINT "quote_decisions_via_check" CHECK ("via" IS NULL OR "via" IN ('SMS', 'WHATSAPP', 'EMAIL', 'PRINT', 'COPIED'));
ALTER TABLE "attachments"
  ADD CONSTRAINT "attachments_kind_check" CHECK ("kind" IN ('PHOTO', 'SIGNATURE', 'LOGO')),
  ADD CONSTRAINT "attachments_ticket_check" CHECK (("kind" = 'LOGO') = ("ticketId" IS NULL)),
  ADD CONSTRAINT "attachments_signature_check" CHECK (
    ("kind" = 'SIGNATURE') = ("signatureContext" IS NOT NULL)
    AND ("signatureContext" IS NULL OR "signatureContext" IN ('INTAKE', 'PICKUP', 'QUOTE'))
    AND ("kind" <> 'SIGNATURE' OR "visibility" = 'INTERNAL')),
  ADD CONSTRAINT "attachments_content_type_check" CHECK ("contentType" IN ('image/jpeg', 'image/png')),
  ADD CONSTRAINT "attachments_caption_check" CHECK ("caption" IS NULL OR char_length("caption") <= 120);
ALTER TABLE "staged_uploads"
  ADD CONSTRAINT "staged_uploads_purpose_check" CHECK ("purpose" IN ('TICKET_PHOTO', 'SIGNATURE'));
ALTER TABLE "storage_cleanup"
  ADD CONSTRAINT "storage_cleanup_reason_check" CHECK ("reason" IN ('ORPHAN_GUARD', 'DELETE'));
ALTER TABLE "shop_print_settings"
  ADD CONSTRAINT "shop_print_settings_paper_check" CHECK ("paperSize" IN ('A4', 'LETTER')),
  ADD CONSTRAINT "shop_print_settings_format_check" CHECK ("defaultReceiptFormat" IN ('THERMAL_80', 'FULL_PAGE')),
  ADD CONSTRAINT "shop_print_settings_label_check" CHECK ("labelSize" IN ('57x32', '51x25')),
  ADD CONSTRAINT "shop_print_settings_after_check" CHECK ("afterCheckIn" IN ('NONE', 'RECEIPT', 'LABEL')),
  ADD CONSTRAINT "shop_print_settings_footer_check" CHECK ("receiptFooter" IS NULL OR char_length("receiptFooter") <= 300);
ALTER TABLE "terms_versions"
  ADD CONSTRAINT "terms_versions_body_check" CHECK (char_length("body") BETWEEN 1 AND 5000),
  ADD CONSTRAINT "terms_versions_number_check" CHECK ("number" >= 1);

-- ---------- Row-Level Security (same tenant policy as every table) ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['services', 'service_parts', 'products', 'ticket_items', 'quote_revisions', 'quote_decisions',
                           'attachments', 'staged_uploads', 'storage_cleanup', 'shop_print_settings', 'terms_versions',
                           'shop_counters']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id())', t || '_tenant', t);
  END LOOP;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON "services", "service_parts", "products", "ticket_items", "attachments",
  "staged_uploads", "storage_cleanup", "shop_print_settings", "shop_counters" TO repairos_app;
-- The app role's DEFAULT PRIVILEGES (migration rls_app_role) grant SELECT/INSERT/UPDATE/DELETE on every new table,
-- so the restricted tables first lose them, then get back exactly what they need.
REVOKE ALL ON "quote_revisions", "quote_decisions", "terms_versions" FROM repairos_app;
-- Quote revisions: never deleted by the app (immutable history; rows go with their ticket only).
GRANT SELECT, INSERT, UPDATE ON "quote_revisions" TO repairos_app;
-- Decisions are append-only; erase may only blank the IP and user agent (B17).
GRANT SELECT, INSERT ON "quote_decisions" TO repairos_app;
GRANT UPDATE ("ip", "userAgent") ON "quote_decisions" TO repairos_app;
-- Terms versions are immutable (PR4.2).
GRANT SELECT, INSERT ON "terms_versions" TO repairos_app;

-- ---------- Ticket price-mode snapshot (B7) ----------
-- A ticket's pricesIncludeTax is the shop's setting at creation, whatever the insert says (every writer gets it
-- right without having to remember). SECURITY DEFINER so it reads the shop row whatever the caller's RLS context.
CREATE OR REPLACE FUNCTION app_ticket_prices_include_tax() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  SELECT s."pricesIncludeTax" INTO NEW."pricesIncludeTax" FROM public.shops s WHERE s."id" = NEW."shopId";
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION app_ticket_prices_include_tax() FROM PUBLIC;
CREATE TRIGGER tickets_prices_include_tax BEFORE INSERT ON "tickets"
  FOR EACH ROW EXECUTE FUNCTION app_ticket_prices_include_tax();

-- Backfill: Sprint 2 tickets snapshot the shop's current setting; their quote total is the estimate (B9).
UPDATE "tickets" t SET "pricesIncludeTax" = s."pricesIncludeTax", "quoteTotalMinor" = t."estimateMinor"
  FROM "shops" s WHERE s."id" = t."shopId";

-- ---------- Quote status defaults (§2.5) ----------
-- Points the quote settings at the shop's seeded "Awaiting approval" (sent) and "In repair" (approved) statuses when
-- they are unset. Seeded rows are found by what app_ensure_ticket_defaults created (same createdAt as the INITIAL
-- status, category, position among the seeded rows), not by name, so renamed statuses still match; a name match wins
-- when there is one. Hidden or closed targets stay null ("Don't change status"). Idempotent.
CREATE OR REPLACE FUNCTION app_ensure_quote_defaults(p_shop_id text) RETURNS void
  LANGUAGE sql VOLATILE
  SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH seeded AS (
    SELECT s.* FROM public.ticket_statuses s
    WHERE s."shopId" = p_shop_id
      AND s."createdAt" = (SELECT i."createdAt" FROM public.ticket_statuses i WHERE i."shopId" = p_shop_id AND i."systemRole" = 'INITIAL')
      AND NOT s."isHidden"
  ),
  sent AS (
    SELECT "id" FROM seeded WHERE "category" = 'WAITING'
    ORDER BY ("name" = 'Awaiting approval') DESC, "position", "id" LIMIT 1
  ),
  approved AS (
    SELECT "id" FROM seeded WHERE "category" = 'OPEN' AND "systemRole" IS NULL
    ORDER BY ("name" = 'In repair') DESC, "position" DESC, "id" LIMIT 1
  )
  UPDATE public.shop_ticket_settings st
     SET "quoteSentStatusId" = coalesce(st."quoteSentStatusId", (SELECT "id" FROM sent)),
         "quoteApprovedStatusId" = coalesce(st."quoteApprovedStatusId", (SELECT "id" FROM approved))
   WHERE st."shopId" = p_shop_id
     AND (st."quoteSentStatusId" IS NULL OR st."quoteApprovedStatusId" IS NULL);
$$;
REVOKE ALL ON FUNCTION app_ensure_quote_defaults(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_ensure_quote_defaults(text) TO repairos_app;
SELECT app_ensure_quote_defaults("id") FROM "shops";

-- ---------- Daily storage clean-up (worker, app role, no shop context) ----------
-- Moves expired staged uploads into storage_cleanup (their files are deleted with the rest) and returns the due
-- clean-up rows of every shop (ids, shop and object key only). The worker deletes each file and then calls
-- app_finish_storage_cleanup with the ids it handled. Keys never carry names or ticket numbers.
CREATE OR REPLACE FUNCTION app_due_storage_cleanup(p_limit integer) RETURNS TABLE ("id" text, "shopId" text, "key" text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  WITH expired AS (
    DELETE FROM public.staged_uploads s
     WHERE s."id" IN (SELECT x."id" FROM public.staged_uploads x WHERE x."expiresAt" < CURRENT_TIMESTAMP
                       ORDER BY x."expiresAt" LIMIT greatest(p_limit, 1) FOR UPDATE SKIP LOCKED)
    RETURNING s."shopId", s."storageKey", s."thumbKey"
  )
  INSERT INTO public.storage_cleanup ("id", "shopId", "key", "reason", "notBefore")
  SELECT gen_random_uuid()::text, e."shopId", k, 'DELETE', CURRENT_TIMESTAMP
    FROM expired e, LATERAL unnest(ARRAY[e."storageKey", e."thumbKey"]) AS k
   WHERE k IS NOT NULL;

  RETURN QUERY
    SELECT c."id", c."shopId", c."key" FROM public.storage_cleanup c
     WHERE c."notBefore" <= CURRENT_TIMESTAMP
     ORDER BY c."notBefore", c."id"
     LIMIT greatest(p_limit, 1);
END $$;
REVOKE ALL ON FUNCTION app_due_storage_cleanup(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_due_storage_cleanup(integer) TO repairos_app;

-- Deletes handled clean-up rows (only due ones), returns how many.
CREATE OR REPLACE FUNCTION app_finish_storage_cleanup(p_ids text[]) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_n integer;
BEGIN
  DELETE FROM public.storage_cleanup WHERE "id" = ANY (p_ids) AND "notBefore" <= CURRENT_TIMESTAMP;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION app_finish_storage_cleanup(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_finish_storage_cleanup(text[]) TO repairos_app;
