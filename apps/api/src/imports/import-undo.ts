/**
 * Sprint 7 §3.3.5 (G17): may this batch be undone? Recomputed on every read and again, under locks, by the undo job.
 * Undo hard-deletes what the batch created, so anything that would lose real work blocks it:
 *  - CUSTOMERS_USED: a created customer was edited, archived/erased, or got other tickets, devices, invoices,
 *    payments, refunds, messages, status links or consent changes;
 *  - DEVICES_USED: a created device was edited, archived, got a passcode or another ticket;
 *  - TICKETS_CHANGED: a created ticket has any event other than `imported`, notes/lines not from the import, photos,
 *    signatures, messages, quotes, links, invoice lines, payments, refunds, stock movements or warranty tickets;
 *  - LATER_TICKET (ticket batches): a ticket outside the batch took a number at or after the batch's first number
 *    (deleting would leave gaps in the gapless sequence);
 *  - READ_ONLY, EXPIRED (7 days after completion), NOT_COMPLETED.
 */
import { IMPORT_UNDO_DAYS, type ImportUndoBlocker, type ImportUndoState, formatTicketNumber } from '@repairos/contracts';
import { Prisma, type ScopedTx } from '@repairos/db';

export interface UndoBatch {
  id: string;
  kind: string;
  status: string;
  completedAt: Date | null;
  ticketNumberFrom: number | null;
  ticketNumberTo: number | null;
}

export const undoUntil = (b: Pick<UndoBatch, 'completedAt'>) => (b.completedAt ? new Date(b.completedAt.getTime() + IMPORT_UNDO_DAYS * 86_400_000) : null);

const plural = (n: number, one: string, many: string) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export async function undoState(tx: ScopedTx, b: UndoBatch, opts: { now: Date; readOnly: boolean; prefix: string }): Promise<ImportUndoState> {
  const [deletes] = await tx.$queryRaw<{ customers: number; devices: number; tickets: number }[]>`
    SELECT (SELECT count(*)::int FROM "customers" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "customers",
           (SELECT count(*)::int FROM "devices" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "devices",
           (SELECT count(*)::int FROM "tickets" WHERE "shopId" = app_current_shop_id() AND "importBatchId" = ${b.id}) AS "tickets"`;
  const counts = { customers: Number(deletes?.customers ?? 0), devices: Number(deletes?.devices ?? 0), tickets: Number(deletes?.tickets ?? 0) };
  if (b.status === 'UNDONE' || b.status === 'UNDOING') return { allowed: false, until: null, blockers: [], deletes: counts };
  const until = undoUntil(b);
  const blockers: ImportUndoBlocker[] = [];
  if (b.status !== 'COMPLETED' && b.status !== 'COMPLETED_WITH_ERRORS') {
    blockers.push({ code: 'NOT_COMPLETED', count: 0, text: 'Undo is available once the import has finished.', examples: [] });
    return { allowed: false, until: until?.toISOString() ?? null, blockers, deletes: counts };
  }
  if (until && opts.now.getTime() > until.getTime()) {
    blockers.push({ code: 'EXPIRED', count: 0, text: `Undo was available for ${IMPORT_UNDO_DAYS} days after the import.`, examples: [] });
  }
  if (opts.readOnly) blockers.push({ code: 'READ_ONLY', count: 0, text: 'Your shop is read-only. Subscribe to undo this import.', examples: [] });
  blockers.push(...(await usedBlockers(tx, b, opts.prefix)));
  return { allowed: blockers.length === 0, until: until?.toISOString() ?? null, blockers, deletes: counts };
}

/**
 * "Used since the import" for a customer `c` the batch created. Shared by the blockers and the undo job, which runs it
 * again per chunk under the row locks (a customer used while the undo runs is kept, not deleted).
 */
export function customerUsedSql(batchId: string): Prisma.Sql {
  return Prisma.sql`(
       c."version" > 1 OR c."archivedAt" IS NOT NULL OR c."erasedAt" IS NOT NULL
       OR EXISTS (SELECT 1 FROM "tickets" t WHERE t."shopId" = c."shopId" AND t."customerId" = c."id" AND t."importBatchId" IS DISTINCT FROM ${batchId})
       OR EXISTS (SELECT 1 FROM "devices" d WHERE d."shopId" = c."shopId" AND d."customerId" = c."id" AND d."importBatchId" IS DISTINCT FROM ${batchId})
       OR EXISTS (SELECT 1 FROM "invoices" i WHERE i."shopId" = c."shopId" AND i."customerId" = c."id")
       OR EXISTS (SELECT 1 FROM "payments" p WHERE p."shopId" = c."shopId" AND p."customerId" = c."id")
       OR EXISTS (SELECT 1 FROM "refunds" r WHERE r."shopId" = c."shopId" AND r."customerId" = c."id")
       OR EXISTS (SELECT 1 FROM "messages" m WHERE m."shopId" = c."shopId" AND m."customerId" = c."id")
       OR EXISTS (SELECT 1 FROM "public_ticket_links" l WHERE l."shopId" = c."shopId" AND l."customerId" = c."id")
       OR EXISTS (SELECT 1 FROM "customer_consent_events" e WHERE e."shopId" = c."shopId" AND e."customerId" = c."id" AND e."createdAt" > c."createdAt" + interval '1 minute')
     )`;
}

/** "Used since the import" for a device `d` the batch created. */
export function deviceUsedSql(batchId: string): Prisma.Sql {
  return Prisma.sql`(
       d."updatedAt" > d."createdAt" + interval '2 seconds' OR d."archivedAt" IS NOT NULL OR d."passcodeSetAt" IS NOT NULL
       OR EXISTS (SELECT 1 FROM "tickets" t WHERE t."shopId" = d."shopId" AND t."deviceId" = d."id" AND t."importBatchId" IS DISTINCT FROM ${batchId})
     )`;
}

/** The data blockers (no time / billing checks). Also run by the undo job under its locks. */
export async function usedBlockers(tx: ScopedTx, b: UndoBatch, prefix: string): Promise<ImportUndoBlocker[]> {
  const out: ImportUndoBlocker[] = [];
  const customers = await tx.$queryRaw<{ id: string; label: string; n: number }[]>`
    SELECT c."id", c."displayName" AS "label", count(*) OVER ()::int AS "n" FROM "customers" c
     WHERE c."shopId" = app_current_shop_id() AND c."importBatchId" = ${b.id} AND (
       ${customerUsedSql(b.id)}
     )
     ORDER BY c."displayName", c."id" LIMIT 3`;
  if (customers.length) {
    const n = Number(customers[0]!.n);
    out.push({
      code: 'CUSTOMERS_USED',
      count: n,
      text: `${plural(n, 'customer has', 'customers have')} been used since the import (edited, new tickets, invoices or messages).`,
      examples: customers.map((c) => ({ id: c.id, label: c.label, href: `/customers/${c.id}` })),
    });
  }
  const devices = await tx.$queryRaw<{ id: string; customerId: string; label: string; n: number }[]>`
    SELECT d."id", d."customerId", trim(d."brand" || ' ' || d."model") AS "label", count(*) OVER ()::int AS "n" FROM "devices" d
     WHERE d."shopId" = app_current_shop_id() AND d."importBatchId" = ${b.id} AND (
       ${deviceUsedSql(b.id)}
     )
     ORDER BY d."createdAt", d."id" LIMIT 3`;
  if (devices.length) {
    const n = Number(devices[0]!.n);
    out.push({
      code: 'DEVICES_USED',
      count: n,
      text: `${plural(n, 'device has', 'devices have')} been edited or used for another repair since the import.`,
      examples: devices.map((d) => ({ id: d.id, label: d.label, href: `/customers/${d.customerId}` })),
    });
  }
  const tickets = await tx.$queryRaw<{ id: string; number: number; n: number }[]>`
    SELECT t."id", t."number", count(*) OVER ()::int AS "n" FROM "tickets" t
     WHERE t."shopId" = app_current_shop_id() AND t."importBatchId" = ${b.id} AND (
       t."version" > 1
       OR EXISTS (SELECT 1 FROM "ticket_events" e WHERE e."shopId" = t."shopId" AND e."ticketId" = t."id" AND e."type"::text <> 'imported')
       OR EXISTS (SELECT 1 FROM "ticket_notes" n WHERE n."shopId" = t."shopId" AND n."ticketId" = t."id" AND n."importBatchId" IS DISTINCT FROM ${b.id})
       OR EXISTS (SELECT 1 FROM "ticket_items" i WHERE i."shopId" = t."shopId" AND i."ticketId" = t."id" AND i."importBatchId" IS DISTINCT FROM ${b.id})
       OR EXISTS (SELECT 1 FROM "attachments" a WHERE a."shopId" = t."shopId" AND a."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "messages" m WHERE m."shopId" = t."shopId" AND m."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "quote_revisions" q WHERE q."shopId" = t."shopId" AND q."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "public_ticket_links" l WHERE l."shopId" = t."shopId" AND l."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "invoice_lines" il WHERE il."shopId" = t."shopId" AND il."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "payments" p WHERE p."shopId" = t."shopId" AND p."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "refunds" r WHERE r."shopId" = t."shopId" AND r."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "stock_movements" s WHERE s."shopId" = t."shopId" AND s."ticketId" = t."id")
       OR EXISTS (SELECT 1 FROM "tickets" w WHERE w."shopId" = t."shopId" AND w."warrantyOfTicketId" = t."id")
     )
     ORDER BY t."number" LIMIT 3`;
  if (tickets.length) {
    const n = Number(tickets[0]!.n);
    out.push({
      code: 'TICKETS_CHANGED',
      count: n,
      text: `${plural(n, 'imported repair has', 'imported repairs have')} been worked on since the import (status, notes, lines, photos, messages or payments).`,
      examples: tickets.map((t) => ({ id: t.id, label: formatTicketNumber(prefix, Number(t.number)), href: `/tickets/${t.id}` })),
    });
  }
  if (b.ticketNumberFrom !== null) {
    const later = await tx.$queryRaw<{ id: string; number: number; n: number }[]>`
      SELECT t."id", t."number", count(*) OVER ()::int AS "n" FROM "tickets" t
       WHERE t."shopId" = app_current_shop_id() AND t."number" >= ${b.ticketNumberFrom}::int AND t."importBatchId" IS DISTINCT FROM ${b.id}
       ORDER BY t."number" LIMIT 3`;
    if (later.length) {
      const n = Number(later[0]!.n);
      out.push({
        code: 'LATER_TICKET',
        count: n,
        text: `${plural(n, 'ticket was', 'tickets were')} numbered after the import. Undoing would leave gaps in your ticket numbers.`,
        examples: later.map((t) => ({ id: t.id, label: formatTicketNumber(prefix, Number(t.number)), href: `/tickets/${t.id}` })),
      });
    }
  }
  return out;
}
