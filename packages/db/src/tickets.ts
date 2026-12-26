import { randomInt } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { TxRetryError } from './retry';

/**
 * The raw-SQL part of a transaction client: `tenantDb(...).tx(fn)`'s `tx`, or a base `Prisma.TransactionClient`
 * (seed, scripts). Helpers below take this so they always run inside the caller's transaction.
 */
export type RawSqlTx = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw'>;

/** tickets."statusCategory" / ticket_statuses.category (text + CHECK, see schema.prisma). Same as contracts STATUS_CATEGORIES. */
export const TICKET_STATUS_CATEGORIES = ['OPEN', 'WAITING', 'READY', 'CLOSED'] as const;
export type TicketStatusCategory = (typeof TICKET_STATUS_CATEGORIES)[number];

export class TicketSettingsMissingError extends Error {
  override name = 'TicketSettingsMissingError';
}

/**
 * Gapless ticket numbers (A4, TK4). Takes the shop's next number and increments the counter with a single
 * `UPDATE ... RETURNING` on shop_ticket_settings. Call it INSIDE the transaction that creates the ticket:
 *  - the row lock serialises concurrent check-ins for the shop until their transactions end (check-in itself uses
 *    `assignTicketNumber` below, as its LAST statement, so the lock is held only for that statement and the COMMIT);
 *  - if the transaction rolls back (validation, FK, anything), the increment rolls back too, so there are no gaps;
 *  - unique (shopId, number) on tickets is the backstop against duplicates (e.g. a settings edit racing).
 *
 *   await db.tx(async (tx) => {
 *     const number = await nextTicketNumber(tx, shopId);
 *     await tx.ticket.create({ data: { shopId, number, ... } });
 *   });
 */
export async function nextTicketNumber(tx: RawSqlTx, shopId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ number: number }[]>`
    UPDATE "shop_ticket_settings"
       SET "nextNumber" = "nextNumber" + 1, "updatedAt" = CURRENT_TIMESTAMP
     WHERE "shopId" = ${shopId}
    RETURNING "nextNumber" - 1 AS "number"`;
  const n = rows[0]?.number;
  if (n === undefined) throw new TicketSettingsMissingError(`No ticket settings for shop ${shopId} (run ensureTicketDefaults)`);
  return Number(n);
}

/**
 * PERF-07: check-in takes its number LAST. The ticket is inserted with `provisionalTicketNumber()` (a random negative
 * number, unique among in-flight check-ins; the CHECK allows it, the deferred trigger `tickets_number_assigned`
 * refuses to COMMIT it), every other write and read of the check-in runs, and the LAST statement is
 * `assignTicketNumber`: the counter UPDATE and the ticket UPDATE in one statement. The `shop_ticket_settings` row lock
 * is then held only for that statement and the COMMIT, and a failed check-in still rolls the counter back (gapless).
 * Nothing in the transaction may use `ticket.number` before it is assigned. Lock order: the counter is the last lock
 * of check-in (after products / stock levels), and no path takes another lock after it.
 *
 *   const ticket = await createWithProvisionalNumber((number) => tx.ticket.create({ data: { number, ... } }));
 *   ...lines, stock, photos, counters, response...
 *   const number = await assignTicketNumber(tx, shopId, ticket.id);
 */
export function provisionalTicketNumber(): number {
  return -randomInt(1, 2 ** 31 - 1);
}

/** True for the unique-number violation a colliding provisional number would cause (the caller retries). */
export function isTicketNumberConflict(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const e = err as Error & { code?: unknown; meta?: { target?: unknown } };
  if (e.code !== 'P2002') return false;
  const target = e.meta?.target;
  const t = Array.isArray(target) ? target.join(',') : String(target ?? '');
  return /number/.test(t);
}

/** `tx.ticket.create(...)` with a provisional number; a (practically impossible) collision reruns the transaction. */
export async function createWithProvisionalNumber<T>(create: (number: number) => Promise<T>): Promise<T> {
  try {
    return await create(provisionalTicketNumber());
  } catch (err) {
    if (isTicketNumberConflict(err)) throw new TxRetryError('provisional ticket number collided');
    throw err;
  }
}

/** Takes the shop's next number and writes it to the (provisionally numbered) ticket: ONE statement, last in the tx. */
export async function assignTicketNumber(tx: RawSqlTx, shopId: string, ticketId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ number: number }[]>`
    WITH n AS (
      UPDATE "shop_ticket_settings"
         SET "nextNumber" = "nextNumber" + 1, "updatedAt" = CURRENT_TIMESTAMP
       WHERE "shopId" = ${shopId}
      RETURNING "nextNumber" - 1 AS "number"
    )
    UPDATE "tickets" t SET "number" = n."number"
      FROM n
     WHERE t."shopId" = ${shopId} AND t."id" = ${ticketId} AND t."number" < 0
    RETURNING t."number"`;
  const n = rows[0]?.number;
  if (n === undefined) {
    // No settings row, or no provisional ticket: either way the transaction must not commit (the counter rolls back).
    throw new TicketSettingsMissingError(`Could not number ticket ${ticketId} of shop ${shopId} (no ticket settings, or the ticket is already numbered)`);
  }
  return Number(n);
}

/**
 * Seeds the default ticket statuses (contracts DEFAULT_TICKET_STATUSES, mirrored in SQL by
 * app_ensure_ticket_defaults) and the ShopTicketSettings row for a shop, if missing. Idempotent.
 * Call it in the shop-creation transaction (RLS: the transaction's shop must be `shopId`).
 */
export async function ensureTicketDefaults(tx: RawSqlTx, shopId: string): Promise<void> {
  // $executeRaw: the function returns void, which $queryRaw cannot deserialise.
  await tx.$executeRaw`SELECT app_ensure_ticket_defaults(${shopId})`;
}

/**
 * What TicketEvent.data stores per type. Ids only, resolved at read time into the contract's
 * `TicketTimelineItem` (StatusRef, UserRef, TicketLink, ...) so renames show everywhere and erased customers show as
 * "Erased customer". Never store customer names/phones/emails, IMEI/serial or a passcode here: the timeline is
 * append-only and is kept on erasure.
 */
export interface TicketEventDataByType {
  created: { statusId: string; warrantyOfTicketId: string | null };
  /** `TicketEvent.noteId` holds the note when one was required/added with the change. */
  /** `reason` (Sprint 3): set on SYSTEM moves caused by a quote ("Status changed by system: quote sent"). */
  status_changed: { fromStatusId: string; toStatusId: string; notifyPending: boolean; reason?: 'quote_sent' | 'quote_approved' | 'quote_declined' };
  assigned: { fromUserId: string | null; toUserId: string | null };
  /** field ∈ contracts TICKET_EDITABLE_FIELDS; checklist changes are listed per item ("checklist.SCREEN"). */
  fields_changed: { changes: { field: string; before: unknown; after: unknown }[] };
  /** Device label ("Apple iPhone 13") is snapshotted: brand/model survive erasure. */
  device_changed: { from: { deviceId: string; label: string }; to: { deviceId: string; label: string } };
  /** Customer names are resolved at read time (never snapshotted). */
  customer_changed: { fromCustomerId: string; toCustomerId: string };
  /** `TicketEvent.noteId` = the note. */
  note_added: Record<string, never>;
  note_edited: Record<string, never>;
  cancelled: { statusId: string; reason: string; note: string | null; returnedConfirmed: boolean };
  reopened: { fromStatusId: string; toStatusId: string; reason: string; passcodeWasDeleted: boolean };
  warranty_linked: { ticketId: string; role: 'warranty' | 'original' };
  passcode_deleted: { reason: 'closed' };
  /**
   * Sprint 3 A (photos): ONE event per uploader per ticket per 60 s batch (PH1.6). Events are append-only, so the
   * batch is derived at read time: the uploader's photos on the ticket created in [event.createdAt, +60 s).
   */
  attachment_added: { firstAttachmentId: string };
  /** Sprint 3 B: points at the message (rendered with its current status). */
  message_sent: { messageId: string };
  message_received: { messageId: string };
  public_link_shared: { via: 'COPIED' | 'MESSAGE' | 'PRINT' };
  public_link_revoked: { reason: 'staff_reset' | 'customer_erased' };
  /**
   * Sprint 3 A: a quote revision was created to be sent. This row IS the hand-off to the messaging side, which
   * delivers it (`channel` = the channel staff asked for, null = first usable; `copyOnly` = no message) and fills
   * `quote_revisions.sentVia/sentAt/messageId`. `total` is Money.
   */
  approval_requested: {
    revisionId: string;
    revisionNumber: number;
    total: { amountMinor: number; currency: string };
    sentVia: string | null;
    channel: string | null;
    messageId: string | null;
    expiresAt: string;
    copyOnly: boolean;
    sendAt: 'now' | 'quiet_end';
  };
  /** Sprint 3 A (staff decisions) and B (public page decisions, actor null). */
  approval_decided: {
    revisionId: string;
    revisionNumber: number;
    decision: 'APPROVED' | 'DECLINED';
    channel: 'LINK' | 'PHONE' | 'IN_PERSON';
    via: string | null;
    reason: string | null;
    signerName: string | null;
  };
  /** Sprint 3 A lines; `total` is the line's Money. */
  item_added: {
    itemId: string;
    kind: 'SERVICE' | 'PART' | 'CUSTOM';
    description: string;
    quantity: number;
    total: { amountMinor: number; currency: string };
    parentItemId: string | null;
    isCustom: boolean;
    /** Sprint 4 TP1.5: stock moved by the add (negative = taken out). */
    stockDelta?: number;
  };
  item_removed: {
    itemId: string;
    kind: 'SERVICE' | 'PART' | 'CUSTOM';
    description: string;
    total: { amountMinor: number; currency: string };
    removedIncludedCount: number;
    /** Sprint 4 TP2: units returned to stock; `stockNotReturned` = consumed units kept out. */
    stockDelta?: number;
    stockNotReturned?: boolean;
  };
  payment_recorded: Record<string, unknown>;
  item_changed: {
    itemId: string;
    description: string;
    changes: { field: string; before: unknown; after: unknown }[];
    reason: string | null;
    /** Sprint 4 TP2: stock moved by a quantity change; `stockNotReturned` = a decrease kept out of stock. */
    stockDelta?: number;
    stockNotReturned?: boolean;
  };
  attachment_deleted: { attachmentId: string; kind: 'PHOTO' | 'SIGNATURE' | 'LOGO'; reason: string };
  attachment_visibility_changed: { attachmentId: string; from: 'INTERNAL' | 'CUSTOMER'; to: 'INTERNAL' | 'CUSTOMER' };
  signature_captured: { attachmentId: string; context: 'INTAKE' | 'PICKUP' | 'QUOTE'; signerName: string | null; termsVersionNumber: number | null };
  /** "Printed intake receipt" / "Reprinted intake receipt (copy 2)". */
  printed: { document: 'intake_receipt' | 'device_label'; format: string; copy: number; copies: number };
  /** Sprint 7: an imported open repair's first event (no `created`, so the outbox never plans a message). */
  imported: { externalRef: string; originalCheckedInAt: string | null; importBatchId: string };
}
export type TicketEventKind = keyof TicketEventDataByType;
