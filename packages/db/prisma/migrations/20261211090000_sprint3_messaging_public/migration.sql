-- Sprint 3 B: messaging/public (story §6, §7). Lock order: packages/db/README.md levels 7-10.

-- AlterEnum
ALTER TYPE "ConsentPurpose" ADD VALUE 'SERVICE';

-- AlterEnum
ALTER TYPE "ConsentSource" ADD VALUE 'INBOUND_KEYWORD';
ALTER TYPE "ConsentSource" ADD VALUE 'EMAIL_UNSUBSCRIBE';
ALTER TYPE "ConsentSource" ADD VALUE 'EMAIL_COMPLAINT';

-- AlterEnum
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'message_received';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'public_link_shared';
ALTER TYPE "TicketEventType" ADD VALUE IF NOT EXISTS 'public_link_revoked';

-- AlterTable
ALTER TABLE "customers" ADD COLUMN "emailBouncedAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "shop_messaging_settings" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "autoUpdatesEnabled" BOOLEAN NOT NULL DEFAULT true,
    "quietHoursEnabled" BOOLEAN NOT NULL DEFAULT true,
    "quietStart" TEXT NOT NULL DEFAULT '21:00',
    "quietEnd" TEXT NOT NULL DEFAULT '08:00',
    "smsMonthlyAllowance" INTEGER,
    "smsOverflowAllowance" INTEGER NOT NULL DEFAULT 50,
    "replyToEmail" TEXT,
    "whatsappMode" TEXT NOT NULL DEFAULT 'OFF',
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "shop_messaging_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messaging_accounts" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'TWILIO',
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "subaccountSid" TEXT,
    "authTokenEnc" BYTEA,
    "authTokenIv" BYTEA,
    "authTokenTag" BYTEA,
    "authTokenKeyVersion" INTEGER,
    "fromNumber" TEXT,
    "whatsappSenderId" TEXT,
    "webhookKey" TEXT NOT NULL,
    "businessDetails" JSONB NOT NULL DEFAULT '{}',
    "requestedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "messaging_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_templates" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "subject" TEXT,
    "body" TEXT NOT NULL,
    "whatsappTemplateName" TEXT,
    "isDefault" BOOLEAN NOT NULL DEFAULT true,
    "updatedByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notification_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "whatsapp_template_library" (
    "name" TEXT NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'en',
    "category" TEXT NOT NULL DEFAULT 'UTILITY',
    "bodyText" TEXT NOT NULL,
    "params" JSONB NOT NULL,
    "buttonUrlParam" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "whatsapp_template_library_pkey" PRIMARY KEY ("name")
);

-- CreateTable
CREATE TABLE "shop_whatsapp_template_statuses" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "providerTemplateSid" TEXT,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shop_whatsapp_template_statuses_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "messages" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "ticketId" TEXT,
    "customerId" TEXT,
    "direction" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "trigger" TEXT,
    "delivery" TEXT NOT NULL DEFAULT 'AUTOMATIC',
    "templateKey" TEXT,
    "customBody" TEXT,
    "statusId" TEXT,
    "sourceEventId" TEXT,
    "quoteRevisionId" TEXT,
    "quoteRevisionNumber" INTEGER,
    "quoteTotalMinor" INTEGER,
    "to" TEXT,
    "from" TEXT,
    "body" TEXT,
    "subject" TEXT,
    "segments" INTEGER,
    "encoding" TEXT,
    "status" TEXT NOT NULL,
    "skipReason" TEXT,
    "blockedReasons" JSONB NOT NULL DEFAULT '[]',
    "scheduledFor" TIMESTAMP(3),
    "useApprovedTemplate" BOOLEAN NOT NULL DEFAULT false,
    "sendAt" TEXT,
    "provider" TEXT,
    "providerMessageId" TEXT,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "fallbackOfMessageId" TEXT,
    "quietHoursOverride" BOOLEAN NOT NULL DEFAULT false,
    "overQuota" BOOLEAN NOT NULL DEFAULT false,
    "segmentsCharged" INTEGER NOT NULL DEFAULT 0,
    "overflowCharged" INTEGER NOT NULL DEFAULT 0,
    "usageMonth" TEXT,
    "sendStartedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "hasMedia" BOOLEAN NOT NULL DEFAULT false,
    "sharedNumberCount" INTEGER NOT NULL DEFAULT 0,
    "sentByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),

    CONSTRAINT "messages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sms_usage_months" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "segments" INTEGER NOT NULL DEFAULT 0,
    "overflowSegments" INTEGER NOT NULL DEFAULT 0,
    "warnedAt" TIMESTAMP(3),
    "usedUpAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sms_usage_months_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_webhook_events" (
    "id" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "shopId" TEXT,
    "providerMessageId" TEXT,
    "payload" JSONB,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),

    CONSTRAINT "provider_webhook_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "public_ticket_links" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL DEFAULT 'STATUS',
    "ticketId" TEXT,
    "customerId" TEXT,
    "tokenHash" TEXT NOT NULL,
    "tokenEnc" BYTEA NOT NULL,
    "tokenIv" BYTEA NOT NULL,
    "tokenTag" BYTEA NOT NULL,
    "tokenKeyVersion" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "lastViewedAt" TIMESTAMP(3),
    "viewCount" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "public_ticket_links_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_outbox" (
    "id" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "ticketEventId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "data" JSONB NOT NULL DEFAULT '{}',
    "actorUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,

    CONSTRAINT "notification_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ticket_notification_states" (
    "ticketId" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "muted" BOOLEAN NOT NULL DEFAULT false,
    "hasUnreadReply" BOOLEAN NOT NULL DEFAULT false,
    "lastMessageFailed" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticket_notification_states_pkey" PRIMARY KEY ("ticketId")
);

-- CreateIndex
CREATE UNIQUE INDEX "shop_messaging_settings_shopId_key" ON "shop_messaging_settings"("shopId");

-- CreateIndex
CREATE UNIQUE INDEX "messaging_accounts_webhookKey_key" ON "messaging_accounts"("webhookKey");

-- CreateIndex
CREATE INDEX "messaging_accounts_shopId_channel_idx" ON "messaging_accounts"("shopId", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "messaging_accounts_shopId_id_key" ON "messaging_accounts"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_templates_shopId_key_channel_key" ON "notification_templates"("shopId", "key", "channel");

-- CreateIndex
CREATE UNIQUE INDEX "shop_whatsapp_template_statuses_shopId_name_key" ON "shop_whatsapp_template_statuses"("shopId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "messages_sourceEventId_key" ON "messages"("sourceEventId");

-- CreateIndex
CREATE INDEX "messages_shopId_ticketId_createdAt_idx" ON "messages"("shopId", "ticketId", "createdAt");

-- CreateIndex
CREATE INDEX "messages_shopId_status_scheduledFor_idx" ON "messages"("shopId", "status", "scheduledFor");

-- CreateIndex
CREATE INDEX "messages_shopId_createdAt_idx" ON "messages"("shopId", "createdAt");

-- CreateIndex
CREATE INDEX "messages_shopId_from_createdAt_idx" ON "messages"("shopId", "from", "createdAt");

-- CreateIndex
CREATE INDEX "messages_shopId_customerId_createdAt_idx" ON "messages"("shopId", "customerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "messages_shopId_id_key" ON "messages"("shopId", "id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_provider_providerMessageId_key" ON "messages"("provider", "providerMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "sms_usage_months_shopId_month_key" ON "sms_usage_months"("shopId", "month");

-- CreateIndex
CREATE INDEX "provider_webhook_events_provider_providerMessageId_idx" ON "provider_webhook_events"("provider", "providerMessageId");

-- CreateIndex
CREATE UNIQUE INDEX "provider_webhook_events_provider_eventId_key" ON "provider_webhook_events"("provider", "eventId");

-- CreateIndex
CREATE UNIQUE INDEX "public_ticket_links_tokenHash_key" ON "public_ticket_links"("tokenHash");

-- CreateIndex
CREATE INDEX "public_ticket_links_shopId_ticketId_idx" ON "public_ticket_links"("shopId", "ticketId");

-- CreateIndex
CREATE INDEX "public_ticket_links_shopId_customerId_idx" ON "public_ticket_links"("shopId", "customerId");

-- CreateIndex
CREATE UNIQUE INDEX "notification_outbox_ticketEventId_key" ON "notification_outbox"("ticketEventId");

-- CreateIndex
CREATE INDEX "notification_outbox_processedAt_createdAt_idx" ON "notification_outbox"("processedAt", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ticket_notification_states_shopId_ticketId_key" ON "ticket_notification_states"("shopId", "ticketId");

-- AddForeignKey
ALTER TABLE "shop_messaging_settings" ADD CONSTRAINT "shop_messaging_settings_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messaging_accounts" ADD CONSTRAINT "messaging_accounts_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_templates" ADD CONSTRAINT "notification_templates_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shop_whatsapp_template_statuses" ADD CONSTRAINT "shop_whatsapp_template_statuses_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "messages" ADD CONSTRAINT "messages_shopId_customerId_fkey" FOREIGN KEY ("shopId", "customerId") REFERENCES "customers"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sms_usage_months" ADD CONSTRAINT "sms_usage_months_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public_ticket_links" ADD CONSTRAINT "public_ticket_links_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public_ticket_links" ADD CONSTRAINT "public_ticket_links_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public_ticket_links" ADD CONSTRAINT "public_ticket_links_shopId_customerId_fkey" FOREIGN KEY ("shopId", "customerId") REFERENCES "customers"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_notification_states" ADD CONSTRAINT "ticket_notification_states_shopId_fkey" FOREIGN KEY ("shopId") REFERENCES "shops"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ticket_notification_states" ADD CONSTRAINT "ticket_notification_states_shopId_ticketId_fkey" FOREIGN KEY ("shopId", "ticketId") REFERENCES "tickets"("shopId", "id") ON DELETE CASCADE ON UPDATE CASCADE;


-- =====================================================================================================
-- Hand-written (Prisma cannot express these): CHECKs, partial unique indexes, RLS, the ticket-event outbox
-- trigger, SECURITY DEFINER lookups for routes without a shop session (webhooks, public pages, worker), seeds.
-- =====================================================================================================

-- ---------- CHECK constraints (leakproof text columns, values = contracts enums) ----------
ALTER TABLE "shop_messaging_settings"
  ADD CONSTRAINT "shop_messaging_settings_quiet_chk" CHECK ("quietStart" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND "quietEnd" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  ADD CONSTRAINT "shop_messaging_settings_whatsapp_mode_chk" CHECK ("whatsappMode" IN ('OFF', 'CLICK_TO_CHAT', 'API')),
  ADD CONSTRAINT "shop_messaging_settings_allowance_chk" CHECK (("smsMonthlyAllowance" IS NULL OR "smsMonthlyAllowance" >= 0) AND "smsOverflowAllowance" >= 0);

ALTER TABLE "messaging_accounts"
  ADD CONSTRAINT "messaging_accounts_channel_chk" CHECK ("channel" IN ('SMS', 'WHATSAPP')),
  ADD CONSTRAINT "messaging_accounts_status_chk" CHECK ("status" IN ('PENDING', 'ACTIVE', 'SUSPENDED', 'DISABLED')),
  ADD CONSTRAINT "messaging_accounts_provider_chk" CHECK ("provider" IN ('TWILIO')),
  ADD CONSTRAINT "messaging_accounts_webhook_key_chk" CHECK ("webhookKey" ~ '^[A-Za-z0-9_-]{22}$');
-- One live (PENDING/ACTIVE/SUSPENDED) account per shop and channel.
CREATE UNIQUE INDEX "messaging_accounts_live_key" ON "messaging_accounts" ("shopId", "channel") WHERE "status" <> 'DISABLED';

ALTER TABLE "notification_templates"
  ADD CONSTRAINT "notification_templates_channel_chk" CHECK ("channel" IN ('SMS', 'WHATSAPP', 'EMAIL')),
  ADD CONSTRAINT "notification_templates_key_chk" CHECK ("key" ~ '^(status:[A-Za-z0-9_-]{1,64}|quote_ready|general_update)$'),
  ADD CONSTRAINT "notification_templates_body_chk" CHECK (length("body") BETWEEN 1 AND 5000 AND ("subject" IS NULL OR length("subject") <= 120));

ALTER TABLE "shop_whatsapp_template_statuses"
  ADD CONSTRAINT "shop_whatsapp_template_statuses_state_chk" CHECK ("state" IN ('PENDING', 'APPROVED', 'REJECTED', 'PAUSED'));

ALTER TABLE "messages"
  ADD CONSTRAINT "messages_direction_chk" CHECK ("direction" IN ('OUTBOUND', 'INBOUND')),
  ADD CONSTRAINT "messages_channel_chk" CHECK ("channel" IN ('SMS', 'WHATSAPP', 'EMAIL')),
  ADD CONSTRAINT "messages_trigger_chk" CHECK ("trigger" IS NULL OR "trigger" IN ('STATUS', 'QUOTE', 'MANUAL', 'KEYWORD_REPLY')),
  ADD CONSTRAINT "messages_delivery_chk" CHECK ("delivery" IN ('AUTOMATIC', 'MANUAL')),
  ADD CONSTRAINT "messages_encoding_chk" CHECK ("encoding" IS NULL OR "encoding" IN ('GSM7', 'UCS2')),
  ADD CONSTRAINT "messages_status_chk" CHECK ("status" IN ('PLANNED', 'SCHEDULED', 'QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED',
                                                            'UNDELIVERED', 'SKIPPED', 'BLOCKED', 'TO_SEND', 'SENT_MANUALLY', 'RECEIVED')),
  ADD CONSTRAINT "messages_charged_chk" CHECK ("segmentsCharged" >= 0 AND "overflowCharged" >= 0),
  ADD CONSTRAINT "messages_inbound_chk" CHECK (("direction" = 'INBOUND') = ("status" = 'RECEIVED'));
-- Scheduler scan (worker): due PLANNED/SCHEDULED messages and QUEUED messages waiting for a send attempt.
CREATE INDEX "messages_due_idx" ON "messages" ("scheduledFor") WHERE "status" IN ('PLANNED', 'SCHEDULED');
CREATE INDEX "messages_queued_idx" ON "messages" ("nextAttemptAt") WHERE "status" = 'QUEUED';
CREATE INDEX "messages_to_send_idx" ON "messages" ("shopId", "createdAt") WHERE "status" = 'TO_SEND';
CREATE INDEX "messages_unmatched_idx" ON "messages" ("shopId", "createdAt") WHERE "direction" = 'INBOUND' AND "ticketId" IS NULL;

ALTER TABLE "sms_usage_months"
  ADD CONSTRAINT "sms_usage_months_month_chk" CHECK ("month" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  ADD CONSTRAINT "sms_usage_months_counts_chk" CHECK ("segments" >= 0 AND "overflowSegments" >= 0);

ALTER TABLE "provider_webhook_events"
  ADD CONSTRAINT "provider_webhook_events_provider_chk" CHECK ("provider" IN ('TWILIO', 'RESEND'));

ALTER TABLE "public_ticket_links"
  ADD CONSTRAINT "public_ticket_links_purpose_chk" CHECK (
    ("purpose" = 'STATUS' AND "ticketId" IS NOT NULL) OR ("purpose" = 'EMAIL_OPT_OUT' AND "customerId" IS NOT NULL)),
  ADD CONSTRAINT "public_ticket_links_hash_chk" CHECK ("tokenHash" ~ '^[0-9a-f]{64}$');
CREATE UNIQUE INDEX "public_ticket_links_active_status_key" ON "public_ticket_links" ("ticketId")
  WHERE "purpose" = 'STATUS' AND "revokedAt" IS NULL;
CREATE UNIQUE INDEX "public_ticket_links_active_opt_out_key" ON "public_ticket_links" ("customerId")
  WHERE "purpose" = 'EMAIL_OPT_OUT' AND "revokedAt" IS NULL;

CREATE INDEX "notification_outbox_pending_idx" ON "notification_outbox" ("createdAt") WHERE "processedAt" IS NULL;

-- ---------- Row-Level Security ----------
ALTER TABLE "shop_messaging_settings" ENABLE ROW LEVEL SECURITY;
CREATE POLICY shop_messaging_settings_tenant ON "shop_messaging_settings"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "messaging_accounts" ENABLE ROW LEVEL SECURITY;
CREATE POLICY messaging_accounts_tenant ON "messaging_accounts"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "notification_templates" ENABLE ROW LEVEL SECURITY;
CREATE POLICY notification_templates_tenant ON "notification_templates"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "shop_whatsapp_template_statuses" ENABLE ROW LEVEL SECURITY;
CREATE POLICY shop_whatsapp_template_statuses_tenant ON "shop_whatsapp_template_statuses"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
CREATE POLICY messages_tenant ON "messages"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "sms_usage_months" ENABLE ROW LEVEL SECURITY;
CREATE POLICY sms_usage_months_tenant ON "sms_usage_months"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "public_ticket_links" ENABLE ROW LEVEL SECURITY;
CREATE POLICY public_ticket_links_tenant ON "public_ticket_links"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "notification_outbox" ENABLE ROW LEVEL SECURITY;
CREATE POLICY notification_outbox_tenant ON "notification_outbox"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

ALTER TABLE "ticket_notification_states" ENABLE ROW LEVEL SECURITY;
CREATE POLICY ticket_notification_states_tenant ON "ticket_notification_states"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

-- Platform table: the app role reads/writes it only through the SECURITY DEFINER functions below (a row may be
-- recorded before its shop is known). The policy lets a shop-scoped transaction see its own rows.
ALTER TABLE "provider_webhook_events" ENABLE ROW LEVEL SECURITY;
CREATE POLICY provider_webhook_events_tenant ON "provider_webhook_events"
  USING ("shopId" = app_current_shop_id()) WITH CHECK ("shopId" = app_current_shop_id());

-- ---------- Grants ----------
GRANT SELECT, INSERT, UPDATE, DELETE ON
  "shop_messaging_settings", "messaging_accounts", "notification_templates", "shop_whatsapp_template_statuses",
  "messages", "sms_usage_months", "public_ticket_links", "notification_outbox", "ticket_notification_states"
  TO repairos_app;
GRANT SELECT ON "whatsapp_template_library" TO repairos_app;
REVOKE INSERT, UPDATE, DELETE ON "whatsapp_template_library" FROM repairos_app;
REVOKE ALL ON "provider_webhook_events" FROM repairos_app;
GRANT SELECT ON "provider_webhook_events" TO repairos_app;

-- ---------- Transactional outbox: ticket events that may notify the customer ----------
-- Runs in the transaction that writes the ticket event (status change, check-in, cancel, reopen, quote sent), so a
-- notification is planned if and only if the ticket write commits. Only events written by the app inside a shop
-- context are copied: seed/maintenance writes (no app.shop_id) and every event written before this migration
-- never notify (B33).
CREATE OR REPLACE FUNCTION app_ticket_event_to_outbox() RETURNS trigger
  LANGUAGE plpgsql SECURITY INVOKER
  SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF app_current_shop_id() IS NULL OR NEW."shopId" <> app_current_shop_id() THEN
    RETURN NEW;
  END IF;
  -- Only the ids/codes the planner needs are copied (whitelist): never free text such as cancel notes or reasons, so
  -- nothing personal lands in the outbox (erase redacts ticket_events, not this copy).
  INSERT INTO public.notification_outbox ("id", "shopId", "ticketEventId", "ticketId", "type", "data", "actorUserId", "createdAt")
  VALUES ('nob_' || NEW."id", NEW."shopId", NEW."id", NEW."ticketId", NEW."type"::text,
          jsonb_strip_nulls(jsonb_build_object(
            'statusId', NEW."data"->'statusId', 'fromStatusId', NEW."data"->'fromStatusId', 'toStatusId', NEW."data"->'toStatusId',
            'notifyPending', NEW."data"->'notifyPending', 'revisionId', NEW."data"->'revisionId',
            'revisionNumber', NEW."data"->'revisionNumber', 'channel', NEW."data"->'channel', 'channels', NEW."data"->'channels',
            'sentVia', NEW."data"->'sentVia', 'sendAt', NEW."data"->'sendAt', 'copyOnly', NEW."data"->'copyOnly',
            'totalMinor', NEW."data"->'totalMinor', 'total', NEW."data"->'total')),
          NEW."actorUserId", NEW."createdAt")
  ON CONFLICT ("ticketEventId") DO NOTHING;
  RETURN NEW;
END
$$;

CREATE TRIGGER ticket_events_notification_outbox
  AFTER INSERT ON "ticket_events"
  FOR EACH ROW
  WHEN (NEW."type"::text IN ('created', 'status_changed', 'cancelled', 'reopened', 'approval_requested'))
  EXECUTE FUNCTION app_ticket_event_to_outbox();

-- ---------- SECURITY DEFINER lookups (no shop session) ----------
-- Each returns ids + shopId only; the caller then reads through the scoped client of that shop.

-- Worker: unprocessed outbox rows (oldest first).
CREATE OR REPLACE FUNCTION app_pending_notification_outbox(p_limit integer)
  RETURNS TABLE ("id" text, "shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT o."id", o."shopId" FROM public.notification_outbox o
   WHERE o."processedAt" IS NULL AND o."attempts" < 10
   ORDER BY o."createdAt", o."id"
   LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
REVOKE ALL ON FUNCTION app_pending_notification_outbox(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_pending_notification_outbox(integer) TO repairos_app;

-- Worker: messages with work due at `p_now` (kind: 'due' = PLANNED/SCHEDULED reached its time; 'send' = QUEUED
-- waiting for an attempt; 'stale' = claimed > 10 min ago without a provider id; 'expire' = TO_SEND older than 24 h).
CREATE OR REPLACE FUNCTION app_due_messages(p_now timestamp, p_limit integer)
  RETURNS TABLE ("id" text, "shopId" text, "kind" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  (SELECT m."id", m."shopId", 'due' FROM public.messages m
    WHERE m."status" IN ('PLANNED', 'SCHEDULED') AND m."scheduledFor" <= p_now
    ORDER BY m."scheduledFor" LIMIT LEAST(GREATEST(p_limit, 1), 500))
  UNION ALL
  (SELECT m."id", m."shopId", 'send' FROM public.messages m
    WHERE m."status" = 'QUEUED' AND m."sendStartedAt" IS NULL AND (m."nextAttemptAt" IS NULL OR m."nextAttemptAt" <= p_now)
    ORDER BY m."nextAttemptAt" NULLS FIRST LIMIT LEAST(GREATEST(p_limit, 1), 500))
  UNION ALL
  (SELECT m."id", m."shopId", 'stale' FROM public.messages m
    WHERE m."status" = 'QUEUED' AND m."sendStartedAt" < p_now - interval '10 minutes' AND m."providerMessageId" IS NULL
    LIMIT LEAST(GREATEST(p_limit, 1), 500))
  UNION ALL
  (SELECT m."id", m."shopId", 'expire' FROM public.messages m
    WHERE m."status" = 'TO_SEND' AND m."createdAt" < p_now - interval '24 hours'
    LIMIT LEAST(GREATEST(p_limit, 1), 500))
$$;
REVOKE ALL ON FUNCTION app_due_messages(timestamp, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_due_messages(timestamp, integer) TO repairos_app;

-- Webhooks: the per-shop messaging account behind a webhook URL key (like app_invitation_by_token_hash).
CREATE OR REPLACE FUNCTION app_messaging_account_by_webhook_key(p_key text)
  RETURNS TABLE ("id" text, "shopId" text, "channel" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT a."id", a."shopId", a."channel" FROM public.messaging_accounts a WHERE a."webhookKey" = p_key AND a."status" <> 'DISABLED' $$;
REVOKE ALL ON FUNCTION app_messaging_account_by_webhook_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_messaging_account_by_webhook_key(text) TO repairos_app;

-- Public pages: the link behind a token hash (any state; the API applies publicLinkState and answers one 404).
CREATE OR REPLACE FUNCTION app_public_link_by_token_hash(p_hash text)
  RETURNS TABLE ("id" text, "shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT l."id", l."shopId" FROM public.public_ticket_links l WHERE l."tokenHash" = p_hash $$;
REVOKE ALL ON FUNCTION app_public_link_by_token_hash(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_public_link_by_token_hash(text) TO repairos_app;

-- Resend webhooks: the shop of an email message by its provider id (Svix-verified events carry no shop).
CREATE OR REPLACE FUNCTION app_message_by_provider_id(p_provider text, p_provider_message_id text)
  RETURNS TABLE ("id" text, "shopId" text)
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT m."id", m."shopId" FROM public.messages m WHERE m."provider" = p_provider AND m."providerMessageId" = p_provider_message_id $$;
REVOKE ALL ON FUNCTION app_message_by_provider_id(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_message_by_provider_id(text, text) TO repairos_app;

-- Webhook idempotency: records (provider, eventId) once. Returns true for the first delivery, false for a duplicate.
CREATE OR REPLACE FUNCTION app_record_webhook_event(p_provider text, p_event_id text, p_shop_id text, p_provider_message_id text, p_payload jsonb)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_n integer;
BEGIN
  INSERT INTO public.provider_webhook_events ("id", "provider", "eventId", "shopId", "providerMessageId", "payload", "receivedAt")
  VALUES ('pwe_' || md5(p_provider || ':' || p_event_id), p_provider, left(p_event_id, 200), p_shop_id, p_provider_message_id, p_payload,
          now() AT TIME ZONE 'UTC')
  ON CONFLICT ("provider", "eventId") DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n = 1;
END
$$;
REVOKE ALL ON FUNCTION app_record_webhook_event(text, text, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_record_webhook_event(text, text, text, text, jsonb) TO repairos_app;

-- Marks a recorded event processed (status applied to its message).
CREATE OR REPLACE FUNCTION app_mark_webhook_event_processed(p_provider text, p_event_id text)
  RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$ UPDATE public.provider_webhook_events SET "processedAt" = now() AT TIME ZONE 'UTC'
       WHERE "provider" = p_provider AND "eventId" = p_event_id AND "processedAt" IS NULL $$;
REVOKE ALL ON FUNCTION app_mark_webhook_event_processed(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_mark_webhook_event_processed(text, text) TO repairos_app;

-- Status callbacks that arrived before their message had a provider id: returned once (then marked processed),
-- oldest first, so the sender can apply them right after storing the id.
CREATE OR REPLACE FUNCTION app_take_pending_webhook_events(p_provider text, p_provider_message_id text)
  RETURNS TABLE ("eventId" text, "payload" jsonb)
  LANGUAGE sql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  UPDATE public.provider_webhook_events e SET "processedAt" = now() AT TIME ZONE 'UTC'
   WHERE e."provider" = p_provider AND e."providerMessageId" = p_provider_message_id AND e."processedAt" IS NULL
     AND e."payload" IS NOT NULL
  RETURNING e."eventId", e."payload"
$$;
REVOKE ALL ON FUNCTION app_take_pending_webhook_events(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_take_pending_webhook_events(text, text) TO repairos_app;

-- Daily purge (worker `webhook-event-purge`): webhook idempotency rows and processed outbox rows older than 30 days
-- (contracts WEBHOOK_EVENT_RETENTION_DAYS) and unmatched inbound messages older than 90 days (UNMATCHED_INBOUND_RETENTION_DAYS).
CREATE OR REPLACE FUNCTION app_purge_messaging(p_webhook_days integer, p_unmatched_days integer) RETURNS integer
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_a integer;
  v_b integer;
  v_c integer;
BEGIN
  DELETE FROM public.provider_webhook_events
   WHERE "receivedAt" < (now() AT TIME ZONE 'UTC') - make_interval(days => GREATEST(p_webhook_days, 30));
  GET DIAGNOSTICS v_a = ROW_COUNT;
  DELETE FROM public.messages
   WHERE "direction" = 'INBOUND' AND "ticketId" IS NULL
     AND "createdAt" < (now() AT TIME ZONE 'UTC') - make_interval(days => GREATEST(p_unmatched_days, 90));
  GET DIAGNOSTICS v_b = ROW_COUNT;
  DELETE FROM public.notification_outbox
   WHERE "processedAt" < (now() AT TIME ZONE 'UTC') - make_interval(days => GREATEST(p_webhook_days, 30));
  GET DIAGNOSTICS v_c = ROW_COUNT;
  RETURN v_a + v_b + v_c;
END
$$;
REVOKE ALL ON FUNCTION app_purge_messaging(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app_purge_messaging(integer, integer) TO repairos_app;

-- ---------- Seeds and backfill ----------
-- Messaging settings for existing shops (PK: WhatsApp click-to-chat; US/GB: WhatsApp off). Templates are created
-- per shop by the API/worker on first use (`ensureMessagingDefaults`), which also covers statuses added later.
INSERT INTO "shop_messaging_settings" ("id", "shopId", "whatsappMode", "updatedAt")
SELECT 'msg_' || s."id", s."id", CASE WHEN s."country"::text = 'PK' THEN 'CLICK_TO_CHAT' ELSE 'OFF' END, now() AT TIME ZONE 'UTC'
  FROM "shops" s
ON CONFLICT ("shopId") DO NOTHING;

-- RepairOS WhatsApp UTILITY template library (B23); params map {{1}}… to contracts template variables.
INSERT INTO "whatsapp_template_library" ("name", "language", "category", "bodyText", "params", "buttonUrlParam") VALUES
  ('repair_received', 'en', 'UTILITY', 'Hi {{1}}, {{2}} has received your {{3}} (ticket {{4}}). Track your repair: {{5}}',
   '["customer.firstName","shop.name","device.name","ticket.number","links.status"]', NULL),
  ('repair_status_update', 'en', 'UTILITY', 'Hi {{1}}, an update from {{2}}: your {{3}} repair ({{4}}) is now: {{5}}. Details: {{6}}',
   '["customer.firstName","shop.name","device.name","ticket.number","status.name","links.status"]', NULL),
  ('repair_ready_for_pickup', 'en', 'UTILITY', 'Hi {{1}}, your {{2}} ({{3}}) is ready for pickup at {{4}}. Details: {{5}}',
   '["customer.firstName","device.name","ticket.number","shop.name","links.status"]', NULL),
  ('repair_quote_ready', 'en', 'UTILITY', 'Hi {{1}}, your quote from {{2}} for your {{3}} ({{4}}) is {{5}}. Tap the button to approve or decline.',
   '["customer.firstName","shop.name","device.name","ticket.number","quote.total"]', 'links.approval'),
  ('repair_unrepairable', 'en', 'UTILITY', 'Hi {{1}}, {{2}} could not repair your {{3}} ({{4}}). Please call us on {{5}}. Details: {{6}}',
   '["customer.firstName","shop.name","device.name","ticket.number","shop.phone","links.status"]', NULL),
  ('repair_general_update', 'en', 'UTILITY', 'Hi {{1}}, {{2}} has an update on your {{3}} ({{4}}). Details: {{5}}',
   '["customer.firstName","shop.name","device.name","ticket.number","links.status"]', NULL)
ON CONFLICT ("name") DO NOTHING;
