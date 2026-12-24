/**
 * Row locks for Sprint 2+ writes, in ONE order (documented in packages/db/README.md, "Lock order"):
 *
 *   1. shops row             lockShop (settings/staff/status config only; ticket config takes FOR NO KEY UPDATE)
 *   2. ticket_statuses       FOR SHARE when a ticket moves into (or closes from) a status, FOR UPDATE when the
 *                            status itself changes (category/name/hidden)
 *   3. customers             FOR UPDATE, sorted by id
 *   4. tickets               FOR NO KEY UPDATE (writes) or FOR SHARE (reads that must not race a write), sorted by id
 *   5. devices               FOR UPDATE, sorted by id
 *   6. shop_ticket_settings  the ticket number counter (check-in, last)
 *
 * A transaction may skip levels but never takes a lock of an earlier level after one of a later level. Ids are
 * read first without a lock when needed (e.g. a ticket's customer), the locks are taken top-down, and the row is
 * read again: if it changed in between, `TxRetryError` reruns the transaction (PrismaService.forShop).
 *
 * Every helper is its own statement, so under READ COMMITTED the next statement sees what the previous holder of the
 * lock committed.
 */
import type { ScopedTx } from '@repairos/db';

const sortedIds = (ids: Iterable<string | null | undefined>): string[] =>
  [...new Set([...ids].filter((x): x is string => typeof x === 'string' && x.length > 0))].sort();

/** Level 2. `share`: a ticket is about to reference the status; `update`: the status row itself changes. */
export async function lockStatuses(tx: ScopedTx, statusIds: Iterable<string | null | undefined>, mode: 'share' | 'update'): Promise<void> {
  const ids = sortedIds(statusIds);
  if (ids.length === 0) return;
  if (mode === 'update') {
    await tx.$queryRaw`
      SELECT "id" FROM "ticket_statuses" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
      ORDER BY "id" COLLATE "C" FOR UPDATE`;
  } else {
    await tx.$queryRaw`
      SELECT "id" FROM "ticket_statuses" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
      ORDER BY "id" COLLATE "C" FOR SHARE`;
  }
}

/** Level 3. */
export async function lockCustomers(tx: ScopedTx, customerIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(customerIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "customers" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

/**
 * Level 4. `update` is FOR NO KEY UPDATE: it serialises ticket writes (and conflicts with FOR SHARE) but not with the
 * KEY SHARE that inserting a note/event/warranty ticket takes on the ticket through its foreign key.
 */
export async function lockTickets(tx: ScopedTx, ticketIds: Iterable<string | null | undefined>, mode: 'update' | 'share'): Promise<void> {
  const ids = sortedIds(ticketIds);
  if (ids.length === 0) return;
  if (mode === 'update') {
    await tx.$queryRaw`
      SELECT "id" FROM "tickets" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
      ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE`;
  } else {
    await tx.$queryRaw`
      SELECT "id" FROM "tickets" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
      ORDER BY "id" COLLATE "C" FOR SHARE`;
  }
}

/**
 * Level 4 for a status re-categorisation (caller holds the status FOR UPDATE, so no ticket can enter it meanwhile):
 * every ticket in the status, sorted, before the FK cascade rewrites them (the cascade would lock them in scan order).
 */
export async function lockTicketsInStatus(tx: ScopedTx, statusId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "tickets" WHERE "statusId" = ${statusId} AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE`;
}

/** Level 5. */
export async function lockDevices(tx: ScopedTx, deviceIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(deviceIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "devices" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

// ---------- Sprint 4 levels (packages/db/README.md "Sprint 4 lock order additions") ----------
// 4f products and 4g stock_levels are taken by `applyStockMovements` (@repairos/db); take these first.

/** Level 4c. */
export async function lockSuppliers(tx: ScopedTx, supplierIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(supplierIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "suppliers" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

/** Level 4d (one PO). Returns false when it is not this shop's. */
export async function lockPurchaseOrder(tx: ScopedTx, purchaseOrderId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "purchase_orders" WHERE "id" = ${purchaseOrderId} AND "shopId" = app_current_shop_id() FOR NO KEY UPDATE`;
  return rows.length > 0;
}

/** Level 4d (one stock count). Returns false when it is not this shop's. */
export async function lockStockCount(tx: ScopedTx, countId: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "stock_counts" WHERE "id" = ${countId} AND "shopId" = app_current_shop_id() FOR NO KEY UPDATE`;
  return rows.length > 0;
}

/** Level 4e: every line of the PO, sorted. */
export async function lockPurchaseOrderLines(tx: ScopedTx, purchaseOrderId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "purchase_order_lines" WHERE "purchaseOrderId" = ${purchaseOrderId} AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

/** Level 4e: every line of the count, sorted. */
export async function lockStockCountLines(tx: ScopedTx, countId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT "id" FROM "stock_count_lines" WHERE "countId" = ${countId} AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

/** Level 4f outside the stock helper (product cost correction, tracking switch), same mode as the helper. */
export async function lockProducts(tx: ScopedTx, productIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(productIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "products" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Sprint 5 (POS & money). Levels in packages/db/README.md "Sprint 5 lock order": 0c sales_idempotency_keys (claimed
// first, `claimSalesIdempotencyKey`), 1c registers, 1d register_sessions, 3 customers (KEY SHARE for money rows),
// 4b-1 invoices, 4b-2 lines/payments/refunds (inserts only), 6c shop_sales_settings (document number, last).
// ---------------------------------------------------------------------------------------------------------------------

/** Level 1c. Register edits/archive and session open (the session number is max + 1 under this lock). */
export async function lockRegisters(tx: ScopedTx, registerIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(registerIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "registers" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR UPDATE`;
}

/**
 * Level 1d. `share`: money is recorded in the session (checkout, deposit, payment, refund, void, cash movement) — many
 * at once, but none while it closes; `update`: close, count attempts, manager note. Returns the session's status
 * (null = not found in this shop) so the caller can refuse with REGISTER_SESSION_CLOSED under the lock.
 */
export async function lockRegisterSession(tx: ScopedTx, sessionId: string, mode: 'share' | 'update'): Promise<{ status: string; registerId: string } | null> {
  const rows =
    mode === 'update'
      ? await tx.$queryRaw<{ status: string; registerId: string }[]>`
          SELECT "status", "registerId" FROM "register_sessions" WHERE "id" = ${sessionId} AND "shopId" = app_current_shop_id() FOR UPDATE`
      : await tx.$queryRaw<{ status: string; registerId: string }[]>`
          SELECT "status", "registerId" FROM "register_sessions" WHERE "id" = ${sessionId} AND "shopId" = app_current_shop_id() FOR SHARE`;
  return rows[0] ?? null;
}

/**
 * Level 3 for money writes: KEY SHARE on the customer an invoice / payment / credit note will reference. The FK would
 * take the same lock at insert time (after tickets, out of order); taking it here first keeps the order and makes a
 * concurrent erase (customer FOR UPDATE) wait for the sale, or the sale wait for the erase.
 */
export async function lockCustomersKeyShare(tx: ScopedTx, customerIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(customerIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "customers" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR KEY SHARE`;
}

/**
 * Level 4b-1 (after tickets 4 and ticket items 4b, before products 4f): FOR NO KEY UPDATE on the invoices a payment,
 * refund or void changes. Inserting payments/refunds takes KEY SHARE through the FK, which this does not block.
 */
export async function lockInvoices(tx: ScopedTx, invoiceIds: Iterable<string | null | undefined>): Promise<void> {
  const ids = sortedIds(invoiceIds);
  if (ids.length === 0) return;
  await tx.$queryRaw`
    SELECT "id" FROM "invoices" WHERE "id" = ANY(${ids}::text[]) AND "shopId" = app_current_shop_id()
    ORDER BY "id" COLLATE "C" FOR NO KEY UPDATE`;
}

/** Level 6c: the sales settings row (settings edits; document numbers use nextInvoiceNumber / nextCreditNoteNumber). */
export async function lockSalesSettings(tx: ScopedTx): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "shop_sales_settings" WHERE "shopId" = app_current_shop_id() FOR UPDATE`;
}
