-- Review L7: the per-shop hourly limit and the per-ticket daily limit count messages by "sentAt".
CREATE INDEX "messages_shopId_sentAt_idx" ON "messages"("shopId", "sentAt");
