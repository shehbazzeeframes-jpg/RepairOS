-- Sprint 4: inventory and purchasing (docs/stories/sprint4-inventory.md, docs/screens/sprint4.md §22).
-- Tables, composite tenant FKs, CHECKs (text + CHECK for kinds/statuses: leakproof under RLS), RLS, grants
-- (append-only ledger), data migration of the Sprint 3 compatible device, shop inventory settings backfill.
-- Stock changes only through packages/db/src/stock.ts (applyStockMovements); lock order: packages/db/README.md.

-- ---------- Enum (C14). New values are not used in this migration (PG: unusable in the adding transaction). ----------
ALTER TYPE "StockState" ADD VALUE IF NOT EXISTS 'CONSUMED';
ALTER TYPE "StockState" ADD VALUE IF NOT EXISTS 'RETURNED';

-- ---------- New columns ----------
ALTER TABLE "memberships" ADD COLUMN     "lowStockDigest" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "products" ADD COLUMN     "barcode" TEXT,
ADD COLUMN     "categoryId" TEXT,
ADD COLUMN     "notes" TEXT,
ADD COLUMN     "preferredSupplierId" TEXT,
ADD COLUMN     "reorderPoint" INTEGER,
ADD COLUMN     "reorderQty" INTEGER,
ADD COLUMN     "supplierSku" TEXT,
ADD COLUMN     "trackStock" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "shops" ADD COLUMN     "pricesEnteredIncludingTax" BOOLEAN,
ADD COLUMN     "taxModeChangedAt" TIMESTAMP(3);

ALTER TABLE "ticket_items" ADD COLUMN     "stockedQuantity" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "unitCostMinor" INTEGER;

-- ---------- New tables ----------
CREATE TABLE "product_categories" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "product_categories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "product_compatible_models" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "deviceType" "DeviceType" NOT NULL,
    "brand" TEXT,
    "model" TEXT,
    "modelKey" TEXT,
    "position" INTEGER NOT NULL,

    CONSTRAINT "product_compatible_models_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "shop_inventory_settings" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "preventNegativeStock" BOOLEAN NOT NULL DEFAULT false,
    "lowStockDigestEnabled" BOOLEAN NOT NULL DEFAULT true,
    "skuPrefixPart" TEXT NOT NULL DEFAULT 'P-',
    "skuPrefixAccessory" TEXT NOT NULL DEFAULT 'A-',
    "nextSkuNumber" INTEGER NOT NULL DEFAULT 1,
    "nextPoNumber" INTEGER NOT NULL DEFAULT 1,
    "lastDigestLocalDate" DATE,
    "lastDigestHash" TEXT,
    "lastDigestAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_inventory_settings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "stock_levels" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "onHand" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_levels_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "stock_movements" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "shopId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "onHandAfter" INTEGER NOT NULL,
    "unitCostMinor" INTEGER,
    "avgCostAfterMinor" INTEGER,
    "reason" TEXT,
    "note" TEXT,
    "ticketId" TEXT,
    "ticketItemId" TEXT,
    "purchaseOrderId" TEXT,
    "purchaseOrderLineId" TEXT,
    "receiptId" TEXT,
    "stockCountId" TEXT,
    "importBatchId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_movements_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "stock_counts" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "name" TEXT,
    "scope" TEXT NOT NULL,
    "categoryId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "setUncountedToZero" BOOLEAN NOT NULL DEFAULT false,
    "createdByUserId" TEXT NOT NULL,
    "postedByUserId" TEXT,
    "postedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stock_counts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "stock_count_lines" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "countId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "expectedAtCount" INTEGER,
    "countedQty" INTEGER,
    "countedAt" TIMESTAMP(3),
    "countedByUserId" TEXT,

    CONSTRAINT "stock_count_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "suppliers" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "contactName" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "website" TEXT,
    "address" TEXT,
    "accountNumber" TEXT,
    "leadTimeDays" INTEGER,
    "notes" TEXT,
    "archivedAt" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "suppliers_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_orders" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "supplierId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "orderedAt" TIMESTAMP(3),
    "expectedAt" DATE,
    "receivedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "closedShort" BOOLEAN NOT NULL DEFAULT false,
    "supplierNote" TEXT,
    "internalNote" TEXT,
    "totalCostMinor" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "purchase_orders_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_order_lines" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "purchaseOrderId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "productId" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "supplierSku" TEXT,
    "qtyOrdered" INTEGER NOT NULL,
    "qtyReceived" INTEGER NOT NULL DEFAULT 0,
    "unitCostMinor" INTEGER NOT NULL,
    "lineTotalMinor" INTEGER NOT NULL,

    CONSTRAINT "purchase_order_lines_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "purchase_order_receipts" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "purchaseOrderId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "note" TEXT,
    "receivedByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_order_receipts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "stock_idempotency_keys" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "resultId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_idempotency_keys_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "product_categories_shopId_id_key" ON "product_categories"("shopId", "id");

CREATE INDEX "product_compatible_models_shopId_deviceType_brand_modelKey_idx" ON "product_compatible_models"("shopId", "deviceType", "brand", "modelKey");

CREATE INDEX "product_compatible_models_shopId_productId_idx" ON "product_compatible_models"("shopId", "productId");

CREATE UNIQUE INDEX "product_compatible_models_productId_position_key" ON "product_compatible_models"("productId", "position");

CREATE UNIQUE INDEX "shop_inventory_settings_shopId_key" ON "shop_inventory_settings"("shopId");

CREATE UNIQUE INDEX "stock_levels_shopId_productId_locationId_key" ON "stock_levels"("shopId", "productId", "locationId");

CREATE INDEX "stock_movements_shopId_productId_createdAt_seq_idx" ON "stock_movements"("shopId", "productId", "createdAt" DESC, "seq" DESC);

CREATE INDEX "stock_movements_shopId_createdAt_seq_idx" ON "stock_movements"("shopId", "createdAt" DESC, "seq" DESC);

CREATE UNIQUE INDEX "stock_movements_shopId_id_key" ON "stock_movements"("shopId", "id");

CREATE INDEX "stock_counts_shopId_createdAt_idx" ON "stock_counts"("shopId", "createdAt" DESC);

CREATE UNIQUE INDEX "stock_counts_shopId_id_key" ON "stock_counts"("shopId", "id");

CREATE UNIQUE INDEX "stock_counts_shopId_number_key" ON "stock_counts"("shopId", "number");

CREATE INDEX "stock_count_lines_shopId_countId_idx" ON "stock_count_lines"("shopId", "countId");

CREATE UNIQUE INDEX "stock_count_lines_countId_productId_key" ON "stock_count_lines"("countId", "productId");

CREATE UNIQUE INDEX "suppliers_shopId_id_key" ON "suppliers"("shopId", "id");

CREATE INDEX "purchase_orders_shopId_status_createdAt_idx" ON "purchase_orders"("shopId", "status", "createdAt");

CREATE INDEX "purchase_orders_shopId_supplierId_idx" ON "purchase_orders"("shopId", "supplierId");

CREATE UNIQUE INDEX "purchase_orders_shopId_id_key" ON "purchase_orders"("shopId", "id");

CREATE UNIQUE INDEX "purchase_orders_shopId_number_key" ON "purchase_orders"("shopId", "number");

CREATE INDEX "purchase_order_lines_shopId_productId_idx" ON "purchase_order_lines"("shopId", "productId");

CREATE UNIQUE INDEX "purchase_order_lines_shopId_id_key" ON "purchase_order_lines"("shopId", "id");

CREATE UNIQUE INDEX "purchase_order_lines_purchaseOrderId_productId_key" ON "purchase_order_lines"("purchaseOrderId", "productId");

CREATE UNIQUE INDEX "purchase_order_receipts_shopId_id_key" ON "purchase_order_receipts"("shopId", "id");

CREATE UNIQUE INDEX "purchase_order_receipts_purchaseOrderId_number_key" ON "purchase_order_receipts"("purchaseOrderId", "number");

CREATE INDEX "stock_idempotency_keys_createdAt_idx" ON "stock_idempotency_keys"("createdAt");

CREATE UNIQUE INDEX "stock_idempotency_keys_shopId_userId_scope_key_key" ON "stock_idempotency_keys"("shopId", "userId", "scope", "key");



CREATE UNIQUE INDEX "locations_shopId_id_key" ON "locations"("shopId", "id");
-- One primary location per shop (the MVP stock location).
CREATE UNIQUE INDEX "locations_one_primary_key" ON "locations" ("shopId") WHERE "isPrimary";

-- ---------- Uniqueness the Prisma schema cannot express ----------
CREATE UNIQUE INDEX "products_barcode_key" ON "products" ("shopId", lower("barcode")) WHERE "barcode" IS NOT NULL;
CREATE INDEX "products_shopId_categoryId_idx" ON "products" ("shopId", "categoryId") WHERE "categoryId" IS NOT NULL;
CREATE INDEX "products_shopId_preferredSupplierId_idx" ON "products" ("shopId", "preferredSupplierId") WHERE "preferredSupplierId" IS NOT NULL;
CREATE UNIQUE INDEX "product_categories_name_key" ON "product_categories" ("shopId", lower("name"));
CREATE UNIQUE INDEX "suppliers_active_name_key" ON "suppliers" ("shopId", lower("name")) WHERE "archivedAt" IS NULL;
CREATE UNIQUE INDEX "stock_counts_one_open_key" ON "stock_counts" ("shopId") WHERE "status" = 'OPEN';
CREATE INDEX "stock_movements_shopId_ticketId_idx" ON "stock_movements" ("shopId", "ticketId") WHERE "ticketId" IS NOT NULL;
CREATE INDEX "stock_movements_shopId_purchaseOrderId_idx" ON "stock_movements" ("shopId", "purchaseOrderId") WHERE "purchaseOrderId" IS NOT NULL;
CREATE INDEX "stock_movements_shopId_receiptId_idx" ON "stock_movements" ("shopId", "receiptId") WHERE "receiptId" IS NOT NULL;

-- ---------- Foreign keys (composite: a row can only point at its own shop's rows) ----------
ALTER TABLE "product_categories" ADD CONSTRAINT "product_categories_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "products" ADD CONSTRAINT "products_shopId_categoryId_fkey" FOREIGN KEY ("shopId", "categoryId") REFERENCES "product_categories"("shopId", "id") ON DELETE SET NULL ("categoryId") ON UPDATE CASCADE;
ALTER TABLE "products" ADD CONSTRAINT "products_shopId_preferredSupplierId_fkey" FOREIGN KEY ("shopId", "preferredSupplierId") REFERENCES "suppliers"("shopId", "id") ON DELETE SET NULL ("preferredSupplierId") ON UPDATE CASCADE;
ALTER TABLE "product_compatible_models" ADD CONSTRAINT "product_compatible_models_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "product_compatible_models" ADD CONSTRAINT "product_compatible_models_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "shop_inventory_settings" ADD CONSTRAINT "shop_inventory_settings_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_levels" ADD CONSTRAINT "stock_levels_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- NO ACTION (not RESTRICT) between tenant tables: checked at the end of the statement, so a shop delete cascading
-- down both paths works; a product/location with stock rows still cannot be deleted on its own.
ALTER TABLE "stock_levels" ADD CONSTRAINT "stock_levels_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_levels" ADD CONSTRAINT "stock_levels_shopId_locationId_fkey" FOREIGN KEY ("shopId", "locationId") REFERENCES "locations"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_locationId_fkey" FOREIGN KEY ("shopId", "locationId") REFERENCES "locations"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_purchaseOrderId_fkey" FOREIGN KEY ("shopId", "purchaseOrderId") REFERENCES "purchase_orders"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_purchaseOrderLineId_fkey" FOREIGN KEY ("shopId", "purchaseOrderLineId") REFERENCES "purchase_order_lines"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_receiptId_fkey" FOREIGN KEY ("shopId", "receiptId") REFERENCES "purchase_order_receipts"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_stockCountId_fkey" FOREIGN KEY ("shopId", "stockCountId") REFERENCES "stock_counts"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_shopId_categoryId_fkey" FOREIGN KEY ("shopId", "categoryId") REFERENCES "product_categories"("shopId", "id") ON DELETE SET NULL ("categoryId") ON UPDATE CASCADE;
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_shopId_countId_fkey" FOREIGN KEY ("shopId", "countId") REFERENCES "stock_counts"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_count_lines" ADD CONSTRAINT "stock_count_lines_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "suppliers" ADD CONSTRAINT "suppliers_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_shopId_supplierId_fkey" FOREIGN KEY ("shopId", "supplierId") REFERENCES "suppliers"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_shopId_purchaseOrderId_fkey" FOREIGN KEY ("shopId", "purchaseOrderId") REFERENCES "purchase_orders"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_order_lines" ADD CONSTRAINT "purchase_order_lines_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "purchase_order_receipts" ADD CONSTRAINT "purchase_order_receipts_shopId_purchaseOrderId_fkey" FOREIGN KEY ("shopId", "purchaseOrderId") REFERENCES "purchase_orders"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "stock_idempotency_keys" ADD CONSTRAINT "stock_idempotency_keys_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------- CHECKs ----------
ALTER TABLE "shops"
  ADD CONSTRAINT "shops_tax_mode_notice_check" CHECK (("taxModeChangedAt" IS NULL) = ("pricesEnteredIncludingTax" IS NULL));
ALTER TABLE "products"
  ADD CONSTRAINT "products_barcode_check" CHECK ("barcode" IS NULL OR ("barcode" ~ '^[ -~]{1,48}$' AND "barcode" = btrim("barcode"))),
  ADD CONSTRAINT "products_reorder_point_check" CHECK ("reorderPoint" IS NULL OR "reorderPoint" BETWEEN 0 AND 99999),
  ADD CONSTRAINT "products_reorder_qty_check" CHECK ("reorderQty" IS NULL OR "reorderQty" BETWEEN 1 AND 99999),
  ADD CONSTRAINT "products_supplier_sku_check" CHECK ("supplierSku" IS NULL OR char_length("supplierSku") BETWEEN 1 AND 60),
  ADD CONSTRAINT "products_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 1000);
ALTER TABLE "ticket_items"
  ADD CONSTRAINT "ticket_items_stocked_quantity_check" CHECK ("stockedQuantity" BETWEEN 0 AND 999),
  ADD CONSTRAINT "ticket_items_unit_cost_check" CHECK ("unitCostMinor" IS NULL OR "unitCostMinor" BETWEEN 0 AND 100000000);
ALTER TABLE "product_categories"
  ADD CONSTRAINT "product_categories_name_check" CHECK (char_length("name") BETWEEN 1 AND 40);
ALTER TABLE "product_compatible_models"
  ADD CONSTRAINT "product_compatible_models_position_check" CHECK ("position" BETWEEN 0 AND 19),
  ADD CONSTRAINT "product_compatible_models_model_check" CHECK ("model" IS NULL OR "brand" IS NOT NULL);
ALTER TABLE "shop_inventory_settings"
  ADD CONSTRAINT "shop_inventory_settings_prefix_check" CHECK ("skuPrefixPart" ~ '^[A-Za-z0-9._-]{0,8}$' AND "skuPrefixAccessory" ~ '^[A-Za-z0-9._-]{0,8}$'),
  ADD CONSTRAINT "shop_inventory_settings_counters_check" CHECK ("nextSkuNumber" >= 1 AND "nextPoNumber" >= 1);
ALTER TABLE "stock_levels"
  ADD CONSTRAINT "stock_levels_on_hand_check" CHECK ("onHand" BETWEEN -99999 AND 99999);
ALTER TABLE "stock_movements"
  ADD CONSTRAINT "stock_movements_kind_check" CHECK ("kind" IN ('RECEIVE_PO', 'MANUAL_RECEIVE', 'TICKET_USE', 'TICKET_RETURN', 'ADJUSTMENT', 'COUNT', 'IMPORT', 'SALE', 'SALE_RETURN', 'TRANSFER_OUT', 'TRANSFER_IN')),
  ADD CONSTRAINT "stock_movements_quantity_check" CHECK (
    "quantity" <> 0 AND "quantity" BETWEEN -99999 AND 99999
    AND ("kind" NOT IN ('RECEIVE_PO', 'MANUAL_RECEIVE', 'TICKET_RETURN', 'IMPORT', 'SALE_RETURN', 'TRANSFER_IN') OR "quantity" > 0)
    AND ("kind" NOT IN ('TICKET_USE', 'SALE', 'TRANSFER_OUT') OR "quantity" < 0)),
  ADD CONSTRAINT "stock_movements_cost_check" CHECK (("unitCostMinor" IS NULL OR "unitCostMinor" BETWEEN 0 AND 100000000)
    AND ("avgCostAfterMinor" IS NULL OR "avgCostAfterMinor" BETWEEN 0 AND 100000000)),
  ADD CONSTRAINT "stock_movements_reason_check" CHECK (
    ("kind" = 'ADJUSTMENT') = ("reason" IS NOT NULL)
    AND ("reason" IS NULL OR "reason" IN ('DAMAGED', 'LOST_STOLEN', 'RETURNED_TO_SUPPLIER', 'USED_IN_SHOP', 'FOUND', 'CORRECTION', 'OTHER'))),
  ADD CONSTRAINT "stock_movements_note_check" CHECK ("note" IS NULL OR char_length("note") <= 200),
  ADD CONSTRAINT "stock_movements_ticket_check" CHECK ("kind" NOT IN ('TICKET_USE', 'TICKET_RETURN') OR "ticketId" IS NOT NULL),
  ADD CONSTRAINT "stock_movements_po_check" CHECK ("kind" <> 'RECEIVE_PO' OR ("purchaseOrderId" IS NOT NULL AND "purchaseOrderLineId" IS NOT NULL AND "receiptId" IS NOT NULL)),
  ADD CONSTRAINT "stock_movements_count_check" CHECK ("kind" <> 'COUNT' OR "stockCountId" IS NOT NULL);
ALTER TABLE "stock_counts"
  ADD CONSTRAINT "stock_counts_scope_check" CHECK ("scope" IN ('ALL', 'CATEGORY', 'LOW', 'SELECTED')),
  ADD CONSTRAINT "stock_counts_status_check" CHECK ("status" IN ('OPEN', 'POSTED', 'CANCELLED')),
  ADD CONSTRAINT "stock_counts_number_check" CHECK ("number" >= 1),
  ADD CONSTRAINT "stock_counts_name_check" CHECK ("name" IS NULL OR char_length("name") BETWEEN 1 AND 80),
  ADD CONSTRAINT "stock_counts_posted_check" CHECK (("status" = 'POSTED') = ("postedAt" IS NOT NULL));
ALTER TABLE "stock_count_lines"
  ADD CONSTRAINT "stock_count_lines_counted_check" CHECK ("countedQty" IS NULL OR "countedQty" BETWEEN 0 AND 99999);
ALTER TABLE "suppliers"
  ADD CONSTRAINT "suppliers_name_check" CHECK (char_length("name") BETWEEN 1 AND 80),
  ADD CONSTRAINT "suppliers_lead_time_check" CHECK ("leadTimeDays" IS NULL OR "leadTimeDays" BETWEEN 0 AND 365),
  ADD CONSTRAINT "suppliers_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 1000);
ALTER TABLE "purchase_orders"
  ADD CONSTRAINT "purchase_orders_status_check" CHECK ("status" IN ('DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELLED')),
  ADD CONSTRAINT "purchase_orders_number_check" CHECK ("number" >= 1),
  ADD CONSTRAINT "purchase_orders_total_check" CHECK ("totalCostMinor" >= 0),
  ADD CONSTRAINT "purchase_orders_closed_short_check" CHECK (NOT "closedShort" OR "status" = 'RECEIVED'),
  ADD CONSTRAINT "purchase_orders_notes_check" CHECK (("supplierNote" IS NULL OR char_length("supplierNote") <= 1000) AND ("internalNote" IS NULL OR char_length("internalNote") <= 1000));
ALTER TABLE "purchase_order_lines"
  ADD CONSTRAINT "purchase_order_lines_qty_check" CHECK ("qtyOrdered" BETWEEN 1 AND 99999 AND "qtyReceived" BETWEEN 0 AND 999999),
  ADD CONSTRAINT "purchase_order_lines_cost_check" CHECK ("unitCostMinor" BETWEEN 0 AND 100000000 AND "lineTotalMinor" = "qtyOrdered"::bigint * "unitCostMinor"),
  ADD CONSTRAINT "purchase_order_lines_position_check" CHECK ("position" >= 0);
ALTER TABLE "purchase_order_receipts"
  ADD CONSTRAINT "purchase_order_receipts_number_check" CHECK ("number" >= 1),
  ADD CONSTRAINT "purchase_order_receipts_note_check" CHECK ("note" IS NULL OR char_length("note") <= 200);
ALTER TABLE "stock_idempotency_keys"
  ADD CONSTRAINT "stock_idempotency_keys_scope_check" CHECK ("scope" IN ('stock.adjust', 'stock.receive', 'product.create', 'po.receipt', 'po.from_low_stock')),
  ADD CONSTRAINT "stock_idempotency_keys_key_check" CHECK (char_length("key") BETWEEN 8 AND 128);

-- ---------- Row-Level Security (same tenant policy as every table) ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['product_categories', 'product_compatible_models', 'shop_inventory_settings', 'stock_levels',
                           'stock_movements', 'stock_counts', 'stock_count_lines', 'suppliers', 'purchase_orders',
                           'purchase_order_lines', 'purchase_order_receipts', 'stock_idempotency_keys']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id())', t || '_tenant', t);
  END LOOP;
END $$;

-- DEFAULT PRIVILEGES give the app role SELECT/INSERT/UPDATE/DELETE on new tables; restricted tables lose them first.
GRANT SELECT, INSERT, UPDATE, DELETE ON "product_categories", "product_compatible_models", "stock_count_lines",
  "purchase_order_lines", "stock_idempotency_keys" TO repairos_app;
REVOKE ALL ON "shop_inventory_settings", "stock_levels", "stock_movements", "stock_counts", "suppliers",
  "purchase_orders", "purchase_order_receipts" FROM repairos_app;
-- One row per shop, never deleted by the app.
GRANT SELECT, INSERT, UPDATE ON "shop_inventory_settings" TO repairos_app;
-- On-hand rows are kept for good (a level at 0 is still history); written only by applyStockMovements.
GRANT SELECT, INSERT, UPDATE ON "stock_levels" TO repairos_app;
-- The ledger and receipts are append-only (C2, C30): corrections are new movements.
GRANT SELECT, INSERT ON "stock_movements", "purchase_order_receipts" TO repairos_app;
-- Counts, suppliers and POs are cancelled/archived, never deleted (audit and PO numbers stay gapless).
GRANT SELECT, INSERT, UPDATE ON "stock_counts", "suppliers", "purchase_orders" TO repairos_app;
GRANT USAGE, SELECT ON SEQUENCE "stock_movements_seq_seq" TO repairos_app;

-- Belt and braces for the ledger: no UPDATE by anyone (the owner role included). DELETE stays possible only through
-- the shop's ON DELETE CASCADE (the app role has no DELETE grant).
CREATE OR REPLACE FUNCTION app_stock_movements_immutable() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'stock_movements is append-only' USING ERRCODE = '42501';
END $$;
CREATE TRIGGER stock_movements_no_update BEFORE UPDATE ON "stock_movements"
  FOR EACH ROW EXECUTE FUNCTION app_stock_movements_immutable();

-- ---------- Integrity check (SL2): Σ movements = on-hand ----------
-- Rows where the ledger and stock_levels disagree, for one shop or (p_shop_id NULL) every shop. SECURITY DEFINER so
-- the nightly worker can run it without a tenant context; it returns ids and numbers only.
CREATE OR REPLACE FUNCTION app_stock_integrity_check(p_shop_id text DEFAULT NULL)
  RETURNS TABLE ("shopId" text, "productId" text, "locationId" text, "onHand" integer, "ledger" bigint)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH sums AS (
    SELECT m."shopId", m."productId", m."locationId", sum(m."quantity")::bigint AS total
      FROM public.stock_movements m
     WHERE p_shop_id IS NULL OR m."shopId" = p_shop_id
     GROUP BY 1, 2, 3
  )
  SELECT coalesce(l."shopId", s."shopId"), coalesce(l."productId", s."productId"), coalesce(l."locationId", s."locationId"),
         coalesce(l."onHand", 0), coalesce(s.total, 0)
    FROM (SELECT * FROM public.stock_levels WHERE p_shop_id IS NULL OR "shopId" = p_shop_id) l
    FULL JOIN sums s ON s."shopId" = l."shopId" AND s."productId" = l."productId" AND s."locationId" = l."locationId"
   WHERE coalesce(l."onHand", 0) <> coalesce(s.total, 0)
$$;
REVOKE ALL ON FUNCTION app_stock_integrity_check(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_stock_integrity_check(text) TO repairos_app;

-- ---------- Shop defaults (call in the shop-creation transaction; idempotent) ----------
CREATE OR REPLACE FUNCTION app_ensure_inventory_defaults(p_shop_id text) RETURNS void
  LANGUAGE sql VOLATILE
  SET search_path = pg_catalog, public, pg_temp
AS $$
  INSERT INTO public.shop_inventory_settings ("id", "shopId", "updatedAt")
  VALUES (gen_random_uuid()::text, p_shop_id, now() AT TIME ZONE 'UTC')
  ON CONFLICT ("shopId") DO NOTHING
$$;
REVOKE ALL ON FUNCTION app_ensure_inventory_defaults(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_ensure_inventory_defaults(text) TO repairos_app;

-- Idempotency keys are purged with the ticket keys (same 10-minute floor).
CREATE OR REPLACE FUNCTION app_purge_ticket_idempotency_keys(p_older_than interval) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_n integer;
  v_m integer;
BEGIN
  DELETE FROM public.ticket_idempotency_keys
   WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - GREATEST(p_older_than, interval '10 minutes');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  DELETE FROM public.stock_idempotency_keys
   WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - GREATEST(p_older_than, interval '10 minutes');
  GET DIAGNOSTICS v_m = ROW_COUNT;
  RETURN v_n + v_m;
END
$$;
REVOKE ALL ON FUNCTION app_purge_ticket_idempotency_keys(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_purge_ticket_idempotency_keys(interval) TO repairos_app;

-- ---------- Data migration ----------
-- C19: Sprint 3 parts start untracked (no stock rows, no movements); new products default to tracked.
UPDATE "products" SET "trackStock" = false;
-- C36: the Sprint 3 single compatible device becomes "fits" row 0.
INSERT INTO "product_compatible_models" ("id", "shopId", "productId", "deviceType", "brand", "model", "modelKey", "position")
SELECT gen_random_uuid()::text, p."shopId", p."id", p."deviceType", p."brand", p."model", p."modelKey", 0
  FROM "products" p
 WHERE p."deviceType" IS NOT NULL;
-- One settings row per shop.
INSERT INTO "shop_inventory_settings" ("id", "shopId", "updatedAt")
SELECT gen_random_uuid()::text, s."id", now() AT TIME ZONE 'UTC' FROM "shops" s
ON CONFLICT ("shopId") DO NOTHING;
