import { type CustomerExportJson, formatTicketNumber, type MessageChannel, type MessageDirection, type MessageStatus } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { ERASED } from './dto';

/**
 * Messaging part of customer erase (A11-b, B17, story PH6.2) — called in the erase transaction right after
 * app_erase_customer (lock order: customer → tickets → devices are taken by it; then public_ticket_links (7) →
 * messages (8)). Returns the tickets whose status link was revoked (the API audits `public_link.revoked`).
 *
 * - every message of the customer (and inbound messages from the phones the customer had): recipient/sender, body,
 *   subject and custom text → "[erased]";
 * - messages not yet handed over (PLANNED, SCHEDULED, QUEUED unclaimed, TO_SEND) → SKIPPED (customer erased);
 * - the tickets' status links and the customer's email opt-out link are revoked (timeline `public_link_revoked`).
 */
export async function eraseCustomerMessaging(
  tx: ScopedTx,
  shopId: string,
  customerId: string,
  formerPhones: readonly string[],
  actorUserId: string | null,
  now = new Date(),
): Promise<{ messagesRedacted: number; messagesSkipped: number; publicLinksRevoked: number; revokedTicketIds: string[] }> {
  const ticketIds = (await tx.ticket.findMany({ where: { customerId }, select: { id: true } })).map((t) => t.id);
  const links = await tx.$queryRaw<{ id: string; ticketId: string | null; purpose: string }[]>`
    SELECT "id", "ticketId", "purpose" FROM "public_ticket_links"
    WHERE "revokedAt" IS NULL AND ("ticketId" = ANY(${ticketIds}::text[]) OR "customerId" = ${customerId})
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
  if (links.length) await tx.publicTicketLink.updateMany({ where: { id: { in: links.map((l) => l.id) } }, data: { revokedAt: now } });
  const revokedTicketIds = [...new Set(links.filter((l) => l.purpose === 'STATUS' && l.ticketId).map((l) => l.ticketId as string))];
  for (const ticketId of revokedTicketIds) {
    await tx.ticketEvent.create({ data: { shopId, ticketId, actorUserId, type: 'public_link_revoked', data: { reason: 'customer_erased' } } });
  }

  const phones = [...formerPhones];
  const msgs = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "messages"
    WHERE "customerId" = ${customerId} OR ("direction" = 'INBOUND' AND "from" = ANY(${phones}::text[]))
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
  const ids = msgs.map((m) => m.id);
  const skipped = await tx.message.updateMany({
    where: { id: { in: ids }, OR: [{ status: { in: ['PLANNED', 'SCHEDULED', 'TO_SEND'] } }, { status: 'QUEUED', sendStartedAt: null }] },
    data: { status: 'SKIPPED', skipReason: 'CUSTOMER_ERASED', scheduledFor: null, nextAttemptAt: null },
  });
  const redacted = ids.length
    ? await tx.$executeRaw`
        UPDATE "messages" SET
          "to" = CASE WHEN "to" IS NULL THEN NULL ELSE ${ERASED} END,
          "from" = CASE WHEN "from" IS NULL THEN NULL ELSE ${ERASED} END,
          "body" = CASE WHEN "body" IS NULL THEN NULL ELSE ${ERASED} END,
          "subject" = CASE WHEN "subject" IS NULL THEN NULL ELSE ${ERASED} END,
          "customBody" = CASE WHEN "customBody" IS NULL THEN NULL ELSE ${ERASED} END,
          "html" = CASE WHEN "html" IS NULL THEN NULL ELSE ${ERASED} END,
          "updatedAt" = now() AT TIME ZONE 'UTC'
        WHERE "id" = ANY(${ids}::text[])`
    : 0;
  return { messagesRedacted: redacted, messagesSkipped: skipped.count, publicLinksRevoked: links.length, revokedTicketIds };
}

/** Erase dialog counts (ErasePreview.messages / activePublicLinks). */
export async function eraseMessagingPreview(tx: ScopedTx, customerId: string): Promise<{ messages: number; activePublicLinks: number }> {
  const ticketIds = (await tx.ticket.findMany({ where: { customerId }, select: { id: true } })).map((t) => t.id);
  const [messages, activePublicLinks] = await Promise.all([
    tx.message.count({ where: { customerId } }),
    tx.publicTicketLink.count({ where: { revokedAt: null, OR: [{ ticketId: { in: ticketIds } }, { customerId }] } }),
  ]);
  return { messages, activePublicLinks };
}

/** `customer.json` → `messages` of the export (B17): full addresses and bodies (the customer's own data), oldest first. */
export async function exportCustomerMessages(tx: ScopedTx, customerId: string, prefix: string): Promise<CustomerExportJson['messages']> {
  const rows = await tx.message.findMany({ where: { customerId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
  const ticketIds = [...new Set(rows.map((r) => r.ticketId).filter((x): x is string => !!x))];
  const tickets = await tx.ticket.findMany({ where: { id: { in: ticketIds } }, select: { id: true, number: true } });
  const numberOf = new Map(tickets.map((t) => [t.id, formatTicketNumber(prefix, t.number)]));
  return rows.map((r) => ({
    ticketNumber: r.ticketId ? (numberOf.get(r.ticketId) ?? null) : null,
    direction: r.direction as MessageDirection,
    channel: r.channel as MessageChannel,
    to: r.to,
    from: r.from,
    subject: r.subject,
    body: r.body,
    status: r.status as MessageStatus,
    createdAt: r.createdAt.toISOString(),
    sentAt: r.sentAt?.toISOString() ?? null,
    deliveredAt: r.deliveredAt?.toISOString() ?? null,
  }));
}
