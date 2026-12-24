-- Sprint 5: POS & money (docs/stories/sprint5-pos-and-money.md, docs/screens/sprint5.md). Eleven tenant tables, all with
-- shopId + RLS; invoices, invoice lines, payments, credit notes (refunds), cash movements and session notes are
-- immutable (column grants + BEFORE UPDATE triggers that bind the owner too). See packages/db/README.md "Sprint 5".

-- TicketEventType (§10.7): the receipt email event. Not used in this transaction.
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'invoice_emailed';

-- AlterTable
ALTER TABLE "messages" ADD COLUMN     "invoiceId" TEXT,
ADD COLUMN     "paymentId" TEXT,
ADD COLUMN     "refundId" TEXT;

-- AlterTable
ALTER TABLE "products" ADD COLUMN     "warrantyDays" INTEGER;

-- AlterTable
ALTER TABLE "stock_movements" ADD COLUMN     "invoiceId" TEXT,
ADD COLUMN     "invoiceLineId" TEXT,
ADD COLUMN     "refundId" TEXT;

-- AlterTable
ALTER TABLE "ticket_items" ADD COLUMN     "warrantyClaim" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "warrantyOfInvoiceLineId" TEXT,
ADD COLUMN     "warrantyOfTicketItemId" TEXT;

-- AlterTable
ALTER TABLE "tickets" ADD COLUMN     "balanceDueMinor" INTEGER,
ADD COLUMN     "depositMinor" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "invoiceId" TEXT,
ADD COLUMN     "paymentState" TEXT NOT NULL DEFAULT 'NONE';

-- CreateTable
CREATE TABLE "shop_sales_settings" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "invoicePrefix" TEXT NOT NULL DEFAULT 'INV-',
    "nextInvoiceNumber" INTEGER NOT NULL DEFAULT 1,
    "creditNotePrefix" TEXT NOT NULL DEFAULT 'CN-',
    "nextCreditNoteNumber" INTEGER NOT NULL DEFAULT 1,
    "otherPaymentMethods" JSONB NOT NULL DEFAULT '[]',
    "cashRoundingUnitMinor" INTEGER,
    "defaultOpeningFloatMinor" INTEGER NOT NULL DEFAULT 0,
    "cashVarianceNoteThresholdMinor" INTEGER NOT NULL DEFAULT 500,
    "emailReceiptByDefault" BOOLEAN NOT NULL DEFAULT true,
    "afterCheckoutPrint" TEXT NOT NULL DEFAULT 'THERMAL_80',
    "refundPolicyText" TEXT,
    "defaultProductWarrantyDays" INTEGER NOT NULL DEFAULT 90,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_sales_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "registers" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "locationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "registers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "register_sessions" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "registerId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "openedByUserId" TEXT NOT NULL,
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "openingFloatMinor" INTEGER NOT NULL,
    "openingDenominations" JSONB,
    "openingVarianceMinor" INTEGER,
    "businessDateOpened" DATE NOT NULL,
    "closedByUserId" TEXT,
    "closedAt" TIMESTAMP(3),
    "expectedCashMinor" INTEGER,
    "countedCashMinor" INTEGER,
    "closingDenominations" JSONB,
    "overShortMinor" INTEGER,
    "cardTerminalTotalMinor" INTEGER,
    "leftInDrawerMinor" INTEGER,
    "closeNote" TEXT,
    "countAttempts" JSONB NOT NULL DEFAULT '[]',
    "zReport" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,

    CONSTRAINT "register_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "register_session_notes" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "register_session_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cash_movements" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,
    "note" TEXT,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "businessDate" DATE NOT NULL,

    CONSTRAINT "cash_movements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoices" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "numberDisplay" TEXT NOT NULL,
    "customerId" TEXT,
    "billToName" TEXT,
    "billToAddress" TEXT,
    "billToEmail" TEXT,
    "buyerTaxId" TEXT,
    "note" TEXT,
    "currency" "CurrencyCode" NOT NULL,
    "pricesIncludeTax" BOOLEAN NOT NULL,
    "grossSubtotalMinor" INTEGER NOT NULL,
    "lineDiscountMinor" INTEGER NOT NULL,
    "orderDiscountMinor" INTEGER NOT NULL DEFAULT 0,
    "orderDiscountPercentBp" INTEGER,
    "orderDiscountReason" TEXT,
    "orderDiscountNote" TEXT,
    "subtotalMinor" INTEGER NOT NULL,
    "taxTotalMinor" INTEGER NOT NULL,
    "exemptNetMinor" INTEGER NOT NULL DEFAULT 0,
    "totalMinor" INTEGER NOT NULL,
    "depositsAppliedMinor" INTEGER NOT NULL DEFAULT 0,
    "sessionId" TEXT NOT NULL,
    "registerId" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdByUserId" TEXT NOT NULL,
    "termsVersionId" TEXT,
    "unpaidReason" TEXT,
    "unpaidNote" TEXT,
    "paidMinor" INTEGER NOT NULL DEFAULT 0,
    "creditedMinor" INTEGER NOT NULL DEFAULT 0,
    "refundedMinor" INTEGER NOT NULL DEFAULT 0,
    "balanceDueMinor" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'PAID',
    "voidedAt" TIMESTAMP(3),
    "voidedByUserId" TEXT,
    "voidReason" TEXT,
    "voidNote" TEXT,

    CONSTRAINT "invoices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "invoice_lines" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "invoiceId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "ticketId" TEXT,
    "ticketItemId" TEXT,
    "productId" TEXT,
    "serviceId" TEXT,
    "parentLineId" TEXT,
    "chargeMode" "PartChargeMode",
    "description" TEXT NOT NULL,
    "sku" TEXT,
    "quantity" INTEGER NOT NULL,
    "listUnitPriceMinor" INTEGER,
    "unitPriceMinor" INTEGER NOT NULL,
    "priceOverrideReason" TEXT,
    "lineDiscountMinor" INTEGER NOT NULL DEFAULT 0,
    "lineDiscountPercentBp" INTEGER,
    "lineDiscountReason" TEXT,
    "orderDiscountShareMinor" INTEGER NOT NULL DEFAULT 0,
    "discountMinor" INTEGER NOT NULL DEFAULT 0,
    "taxClass" "TaxClass" NOT NULL,
    "taxRateId" TEXT,
    "taxRateName" TEXT,
    "rateMilliPct" INTEGER NOT NULL,
    "grossMinor" INTEGER NOT NULL,
    "netMinor" INTEGER NOT NULL,
    "taxMinor" INTEGER NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "unitCostMinor" INTEGER,
    "warrantyDays" INTEGER,
    "warrantyEndsOn" DATE,
    "warrantyClaim" BOOLEAN NOT NULL DEFAULT false,
    "warrantyOfInvoiceLineId" TEXT,
    "technicianUserId" TEXT,
    "categoryId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "invoice_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "payments" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "invoiceId" TEXT,
    "ticketId" TEXT,
    "refundId" TEXT,
    "customerId" TEXT,
    "method" TEXT NOT NULL,
    "otherMethodId" TEXT,
    "methodLabel" TEXT NOT NULL,
    "amountMinor" INTEGER NOT NULL,
    "tenderedMinor" INTEGER,
    "changeMinor" INTEGER,
    "roundingMinor" INTEGER NOT NULL DEFAULT 0,
    "cardLast4" TEXT,
    "reference" TEXT,
    "sessionId" TEXT NOT NULL,
    "registerId" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refunds" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "number" INTEGER,
    "numberDisplay" TEXT,
    "invoiceId" TEXT,
    "ticketId" TEXT,
    "customerId" TEXT,
    "billToName" TEXT,
    "billToAddress" TEXT,
    "billToEmail" TEXT,
    "buyerTaxId" TEXT,
    "reason" TEXT NOT NULL,
    "note" TEXT,
    "netMinor" INTEGER NOT NULL,
    "taxMinor" INTEGER NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "paidOutMinor" INTEGER NOT NULL,
    "balanceReducedMinor" INTEGER NOT NULL DEFAULT 0,
    "sessionId" TEXT NOT NULL,
    "registerId" TEXT NOT NULL,
    "businessDate" DATE NOT NULL,
    "createdByUserId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "refund_lines" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "refundId" TEXT NOT NULL,
    "invoiceLineId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "netMinor" INTEGER NOT NULL,
    "taxMinor" INTEGER NOT NULL,
    "totalMinor" INTEGER NOT NULL,
    "taxRateName" TEXT,
    "rateMilliPct" INTEGER NOT NULL,
    "restockedQuantity" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refund_lines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sales_idempotency_keys" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "responseJson" JSONB,
    "resultId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sales_idempotency_keys_pkey" PRIMARY KEY ("id")
);


-- CreateIndex
CREATE UNIQUE INDEX "shop_sales_settings_shopId_key" ON "shop_sales_settings"("shopId");

-- CreateIndex
CREATE UNIQUE INDEX "registers_shopId_id_key" ON "registers"("shopId", "id");

-- CreateIndex
CREATE INDEX "register_sessions_shopId_openedAt_idx" ON "register_sessions"("shopId", "openedAt" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "register_sessions_shopId_id_key" ON "register_sessions"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "register_sessions_shopId_registerId_number_key" ON "register_sessions"("shopId", "registerId", "number");

-- CreateIndex
CREATE INDEX "register_session_notes_shopId_sessionId_idx" ON "register_session_notes"("shopId", "sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "register_session_notes_shopId_id_key" ON "register_session_notes"("shopId", "id");

-- CreateIndex
CREATE INDEX "cash_movements_shopId_sessionId_idx" ON "cash_movements"("shopId", "sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "cash_movements_shopId_id_key" ON "cash_movements"("shopId", "id");

-- CreateIndex
CREATE INDEX "invoices_shopId_issuedAt_idx" ON "invoices"("shopId", "issuedAt" DESC);

-- CreateIndex
CREATE INDEX "invoices_shopId_customerId_issuedAt_idx" ON "invoices"("shopId", "customerId", "issuedAt" DESC);

-- CreateIndex
CREATE INDEX "invoices_shopId_businessDate_idx" ON "invoices"("shopId", "businessDate");

-- CreateIndex
CREATE INDEX "invoices_shopId_sessionId_idx" ON "invoices"("shopId", "sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_shopId_id_key" ON "invoices"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "invoices_shopId_number_key" ON "invoices"("shopId", "number");

-- CreateIndex
CREATE INDEX "invoice_lines_shopId_invoiceId_position_idx" ON "invoice_lines"("shopId", "invoiceId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_lines_shopId_id_key" ON "invoice_lines"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "invoice_lines_invoiceId_position_key" ON "invoice_lines"("invoiceId", "position");

-- CreateIndex
CREATE INDEX "payments_shopId_invoiceId_idx" ON "payments"("shopId", "invoiceId");

-- CreateIndex
CREATE INDEX "payments_shopId_ticketId_idx" ON "payments"("shopId", "ticketId");

-- CreateIndex
CREATE INDEX "payments_shopId_sessionId_idx" ON "payments"("shopId", "sessionId");

-- CreateIndex
CREATE INDEX "payments_shopId_businessDate_method_idx" ON "payments"("shopId", "businessDate", "method");

-- CreateIndex
CREATE UNIQUE INDEX "payments_shopId_id_key" ON "payments"("shopId", "id");

-- CreateIndex
CREATE INDEX "refunds_shopId_invoiceId_idx" ON "refunds"("shopId", "invoiceId");

-- CreateIndex
CREATE INDEX "refunds_shopId_ticketId_idx" ON "refunds"("shopId", "ticketId");

-- CreateIndex
CREATE INDEX "refunds_shopId_sessionId_idx" ON "refunds"("shopId", "sessionId");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_shopId_id_key" ON "refunds"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "refunds_shopId_number_key" ON "refunds"("shopId", "number");

-- CreateIndex
CREATE INDEX "refund_lines_shopId_invoiceLineId_idx" ON "refund_lines"("shopId", "invoiceLineId");

-- CreateIndex
CREATE INDEX "refund_lines_shopId_refundId_idx" ON "refund_lines"("shopId", "refundId");

-- CreateIndex
CREATE UNIQUE INDEX "refund_lines_shopId_id_key" ON "refund_lines"("shopId", "id");

-- CreateIndex
CREATE INDEX "sales_idempotency_keys_createdAt_idx" ON "sales_idempotency_keys"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "sales_idempotency_keys_shopId_scope_key_key" ON "sales_idempotency_keys"("shopId", "scope", "key");


-- ---------- Indexes the Prisma schema cannot express ----------
-- ST2: active register names unique per shop, case-insensitively.
CREATE UNIQUE INDEX "registers_active_name_key" ON "registers" ("shopId", lower("name")) WHERE "archivedAt" IS NULL;
-- RG1.4: one OPEN session per register.
CREATE UNIQUE INDEX "register_sessions_one_open_key" ON "register_sessions" ("shopId", "registerId") WHERE "status" = 'OPEN';
-- Target of the (shopId, sessionId, registerId) FKs: a money row's register is its session's register.
CREATE UNIQUE INDEX "register_sessions_shopId_id_registerId_key" ON "register_sessions" ("shopId", "id", "registerId");
-- IN1 "Balance due" filter and the dashboard tile: WHERE "shopId" = $1 AND "balanceDueMinor" > 0.
CREATE INDEX "invoices_balance_due_idx" ON "invoices" ("shopId", "status") WHERE "balanceDueMinor" > 0;
CREATE INDEX "invoice_lines_shopId_ticketId_idx" ON "invoice_lines" ("shopId", "ticketId") WHERE "ticketId" IS NOT NULL;
CREATE INDEX "invoice_lines_shopId_productId_idx" ON "invoice_lines" ("shopId", "productId") WHERE "productId" IS NOT NULL;
CREATE INDEX "payments_shopId_customerId_idx" ON "payments" ("shopId", "customerId") WHERE "customerId" IS NOT NULL;
CREATE INDEX "refunds_shopId_customerId_idx" ON "refunds" ("shopId", "customerId") WHERE "customerId" IS NOT NULL;
CREATE INDEX "tickets_payment_state_idx" ON "tickets" ("shopId", "paymentState") WHERE "paymentState" <> 'NONE';
CREATE INDEX "stock_movements_shopId_invoiceId_idx" ON "stock_movements" ("shopId", "invoiceId") WHERE "invoiceId" IS NOT NULL;
CREATE INDEX "stock_movements_shopId_refundId_idx" ON "stock_movements" ("shopId", "refundId") WHERE "refundId" IS NOT NULL;
CREATE INDEX "messages_shopId_invoiceId_idx" ON "messages" ("shopId", "invoiceId") WHERE "invoiceId" IS NOT NULL;
CREATE INDEX "messages_shopId_refundId_idx" ON "messages" ("shopId", "refundId") WHERE "refundId" IS NOT NULL;
CREATE INDEX "messages_shopId_paymentId_idx" ON "messages" ("shopId", "paymentId") WHERE "paymentId" IS NOT NULL;

-- ---------- Foreign keys (composite: a row can only point at its own shop's rows; NO ACTION between tenant tables) ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shop_sales_settings', 'registers', 'register_sessions', 'register_session_notes', 'cash_movements',
                           'invoices', 'invoice_lines', 'payments', 'refunds', 'refund_lines', 'sales_idempotency_keys']
  LOOP
    EXECUTE format('ALTER TABLE %I ADD CONSTRAINT %I FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE', t, t || '_shopId_fkey');
  END LOOP;
END $$;
ALTER TABLE "registers" ADD CONSTRAINT "registers_shopId_locationId_fkey" FOREIGN KEY ("shopId", "locationId") REFERENCES "locations"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "register_sessions" ADD CONSTRAINT "register_sessions_shopId_registerId_fkey" FOREIGN KEY ("shopId", "registerId") REFERENCES "registers"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "register_session_notes" ADD CONSTRAINT "register_session_notes_shopId_sessionId_fkey" FOREIGN KEY ("shopId", "sessionId") REFERENCES "register_sessions"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "cash_movements" ADD CONSTRAINT "cash_movements_shopId_sessionId_fkey" FOREIGN KEY ("shopId", "sessionId") REFERENCES "register_sessions"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_shopId_customerId_fkey" FOREIGN KEY ("shopId", "customerId") REFERENCES "customers"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_shopId_sessionId_registerId_fkey" FOREIGN KEY ("shopId", "sessionId", "registerId") REFERENCES "register_sessions"("shopId", "id", "registerId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_shopId_termsVersionId_fkey" FOREIGN KEY ("shopId", "termsVersionId") REFERENCES "terms_versions"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_shopId_invoiceId_fkey" FOREIGN KEY ("shopId", "invoiceId") REFERENCES "invoices"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_shopId_productId_fkey" FOREIGN KEY ("shopId", "productId") REFERENCES "products"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_shopId_serviceId_fkey" FOREIGN KEY ("shopId", "serviceId") REFERENCES "services"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "invoice_lines" ADD CONSTRAINT "invoice_lines_shopId_parentLineId_fkey" FOREIGN KEY ("shopId", "parentLineId") REFERENCES "invoice_lines"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_shopId_invoiceId_fkey" FOREIGN KEY ("shopId", "invoiceId") REFERENCES "invoices"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_shopId_refundId_fkey" FOREIGN KEY ("shopId", "refundId") REFERENCES "refunds"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_shopId_customerId_fkey" FOREIGN KEY ("shopId", "customerId") REFERENCES "customers"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_shopId_sessionId_registerId_fkey" FOREIGN KEY ("shopId", "sessionId", "registerId") REFERENCES "register_sessions"("shopId", "id", "registerId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_shopId_invoiceId_fkey" FOREIGN KEY ("shopId", "invoiceId") REFERENCES "invoices"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_shopId_customerId_fkey" FOREIGN KEY ("shopId", "customerId") REFERENCES "customers"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_shopId_sessionId_registerId_fkey" FOREIGN KEY ("shopId", "sessionId", "registerId") REFERENCES "register_sessions"("shopId", "id", "registerId") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "refund_lines" ADD CONSTRAINT "refund_lines_shopId_refundId_fkey" FOREIGN KEY ("shopId", "refundId") REFERENCES "refunds"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "refund_lines" ADD CONSTRAINT "refund_lines_shopId_invoiceLineId_fkey" FOREIGN KEY ("shopId", "invoiceLineId") REFERENCES "invoice_lines"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_shopId_invoiceId_fkey" FOREIGN KEY ("shopId", "invoiceId") REFERENCES "invoices"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
-- DEFERRABLE: the checkout/refund write their SALE / SALE_RETURN movements (products 4f, levels 4g) BEFORE they take the
-- document number (6c, last) and insert the invoice/credit note, so the reference is checked at commit.
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_invoiceId_fkey" FOREIGN KEY ("shopId", "invoiceId") REFERENCES "invoices"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_shopId_refundId_fkey" FOREIGN KEY ("shopId", "refundId") REFERENCES "refunds"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE DEFERRABLE INITIALLY DEFERRED;
ALTER TABLE "messages" ADD CONSTRAINT "messages_shopId_invoiceId_fkey" FOREIGN KEY ("shopId", "invoiceId") REFERENCES "invoices"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_shopId_refundId_fkey" FOREIGN KEY ("shopId", "refundId") REFERENCES "refunds"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "messages" ADD CONSTRAINT "messages_shopId_paymentId_fkey" FOREIGN KEY ("shopId", "paymentId") REFERENCES "payments"("shopId", "id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- ---------- CHECKs (text + CHECK for kinds/statuses: leakproof under RLS) ----------
ALTER TABLE "products"
  ADD CONSTRAINT "products_warranty_days_check" CHECK ("warrantyDays" IS NULL OR "warrantyDays" BETWEEN 0 AND 730);
ALTER TABLE "ticket_items"
  ADD CONSTRAINT "ticket_items_warranty_claim_check" CHECK (NOT "warrantyClaim" OR "warrantyOfInvoiceLineId" IS NOT NULL OR "warrantyOfTicketItemId" IS NOT NULL);
ALTER TABLE "tickets"
  ADD CONSTRAINT "tickets_payment_state_check" CHECK ("paymentState" IN ('NONE', 'DEPOSIT', 'PAID', 'BALANCE_DUE', 'REFUNDED')),
  ADD CONSTRAINT "tickets_payment_amounts_check" CHECK ("depositMinor" >= 0 AND ("balanceDueMinor" IS NULL OR "balanceDueMinor" >= 0));
ALTER TABLE "stock_movements"
  ADD CONSTRAINT "stock_movements_sale_check" CHECK ("kind" NOT IN ('SALE', 'SALE_RETURN') OR ("invoiceId" IS NOT NULL AND "invoiceLineId" IS NOT NULL));
ALTER TABLE "messages" DROP CONSTRAINT "messages_trigger_chk";
ALTER TABLE "messages"
  ADD CONSTRAINT "messages_trigger_chk" CHECK ("trigger" IS NULL OR "trigger" IN ('STATUS', 'QUOTE', 'MANUAL', 'KEYWORD_REPLY', 'INVOICE', 'CREDIT_NOTE', 'DEPOSIT_RECEIPT', 'PAYMENT_RECEIPT')),
  ADD CONSTRAINT "messages_receipt_chk" CHECK (
    ("trigger" IS NULL OR "trigger" NOT IN ('INVOICE', 'CREDIT_NOTE', 'DEPOSIT_RECEIPT', 'PAYMENT_RECEIPT'))
    OR ("channel" = 'EMAIL' AND (("trigger" = 'INVOICE' AND "invoiceId" IS NOT NULL)
                                 OR ("trigger" = 'CREDIT_NOTE' AND "refundId" IS NOT NULL)
                                 OR ("trigger" IN ('DEPOSIT_RECEIPT', 'PAYMENT_RECEIPT') AND "paymentId" IS NOT NULL))));
ALTER TABLE "shop_sales_settings"
  ADD CONSTRAINT "shop_sales_settings_prefix_check" CHECK ("invoicePrefix" ~ '^[A-Z0-9-]{0,6}$' AND "creditNotePrefix" ~ '^[A-Z0-9-]{0,6}$'),
  ADD CONSTRAINT "shop_sales_settings_counters_check" CHECK ("nextInvoiceNumber" BETWEEN 1 AND 999999999 AND "nextCreditNoteNumber" BETWEEN 1 AND 999999999),
  ADD CONSTRAINT "shop_sales_settings_methods_check" CHECK (jsonb_typeof("otherPaymentMethods") = 'array' AND jsonb_array_length("otherPaymentMethods") <= 8),
  ADD CONSTRAINT "shop_sales_settings_rounding_check" CHECK ("cashRoundingUnitMinor" IS NULL OR "cashRoundingUnitMinor" IN (5, 500, 1000)),
  ADD CONSTRAINT "shop_sales_settings_amounts_check" CHECK ("defaultOpeningFloatMinor" BETWEEN 0 AND 10000000 AND "cashVarianceNoteThresholdMinor" BETWEEN 0 AND 10000000),
  ADD CONSTRAINT "shop_sales_settings_print_check" CHECK ("afterCheckoutPrint" IN ('NONE', 'THERMAL_80', 'FULL_PAGE')),
  ADD CONSTRAINT "shop_sales_settings_policy_check" CHECK ("refundPolicyText" IS NULL OR char_length("refundPolicyText") <= 500),
  ADD CONSTRAINT "shop_sales_settings_warranty_check" CHECK ("defaultProductWarrantyDays" BETWEEN 0 AND 730);
ALTER TABLE "registers"
  ADD CONSTRAINT "registers_name_check" CHECK (char_length("name") BETWEEN 1 AND 40);
ALTER TABLE "register_sessions"
  ADD CONSTRAINT "register_sessions_status_check" CHECK ("status" IN ('OPEN', 'CLOSED')),
  ADD CONSTRAINT "register_sessions_number_check" CHECK ("number" >= 1),
  ADD CONSTRAINT "register_sessions_float_check" CHECK ("openingFloatMinor" BETWEEN 0 AND 10000000),
  ADD CONSTRAINT "register_sessions_attempts_check" CHECK (jsonb_typeof("countAttempts") = 'array' AND jsonb_array_length("countAttempts") <= 20),
  ADD CONSTRAINT "register_sessions_closed_check" CHECK (
    CASE WHEN "status" = 'CLOSED'
      THEN "closedAt" IS NOT NULL AND "closedByUserId" IS NOT NULL AND "expectedCashMinor" IS NOT NULL
           AND "countedCashMinor" IS NOT NULL AND "overShortMinor" IS NOT NULL AND "leftInDrawerMinor" IS NOT NULL
           AND "zReport" IS NOT NULL AND "overShortMinor" = "countedCashMinor" - "expectedCashMinor"
      ELSE "closedAt" IS NULL AND "closedByUserId" IS NULL AND "expectedCashMinor" IS NULL AND "countedCashMinor" IS NULL
           AND "overShortMinor" IS NULL AND "leftInDrawerMinor" IS NULL AND "zReport" IS NULL AND "closeNote" IS NULL
           AND "closingDenominations" IS NULL AND "cardTerminalTotalMinor" IS NULL
    END),
  ADD CONSTRAINT "register_sessions_counted_check" CHECK (("countedCashMinor" IS NULL OR "countedCashMinor" BETWEEN 0 AND 100000000)
    AND ("leftInDrawerMinor" IS NULL OR "leftInDrawerMinor" BETWEEN 0 AND "countedCashMinor")
    AND ("cardTerminalTotalMinor" IS NULL OR "cardTerminalTotalMinor" >= 0)),
  ADD CONSTRAINT "register_sessions_note_check" CHECK ("closeNote" IS NULL OR char_length("closeNote") BETWEEN 3 AND 300);
ALTER TABLE "register_session_notes"
  ADD CONSTRAINT "register_session_notes_body_check" CHECK (char_length("body") BETWEEN 3 AND 300);
ALTER TABLE "cash_movements"
  ADD CONSTRAINT "cash_movements_kind_check" CHECK (
    ("kind" = 'PAY_IN' AND "reason" IN ('CHANGE_FROM_BANK', 'FLOAT_TOP_UP', 'OTHER'))
    OR ("kind" = 'PAY_OUT' AND "reason" IN ('BANK_DEPOSIT', 'SUPPLIER_PAID', 'SHOP_EXPENSE', 'OWNER_WITHDRAWAL', 'OTHER'))),
  ADD CONSTRAINT "cash_movements_amount_check" CHECK ("amountMinor" BETWEEN 1 AND 100000000),
  ADD CONSTRAINT "cash_movements_note_check" CHECK (("note" IS NULL OR char_length("note") BETWEEN 3 AND 200) AND ("reason" <> 'OTHER' OR "note" IS NOT NULL));
ALTER TABLE "invoices"
  ADD CONSTRAINT "invoices_number_check" CHECK ("number" >= 1),
  ADD CONSTRAINT "invoices_status_check" CHECK ("status" IN ('PAID', 'PARTIALLY_PAID', 'UNPAID', 'PARTIALLY_REFUNDED', 'REFUNDED', 'VOID')),
  ADD CONSTRAINT "invoices_amounts_check" CHECK ("grossSubtotalMinor" >= 0 AND "lineDiscountMinor" >= 0 AND "orderDiscountMinor" >= 0
    AND "subtotalMinor" >= 0 AND "taxTotalMinor" >= 0 AND "exemptNetMinor" >= 0 AND "totalMinor" BETWEEN 0 AND 1000000000
    AND "depositsAppliedMinor" >= 0 AND "creditedMinor" >= 0 AND "refundedMinor" >= 0 AND "balanceDueMinor" >= 0),
  ADD CONSTRAINT "invoices_order_discount_check" CHECK (("orderDiscountMinor" = 0) = ("orderDiscountReason" IS NULL)
    AND ("orderDiscountPercentBp" IS NULL OR "orderDiscountPercentBp" BETWEEN 1 AND 10000)
    AND ("orderDiscountReason" IS NULL OR "orderDiscountReason" IN ('PRICE_MATCH', 'GOODWILL', 'REPEAT_CUSTOMER', 'BUNDLE', 'MISTAKE', 'OTHER'))),
  ADD CONSTRAINT "invoices_unpaid_check" CHECK ("unpaidReason" IS NULL OR "unpaidReason" IN ('BUSINESS_ACCOUNT', 'PAY_NEXT_VISIT', 'PAYMENT_LINK_SENT', 'OTHER')),
  ADD CONSTRAINT "invoices_void_check" CHECK (
    ("voidedAt" IS NULL) = ("voidReason" IS NULL) AND ("voidedAt" IS NULL) = ("voidedByUserId" IS NULL)
    AND ("voidReason" IS NULL OR "voidReason" IN ('WRONG_ITEMS', 'WRONG_PRICE', 'WRONG_CUSTOMER', 'CARD_DECLINED', 'CUSTOMER_CHANGED_MIND', 'OTHER'))
    AND ("voidNote" IS NULL OR "voidedAt" IS NOT NULL)
    AND (("status" = 'VOID') = ("voidedAt" IS NOT NULL))),
  ADD CONSTRAINT "invoices_text_check" CHECK (("note" IS NULL OR char_length("note") <= 300) AND ("buyerTaxId" IS NULL OR char_length("buyerTaxId") <= 30)
    AND ("unpaidNote" IS NULL OR char_length("unpaidNote") <= 300) AND ("voidNote" IS NULL OR char_length("voidNote") <= 300)
    AND char_length("numberDisplay") BETWEEN 1 AND 20);
ALTER TABLE "invoice_lines"
  ADD CONSTRAINT "invoice_lines_kind_check" CHECK ("kind" IN ('SERVICE', 'PART', 'ACCESSORY', 'CUSTOM')),
  ADD CONSTRAINT "invoice_lines_quantity_check" CHECK ("quantity" BETWEEN 1 AND 999 AND "position" >= 0),
  ADD CONSTRAINT "invoice_lines_amounts_check" CHECK ("unitPriceMinor" >= 0 AND "lineDiscountMinor" >= 0 AND "orderDiscountShareMinor" >= 0
    AND "discountMinor" = "lineDiscountMinor" + "orderDiscountShareMinor" AND "grossMinor" >= 0 AND "netMinor" >= 0 AND "taxMinor" >= 0
    AND "totalMinor" >= 0 AND "rateMilliPct" BETWEEN 0 AND 100000 AND ("unitCostMinor" IS NULL OR "unitCostMinor" >= 0)),
  ADD CONSTRAINT "invoice_lines_warranty_check" CHECK (("warrantyDays" IS NULL OR "warrantyDays" BETWEEN 0 AND 730)
    AND ("warrantyEndsOn" IS NULL OR ("warrantyDays" IS NOT NULL AND "warrantyDays" > 0))),
  ADD CONSTRAINT "invoice_lines_reason_check" CHECK (("priceOverrideReason" IS NULL OR "priceOverrideReason" IN ('PRICE_MATCH', 'GOODWILL', 'REPEAT_CUSTOMER', 'BUNDLE', 'MISTAKE', 'OTHER', 'WARRANTY'))
    AND ("lineDiscountReason" IS NULL OR "lineDiscountReason" IN ('PRICE_MATCH', 'GOODWILL', 'REPEAT_CUSTOMER', 'BUNDLE', 'MISTAKE', 'OTHER', 'WARRANTY'))
    AND ("lineDiscountPercentBp" IS NULL OR "lineDiscountPercentBp" BETWEEN 1 AND 10000)),
  ADD CONSTRAINT "invoice_lines_description_check" CHECK (char_length("description") BETWEEN 1 AND 200);
ALTER TABLE "payments"
  ADD CONSTRAINT "payments_kind_check" CHECK ("kind" IN ('SALE', 'DEPOSIT', 'DEPOSIT_RETURN', 'REFUND')),
  ADD CONSTRAINT "payments_method_check" CHECK ("method" IN ('CASH', 'CARD', 'OTHER') AND (("method" = 'OTHER') = ("otherMethodId" IS NOT NULL))),
  ADD CONSTRAINT "payments_sign_check" CHECK (
    ("kind" IN ('SALE', 'DEPOSIT') AND "amountMinor" BETWEEN 1 AND 1000000000)
    OR ("kind" IN ('DEPOSIT_RETURN', 'REFUND') AND "amountMinor" BETWEEN -1000000000 AND -1)),
  ADD CONSTRAINT "payments_refs_check" CHECK (CASE "kind"
    WHEN 'SALE' THEN "invoiceId" IS NOT NULL AND "ticketId" IS NULL AND "refundId" IS NULL
    WHEN 'DEPOSIT' THEN "ticketId" IS NOT NULL AND "invoiceId" IS NULL AND "refundId" IS NULL
    WHEN 'DEPOSIT_RETURN' THEN "ticketId" IS NOT NULL
    WHEN 'REFUND' THEN "invoiceId" IS NOT NULL AND "refundId" IS NOT NULL AND "ticketId" IS NULL
    ELSE false END),
  -- Drawer effect of a cash row = amountMinor + roundingMinor = tendered − change for money in (PY1.2, PY2).
  ADD CONSTRAINT "payments_cash_check" CHECK (CASE
    WHEN "method" <> 'CASH' THEN "tenderedMinor" IS NULL AND "changeMinor" IS NULL AND "roundingMinor" = 0
    WHEN "amountMinor" > 0 THEN "tenderedMinor" IS NOT NULL AND "changeMinor" IS NOT NULL AND "changeMinor" >= 0
      AND "tenderedMinor" - "changeMinor" = "amountMinor" + "roundingMinor"
    ELSE "tenderedMinor" IS NULL AND "changeMinor" IS NULL AND "roundingMinor" = 0 END),
  ADD CONSTRAINT "payments_rounding_check" CHECK ("roundingMinor" = 0 OR ("kind" = 'SALE' AND "roundingMinor" BETWEEN -999 AND 999)),
  ADD CONSTRAINT "payments_card_check" CHECK ("cardLast4" IS NULL OR ("method" = 'CARD' AND "cardLast4" ~ '^[0-9]{4}$')),
  -- E15: never a card number in the database (12+ digits, optionally grouped by spaces or dashes).
  ADD CONSTRAINT "payments_reference_check" CHECK ("reference" IS NULL OR (char_length("reference") BETWEEN 1 AND 40 AND "reference" !~ '[0-9]([ -]?[0-9]){11,}')),
  ADD CONSTRAINT "payments_label_check" CHECK (char_length("methodLabel") BETWEEN 1 AND 30);
ALTER TABLE "refunds"
  ADD CONSTRAINT "refunds_kind_check" CHECK (CASE "kind"
    WHEN 'INVOICE' THEN "number" IS NOT NULL AND "numberDisplay" IS NOT NULL AND "invoiceId" IS NOT NULL
      AND "netMinor" + "taxMinor" = "totalMinor" AND "totalMinor" = "paidOutMinor" + "balanceReducedMinor"
    WHEN 'DEPOSIT' THEN "number" IS NULL AND "numberDisplay" IS NULL AND "invoiceId" IS NULL AND "ticketId" IS NOT NULL
      AND "netMinor" = 0 AND "taxMinor" = 0 AND "totalMinor" = 0 AND "balanceReducedMinor" = 0 AND "paidOutMinor" > 0
    ELSE false END),
  ADD CONSTRAINT "refunds_number_check" CHECK ("number" IS NULL OR "number" >= 1),
  ADD CONSTRAINT "refunds_amounts_check" CHECK ("netMinor" >= 0 AND "taxMinor" >= 0 AND "totalMinor" >= 0 AND "paidOutMinor" >= 0 AND "balanceReducedMinor" >= 0),
  ADD CONSTRAINT "refunds_reason_check" CHECK ("reason" IN ('FAULTY', 'CHANGED_MIND', 'NOT_AS_DESCRIBED', 'REPAIR_NOT_SATISFACTORY', 'PRICE_ADJUSTMENT', 'OTHER')),
  ADD CONSTRAINT "refunds_note_check" CHECK (("note" IS NULL OR char_length("note") <= 300) AND ("buyerTaxId" IS NULL OR char_length("buyerTaxId") <= 30));
ALTER TABLE "refund_lines"
  ADD CONSTRAINT "refund_lines_amounts_check" CHECK ("quantity" BETWEEN 0 AND 999 AND "netMinor" >= 0 AND "taxMinor" >= 0
    AND "netMinor" + "taxMinor" = "totalMinor" AND "restockedQuantity" BETWEEN 0 AND "quantity" AND "rateMilliPct" BETWEEN 0 AND 100000);
ALTER TABLE "sales_idempotency_keys"
  ADD CONSTRAINT "sales_idempotency_keys_scope_check" CHECK ("scope" IN ('register.open', 'register.cash_movement', 'register.close', 'sales.checkout',
    'sales.deposit', 'sales.payment', 'sales.void', 'sales.refund', 'sales.deposit_refund', 'ticket.cancel_deposit', 'ticket.collect_unpaid')),
  ADD CONSTRAINT "sales_idempotency_keys_key_check" CHECK (char_length("key") BETWEEN 8 AND 128),
  ADD CONSTRAINT "sales_idempotency_keys_hash_check" CHECK ("requestHash" ~ '^[0-9a-f]{64}$');

-- ---------- Row-Level Security (same tenant policy as every table) ----------
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['shop_sales_settings', 'registers', 'register_sessions', 'register_session_notes', 'cash_movements',
                           'invoices', 'invoice_lines', 'payments', 'refunds', 'refund_lines', 'sales_idempotency_keys']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id())', t || '_tenant', t);
  END LOOP;
END $$;

-- ---------- Grants: money records are immutable (CLAUDE.md rule 4) ----------
-- DEFAULT PRIVILEGES give the app role SELECT/INSERT/UPDATE/DELETE on new tables; every Sprint 5 table loses them first.
REVOKE ALL ON "shop_sales_settings", "registers", "register_sessions", "register_session_notes", "cash_movements", "invoices",
  "invoice_lines", "payments", "refunds", "refund_lines", "sales_idempotency_keys" FROM repairos_app;
-- Settings (one row per shop) and registers (archived, never deleted).
GRANT SELECT, INSERT, UPDATE ON "shop_sales_settings", "registers" TO repairos_app;
-- Idempotency keys: the first request stores its response; purged by app_purge_ticket_idempotency_keys (DEFINER).
GRANT SELECT, INSERT, UPDATE ON "sales_idempotency_keys" TO repairos_app;
-- Append-only (no UPDATE grant, and a trigger refuses UPDATE for the owner too).
GRANT SELECT, INSERT ON "register_session_notes", "cash_movements", "invoice_lines", "refund_lines", "payments", "refunds" TO repairos_app;
-- Sessions: the opening columns are never updatable; the close columns, count attempts and version are (guard trigger).
GRANT SELECT, INSERT ON "register_sessions" TO repairos_app;
GRANT UPDATE ("status", "closedByUserId", "closedAt", "expectedCashMinor", "countedCashMinor", "closingDenominations", "overShortMinor",
  "cardTerminalTotalMinor", "leftInDrawerMinor", "closeNote", "countAttempts", "zReport", "version") ON "register_sessions" TO repairos_app;
-- Invoices: only the cached balance columns (recomputed by the trigger whatever is written) and the set-once void columns.
GRANT SELECT, INSERT ON "invoices" TO repairos_app;
GRANT UPDATE ("paidMinor", "creditedMinor", "refundedMinor", "balanceDueMinor", "status", "voidedAt", "voidedByUserId", "voidReason",
  "voidNote") ON "invoices" TO repairos_app;

-- ---------- Immutability triggers (belt and braces: they bind the owner role too) ----------
CREATE OR REPLACE FUNCTION app_sales_append_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END $$;
CREATE TRIGGER register_session_notes_no_update BEFORE UPDATE ON "register_session_notes" FOR EACH ROW EXECUTE FUNCTION app_sales_append_only();
CREATE TRIGGER cash_movements_no_update BEFORE UPDATE ON "cash_movements" FOR EACH ROW EXECUTE FUNCTION app_sales_append_only();
CREATE TRIGGER invoice_lines_no_update BEFORE UPDATE ON "invoice_lines" FOR EACH ROW EXECUTE FUNCTION app_sales_append_only();
CREATE TRIGGER refund_lines_no_update BEFORE UPDATE ON "refund_lines" FOR EACH ROW EXECUTE FUNCTION app_sales_append_only();

-- Payments and credit notes: the only change ever allowed is unlinking the erased customer (R4), inside
-- app_erase_customer_sales, which sets the transaction-local GUC app.erasing_customer to that customer's id.
CREATE OR REPLACE FUNCTION app_sales_unlink_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF (to_jsonb(NEW) - 'customerId') IS DISTINCT FROM (to_jsonb(OLD) - 'customerId')
     OR NEW."customerId" IS NOT NULL
     OR OLD."customerId" IS DISTINCT FROM nullif(current_setting('app.erasing_customer', true), '') THEN
    RAISE EXCEPTION '% is immutable', TG_TABLE_NAME USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payments_immutable BEFORE UPDATE ON "payments" FOR EACH ROW EXECUTE FUNCTION app_sales_unlink_only();
CREATE TRIGGER refunds_immutable BEFORE UPDATE ON "refunds" FOR EACH ROW EXECUTE FUNCTION app_sales_unlink_only();

-- E21: the invoice's cached columns from its immutable rows. Mirrors contracts `invoiceBalance` (a test keeps them equal):
--   paid = Σ SALE + deposits applied + Σ DEPOSIT_RETURN on the invoice; refunded = −Σ REFUND; credited = Σ credit notes;
--   balance = max(0, total − credited − (paid − refunded)), 0 when void; status VOID > REFUNDED > PARTIALLY_REFUNDED >
--   UNPAID / PARTIALLY_PAID > PAID. SECURITY INVOKER: under RLS it only sees the current shop's rows.
CREATE OR REPLACE FUNCTION app_invoice_compute(p_shop_id text, p_invoice_id text, p_total integer, p_deposits_applied integer, p_voided boolean)
  RETURNS TABLE ("paidMinor" integer, "creditedMinor" integer, "refundedMinor" integer, "balanceDueMinor" integer, "status" text)
  LANGUAGE sql STABLE
  SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH p AS (
    SELECT coalesce(sum(CASE WHEN "kind" IN ('SALE', 'DEPOSIT_RETURN') THEN "amountMinor" ELSE 0 END), 0)::integer AS paid_rows,
           coalesce(sum(CASE WHEN "kind" = 'REFUND' THEN -"amountMinor" ELSE 0 END), 0)::integer AS refunded
      FROM public.payments WHERE "shopId" = p_shop_id AND "invoiceId" = p_invoice_id
  ), c AS (
    SELECT coalesce(sum("totalMinor"), 0)::integer AS credited
      FROM public.refunds WHERE "shopId" = p_shop_id AND "invoiceId" = p_invoice_id AND "kind" = 'INVOICE'
  ), v AS (
    SELECT p.paid_rows + p_deposits_applied AS paid, p.refunded, c.credited,
           CASE WHEN p_voided THEN 0 ELSE greatest(0, p_total - c.credited - (p.paid_rows + p_deposits_applied - p.refunded)) END AS balance
      FROM p, c
  )
  SELECT v.paid, v.credited, v.refunded, v.balance,
         CASE WHEN p_voided THEN 'VOID'
              WHEN p_total > 0 AND v.credited >= p_total THEN 'REFUNDED'
              WHEN v.credited > 0 THEN 'PARTIALLY_REFUNDED'
              WHEN v.balance > 0 AND v.paid > 0 THEN 'PARTIALLY_PAID'
              WHEN v.balance > 0 THEN 'UNPAID'
              ELSE 'PAID' END
    FROM v
$$;
REVOKE ALL ON FUNCTION app_invoice_compute(text, text, integer, integer, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_invoice_compute(text, text, integer, integer, boolean) TO repairos_app;

-- Invoices: every column but the cached and void ones is immutable; void columns are set once; customerId may only be
-- unlinked by erase. The cached columns are ALWAYS recomputed here, so `UPDATE … SET "status" = "status"` (what
-- recomputeInvoiceBalance runs) refreshes them and no caller can write a wrong balance.
CREATE OR REPLACE FUNCTION app_invoices_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  c record;
  v_mutable text[] := ARRAY['paidMinor', 'creditedMinor', 'refundedMinor', 'balanceDueMinor', 'status', 'voidedAt', 'voidedByUserId',
                            'voidReason', 'voidNote', 'customerId'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - v_mutable) IS DISTINCT FROM (to_jsonb(OLD) - v_mutable) THEN
      RAISE EXCEPTION 'invoices are immutable' USING ERRCODE = '42501';
    END IF;
    IF NEW."customerId" IS DISTINCT FROM OLD."customerId"
       AND (NEW."customerId" IS NOT NULL OR OLD."customerId" IS DISTINCT FROM nullif(current_setting('app.erasing_customer', true), '')) THEN
      RAISE EXCEPTION 'invoices are immutable' USING ERRCODE = '42501';
    END IF;
    IF OLD."voidedAt" IS NOT NULL AND (NEW."voidedAt", NEW."voidedByUserId", NEW."voidReason", NEW."voidNote")
         IS DISTINCT FROM (OLD."voidedAt", OLD."voidedByUserId", OLD."voidReason", OLD."voidNote") THEN
      RAISE EXCEPTION 'an invoice void is set once' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT * INTO c FROM public.app_invoice_compute(NEW."shopId", NEW."id", NEW."totalMinor", NEW."depositsAppliedMinor", NEW."voidedAt" IS NOT NULL);
  NEW."paidMinor" := c."paidMinor";
  NEW."creditedMinor" := c."creditedMinor";
  NEW."refundedMinor" := c."refundedMinor";
  NEW."balanceDueMinor" := c."balanceDueMinor";
  NEW."status" := c."status";
  RETURN NEW;
END $$;
CREATE TRIGGER invoices_guard BEFORE INSERT OR UPDATE ON "invoices" FOR EACH ROW EXECUTE FUNCTION app_invoices_guard();

-- Register sessions (RG3.5, E12, E13): opening columns immutable; while OPEN only count attempts (append) and version
-- change, or the one-time OPEN → CLOSED with its close columns (the CHECK requires them); a CLOSED session never changes.
CREATE OR REPLACE FUNCTION app_register_sessions_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_old_n integer := jsonb_array_length(OLD."countAttempts");
BEGIN
  IF OLD."status" = 'CLOSED' THEN
    RAISE EXCEPTION 'a closed register session cannot change' USING ERRCODE = '42501';
  END IF;
  IF (NEW."id", NEW."shopId", NEW."registerId", NEW."number", NEW."openedByUserId", NEW."openedAt", NEW."openingFloatMinor",
      NEW."openingDenominations", NEW."openingVarianceMinor", NEW."businessDateOpened")
     IS DISTINCT FROM (OLD."id", OLD."shopId", OLD."registerId", OLD."number", OLD."openedByUserId", OLD."openedAt", OLD."openingFloatMinor",
      OLD."openingDenominations", OLD."openingVarianceMinor", OLD."businessDateOpened") THEN
    RAISE EXCEPTION 'register session opening details are immutable' USING ERRCODE = '42501';
  END IF;
  IF jsonb_array_length(NEW."countAttempts") < v_old_n
     OR coalesce((SELECT jsonb_agg(e ORDER BY i) FROM jsonb_array_elements(NEW."countAttempts") WITH ORDINALITY AS t(e, i) WHERE i <= v_old_n), '[]'::jsonb)
        IS DISTINCT FROM OLD."countAttempts" THEN
    RAISE EXCEPTION 'register session count attempts are append-only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER register_sessions_guard BEFORE UPDATE ON "register_sessions" FOR EACH ROW EXECUTE FUNCTION app_register_sessions_guard();

-- Gapless numbers (E1, E17): the counters never go down (ST1.1 "can only be raised").
CREATE OR REPLACE FUNCTION app_shop_sales_settings_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF NEW."nextInvoiceNumber" < OLD."nextInvoiceNumber" OR NEW."nextCreditNoteNumber" < OLD."nextCreditNoteNumber" THEN
    RAISE EXCEPTION 'INVOICE_NUMBER_TOO_LOW' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER shop_sales_settings_guard BEFORE UPDATE ON "shop_sales_settings" FOR EACH ROW EXECUTE FUNCTION app_shop_sales_settings_guard();

-- ---------- Ticket payment state (§5.4.6; no version bump, like the Sprint 2 customer counters) ----------
-- For each ticket: the active invoice = newest non-void invoice with a line of the ticket; net deposits = Σ DEPOSIT +
-- Σ DEPOSIT_RETURN with the ticketId; state as contracts `ticketPaymentState`. Call while holding the tickets' row
-- locks (level 4), after the money rows of the transaction are written. SECURITY INVOKER (RLS applies).
CREATE OR REPLACE FUNCTION app_recompute_ticket_payment(p_ticket_ids text[]) RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE v_n integer;
BEGIN
  WITH x AS (
    SELECT t."id",
           inv."id" AS invoice_id, inv."status" AS invoice_status, inv."balanceDueMinor" AS invoice_balance,
           coalesce((SELECT sum(p."amountMinor") FROM public.payments p
                      WHERE p."shopId" = t."shopId" AND p."ticketId" = t."id" AND p."kind" IN ('DEPOSIT', 'DEPOSIT_RETURN')), 0)::integer AS deposits
      FROM public.tickets t
      LEFT JOIN LATERAL (
        SELECT i."id", i."status", i."balanceDueMinor" FROM public.invoices i
         WHERE i."shopId" = t."shopId" AND i."voidedAt" IS NULL
           AND EXISTS (SELECT 1 FROM public.invoice_lines l WHERE l."shopId" = i."shopId" AND l."invoiceId" = i."id" AND l."ticketId" = t."id")
         ORDER BY i."issuedAt" DESC, i."id" DESC LIMIT 1
      ) inv ON true
     WHERE t."id" = ANY(p_ticket_ids) AND t."shopId" = public.app_current_shop_id()
  )
  UPDATE public.tickets t
     SET "invoiceId" = x.invoice_id,
         "depositMinor" = greatest(x.deposits, 0),
         "balanceDueMinor" = CASE WHEN x.invoice_id IS NULL THEN NULL ELSE x.invoice_balance END,
         "paymentState" = CASE
           WHEN x.invoice_id IS NOT NULL THEN CASE WHEN x.invoice_status = 'REFUNDED' THEN 'REFUNDED'
                                                   WHEN x.invoice_balance > 0 THEN 'BALANCE_DUE' ELSE 'PAID' END
           WHEN x.deposits > 0 THEN 'DEPOSIT' ELSE 'NONE' END
    FROM x
   WHERE t."id" = x."id" AND t."shopId" = public.app_current_shop_id();
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END $$;
REVOKE ALL ON FUNCTION app_recompute_ticket_payment(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_recompute_ticket_payment(text[]) TO repairos_app;

-- ---------- Shop defaults (call in the shop-creation transaction; idempotent) ----------
-- ST1/ST2 market defaults: other methods (US Zelle/Venmo/Check, GB Bank transfer, PK JazzCash/Easypaisa/Bank transfer),
-- the variance threshold ($5 / £5 / Rs 500), "After checkout, print" = the Sprint 3 receipt format, and "Main register"
-- at the primary location. SECURITY INVOKER: inside a tenant transaction RLS limits it to the current shop.
CREATE OR REPLACE FUNCTION app_ensure_sales_defaults(p_shop_id text) RETURNS void
  LANGUAGE plpgsql VOLATILE
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_country text;
  v_labels text[];
  v_location text;
BEGIN
  SELECT s."country"::text INTO v_country FROM public.shops s WHERE s."id" = p_shop_id;
  IF v_country IS NULL THEN RETURN; END IF;
  v_labels := CASE v_country WHEN 'US' THEN ARRAY['Zelle', 'Venmo', 'Check']
                             WHEN 'GB' THEN ARRAY['Bank transfer']
                             WHEN 'PK' THEN ARRAY['JazzCash', 'Easypaisa', 'Bank transfer']
                             ELSE ARRAY[]::text[] END;
  INSERT INTO public.shop_sales_settings ("id", "shopId", "otherPaymentMethods", "cashVarianceNoteThresholdMinor", "afterCheckoutPrint", "updatedAt")
  VALUES (gen_random_uuid()::text, p_shop_id,
          coalesce((SELECT jsonb_agg(jsonb_build_object('id', gen_random_uuid()::text, 'label', l, 'active', true) ORDER BY o)
                      FROM unnest(v_labels) WITH ORDINALITY AS u(l, o)), '[]'::jsonb),
          CASE v_country WHEN 'PK' THEN 50000 ELSE 500 END,
          coalesce((SELECT ps."defaultReceiptFormat" FROM public.shop_print_settings ps WHERE ps."shopId" = p_shop_id), 'THERMAL_80'),
          now() AT TIME ZONE 'UTC')
  ON CONFLICT ("shopId") DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM public.registers r WHERE r."shopId" = p_shop_id) THEN
    SELECT l."id" INTO v_location FROM public.locations l WHERE l."shopId" = p_shop_id ORDER BY l."isPrimary" DESC, l."createdAt", l."id" LIMIT 1;
    IF v_location IS NOT NULL THEN
      INSERT INTO public.registers ("id", "shopId", "locationId", "name", "updatedAt")
      VALUES (gen_random_uuid()::text, p_shop_id, v_location, 'Main register', now() AT TIME ZONE 'UTC');
    END IF;
  END IF;
END $$;
REVOKE ALL ON FUNCTION app_ensure_sales_defaults(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_ensure_sales_defaults(text) TO repairos_app;

-- ---------- Erase (R4 amends E32) ----------
-- Unlinks the erased customer from its invoices, payments and credit notes of the CURRENT shop. The bill-to snapshot
-- (billToName/Address/Email, buyerTaxId) stays: financial records kept for tax law (UK GDPR Art. 17(3)(b)). Call
-- after app_erase_customer, which holds the customer row lock (level 3): every money write for a customer takes that
-- row KEY SHARE first (lockCustomersKeyShare), so no invoice/payment of this customer is written meanwhile.
-- SECURITY DEFINER because the app role has no UPDATE on payments/refunds/invoices.customerId.
CREATE OR REPLACE FUNCTION app_erase_customer_sales(p_customer_id text) RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_shop text := public.app_current_shop_id();
  v_invoices integer;
  v_payments integer;
  v_refunds integer;
BEGIN
  IF v_shop IS NULL THEN
    RAISE EXCEPTION 'app_erase_customer_sales needs a tenant context' USING ERRCODE = '42501';
  END IF;
  PERFORM set_config('app.erasing_customer', p_customer_id, true);
  UPDATE public.invoices SET "customerId" = NULL WHERE "shopId" = v_shop AND "customerId" = p_customer_id;
  GET DIAGNOSTICS v_invoices = ROW_COUNT;
  UPDATE public.payments SET "customerId" = NULL WHERE "shopId" = v_shop AND "customerId" = p_customer_id;
  GET DIAGNOSTICS v_payments = ROW_COUNT;
  UPDATE public.refunds SET "customerId" = NULL WHERE "shopId" = v_shop AND "customerId" = p_customer_id;
  GET DIAGNOSTICS v_refunds = ROW_COUNT;
  PERFORM set_config('app.erasing_customer', '', true);
  RETURN jsonb_build_object('invoices', v_invoices, 'payments', v_payments, 'creditNotes', v_refunds);
END $$;
REVOKE ALL ON FUNCTION app_erase_customer_sales(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_erase_customer_sales(text) TO repairos_app;

-- Idempotency keys: ticket/stock keys as before; sales keys after 7 days (R1).
CREATE OR REPLACE FUNCTION app_purge_ticket_idempotency_keys(p_older_than interval) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_n integer;
  v_m integer;
  v_s integer;
BEGIN
  DELETE FROM public.ticket_idempotency_keys
   WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - GREATEST(p_older_than, interval '10 minutes');
  GET DIAGNOSTICS v_n = ROW_COUNT;
  DELETE FROM public.stock_idempotency_keys
   WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - GREATEST(p_older_than, interval '10 minutes');
  GET DIAGNOSTICS v_m = ROW_COUNT;
  DELETE FROM public.sales_idempotency_keys
   WHERE "createdAt" < (now() AT TIME ZONE 'UTC') - interval '7 days';
  GET DIAGNOSTICS v_s = ROW_COUNT;
  RETURN v_n + v_m + v_s;
END
$$;
REVOKE ALL ON FUNCTION app_purge_ticket_idempotency_keys(interval) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_purge_ticket_idempotency_keys(interval) TO repairos_app;

-- ---------- Data migration ----------
-- One settings row and a "Main register" per shop (ST1, ST2.1).
SELECT app_ensure_sales_defaults(s."id") FROM "shops" s;
