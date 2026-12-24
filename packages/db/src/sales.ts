import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { RawSqlTx } from './tickets';

/**
 * Sprint 5 POS & money helpers (docs/stories/sprint5-pos-and-money.md). Money records are immutable (CLAUDE.md rule 4,
 * README "Sprint 5: money records"): the app role can only INSERT invoices / lines / payments / credit notes; the only
 * invoice UPDATEs are the void columns (set once) and the cached balance columns, which the `invoices_guard` trigger
 * always recomputes from the immutable rows. Lock order: README "Sprint 5 lock order".
 */

/** Same values as contracts SALES_IDEMPOTENCY_SCOPES (sales_idempotency_keys_scope_check). */
export const SALES_IDEMPOTENCY_SCOPES_DB = [
  'register.open',
  'register.cash_movement',
  'register.close',
  'sales.checkout',
  'sales.deposit',
  'sales.payment',
  'sales.void',
  'sales.refund',
  'sales.deposit_refund',
  'ticket.cancel_deposit',
  'ticket.collect_unpaid',
] as const;
export type SalesIdempotencyScopeDb = (typeof SALES_IDEMPOTENCY_SCOPES_DB)[number];

/** Creates the shop's ShopSalesSettings row and "Main register" if missing (idempotent; shop-creation transaction). */
export async function ensureSalesDefaults(tx: RawSqlTx, shopId: string): Promise<void> {
  await tx.$executeRaw`SELECT app_ensure_sales_defaults(${shopId})`;
}

async function nextSettingsNumber(tx: RawSqlTx, shopId: string, kind: 'invoice' | 'credit_note'): Promise<{ number: number; prefix: string }> {
  const rows =
    kind === 'invoice'
      ? await tx.$queryRaw<{ number: number; prefix: string }[]>`
          UPDATE "shop_sales_settings" SET "nextInvoiceNumber" = "nextInvoiceNumber" + 1, "updatedAt" = now() AT TIME ZONE 'UTC'
           WHERE "shopId" = ${shopId}
          RETURNING "nextInvoiceNumber" - 1 AS "number", "invoicePrefix" AS "prefix"`
      : await tx.$queryRaw<{ number: number; prefix: string }[]>`
          UPDATE "shop_sales_settings" SET "nextCreditNoteNumber" = "nextCreditNoteNumber" + 1, "updatedAt" = now() AT TIME ZONE 'UTC'
           WHERE "shopId" = ${shopId}
          RETURNING "nextCreditNoteNumber" - 1 AS "number", "creditNotePrefix" AS "prefix"`;
  const row = rows[0];
  if (!row) throw new Error(`No sales settings for shop ${shopId} (run ensureSalesDefaults)`);
  return { number: Number(row.number), prefix: row.prefix };
}

/**
 * Gapless invoice numbers (E1): `UPDATE … RETURNING` on shop_sales_settings, lock level 6c — call it LAST, right before
 * inserting the invoice, so a failure earlier in the transaction rolls the number back with everything else and
 * concurrent checkouts serialise only on this short tail. Returns the number and the prefix to snapshot
 * (contracts `formatDocumentNumber(prefix, number)` → numberDisplay).
 */
export function nextInvoiceNumber(tx: RawSqlTx, shopId: string): Promise<{ number: number; prefix: string }> {
  return nextSettingsNumber(tx, shopId, 'invoice');
}

/** Gapless credit-note numbers (E17), same rules as `nextInvoiceNumber`. Deposit refunds take no number. */
export function nextCreditNoteNumber(tx: RawSqlTx, shopId: string): Promise<{ number: number; prefix: string }> {
  return nextSettingsNumber(tx, shopId, 'credit_note');
}

/**
 * Next session number of a register (1..n). Call while holding the register row lock (`lockRegisters`, level 1c): the
 * unique (shopId, registerId, number) index backs it up.
 */
export async function nextRegisterSessionNumber(tx: RawSqlTx, shopId: string, registerId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number }[]>`
    SELECT coalesce(max("number"), 0)::int + 1 AS n FROM "register_sessions" WHERE "shopId" = ${shopId} AND "registerId" = ${registerId}`;
  return Number(rows[0]?.n ?? 1);
}

export interface InvoiceCachedBalance {
  paidMinor: number;
  creditedMinor: number;
  refundedMinor: number;
  balanceDueMinor: number;
  status: string;
}

/**
 * E21: refreshes the invoice's cached columns after payments / credit notes / a void were written in the transaction
 * and returns them. A no-op UPDATE: the `invoices_guard` trigger recomputes every cached column (SQL
 * `app_invoice_compute`, mirror of contracts `invoiceBalance`). Hold the invoice row lock (`lockInvoices`, 4b-1).
 */
export async function recomputeInvoiceBalance(tx: RawSqlTx, invoiceId: string): Promise<InvoiceCachedBalance> {
  const rows = await tx.$queryRaw<InvoiceCachedBalance[]>`
    UPDATE "invoices" SET "status" = "status" WHERE "id" = ${invoiceId} AND "shopId" = app_current_shop_id()
    RETURNING "paidMinor", "creditedMinor", "refundedMinor", "balanceDueMinor", "status"`;
  const row = rows[0];
  if (!row) throw new Error(`Invoice ${invoiceId} not found`);
  return {
    paidMinor: Number(row.paidMinor),
    creditedMinor: Number(row.creditedMinor),
    refundedMinor: Number(row.refundedMinor),
    balanceDueMinor: Number(row.balanceDueMinor),
    status: row.status,
  };
}

/**
 * §5.4.6: refreshes tickets.invoiceId / depositMinor / balanceDueMinor / paymentState (no version bump) from the money
 * rows. Call after `recomputeInvoiceBalance`, holding the tickets' row locks (level 4). Returns the rows updated.
 */
export async function recomputeTicketPayment(tx: RawSqlTx, ticketIds: readonly string[]): Promise<number> {
  if (ticketIds.length === 0) return 0;
  const ids = [...new Set(ticketIds)].sort();
  const rows = await tx.$queryRaw<{ n: number }[]>`SELECT app_recompute_ticket_payment(${ids}::text[]) AS n`;
  return Number(rows[0]?.n ?? 0);
}

/** Unlinks an erased customer from the shop's invoices, payments and credit notes (R4; bill-to snapshot kept). */
export interface EraseCustomerSalesCounts {
  invoices: number;
  payments: number;
  creditNotes: number;
}

export async function eraseCustomerSales(tx: RawSqlTx, customerId: string): Promise<EraseCustomerSalesCounts> {
  const rows = await tx.$queryRaw<{ counts: EraseCustomerSalesCounts }[]>`SELECT app_erase_customer_sales(${customerId}) AS counts`;
  return rows[0]!.counts;
}

// ---------------------------------------------------------------------------------------------------------------------
// Idempotency (R1, E29). Every money write takes its key FIRST (lock level 0c): INSERT … ON CONFLICT DO NOTHING; the
// loser of a race blocks on the winner's uncommitted row until it commits (then replays) or rolls back (then claims).
// ---------------------------------------------------------------------------------------------------------------------

/** Canonical JSON (sorted keys, undefined dropped) → sha256 hex. The same request body always hashes the same. */
export function salesRequestHash(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface StoredSalesResponse {
  status: number;
  body: unknown;
}

export type SalesIdempotencyClaim =
  /** First time: do the work, then `completeSalesIdempotencyKey` in the same transaction. */
  | { kind: 'claimed'; id: string }
  /** Same key, same request, completed: return the stored response (no new rows, no second audit event). */
  | { kind: 'replay'; response: StoredSalesResponse; resultId: string | null }
  /** Same key, different request: 422 IDEMPOTENCY_KEY_REUSED. */
  | { kind: 'mismatch' };

export interface ClaimSalesIdempotencyInput {
  shopId: string;
  userId: string;
  scope: SalesIdempotencyScopeDb;
  key: string;
  requestHash: string;
}

/**
 * Claims an idempotency key inside the money transaction (first statement, level 0c). A key that exists from an
 * aborted request never survives (it rolls back with the transaction), so "claimed but not completed" only exists
 * inside the claiming transaction.
 */
export async function claimSalesIdempotencyKey(tx: RawSqlTx, input: ClaimSalesIdempotencyInput): Promise<SalesIdempotencyClaim> {
  const id = randomUUID();
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "sales_idempotency_keys" ("id", "shopId", "userId", "scope", "key", "requestHash", "createdAt")
    VALUES (${id}, ${input.shopId}, ${input.userId}, ${input.scope}, ${input.key}, ${input.requestHash}, now() AT TIME ZONE 'UTC')
    ON CONFLICT ("shopId", "scope", "key") DO NOTHING
    RETURNING "id"`;
  if (inserted.length > 0) return { kind: 'claimed', id };
  const rows = await tx.$queryRaw<{ requestHash: string; responseJson: StoredSalesResponse | null; resultId: string | null }[]>`
    SELECT "requestHash", "responseJson", "resultId" FROM "sales_idempotency_keys"
     WHERE "shopId" = ${input.shopId} AND "scope" = ${input.scope} AND "key" = ${input.key}`;
  const row = rows[0];
  if (!row || row.requestHash !== input.requestHash || row.responseJson === null) return { kind: 'mismatch' };
  return { kind: 'replay', response: row.responseJson, resultId: row.resultId };
}

/** Stores the response of a claimed key (same transaction as the work). */
export async function completeSalesIdempotencyKey(
  tx: RawSqlTx,
  claimId: string,
  response: StoredSalesResponse,
  resultId: string | null = null,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE "sales_idempotency_keys" SET "responseJson" = ${JSON.stringify(response)}::jsonb, "resultId" = ${resultId}
     WHERE "id" = ${claimId} AND "shopId" = app_current_shop_id()`;
}

/** Drawer cash of a session (contracts `expectedCash` mirror in SQL; voided SALE cash excluded) for reports/tests. */
export async function sessionExpectedCash(tx: RawSqlTx, sessionId: string): Promise<number> {
  const rows = await tx.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT (s."openingFloatMinor"
      + coalesce((SELECT sum(CASE m."kind" WHEN 'PAY_IN' THEN m."amountMinor" ELSE -m."amountMinor" END)
                    FROM "cash_movements" m WHERE m."shopId" = s."shopId" AND m."sessionId" = s."id"), 0)
      + coalesce((SELECT sum(p."amountMinor" + p."roundingMinor") FROM "payments" p
                   LEFT JOIN "invoices" i ON i."shopId" = p."shopId" AND i."id" = p."invoiceId"
                   WHERE p."shopId" = s."shopId" AND p."sessionId" = s."id" AND p."method" = 'CASH'
                     AND NOT (p."kind" = 'SALE' AND i."voidedAt" IS NOT NULL)), 0))::int AS n
      FROM "register_sessions" s WHERE s."id" = ${sessionId} AND s."shopId" = app_current_shop_id()`);
  const n = rows[0]?.n;
  if (n === undefined) throw new Error(`Register session ${sessionId} not found`);
  return Number(n);
}
