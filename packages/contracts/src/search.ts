import { z } from 'zod';
import { SearchInvoiceResult } from './sales';
import { IsoDateTime, QueryBoolean, SearchText } from './common';
import { CustomerKind } from './customers';
import { DeviceType } from './devices';
import { SearchProductResult } from './inventory';
import { StatusRef } from './ticket-statuses';

/**
 * Global search / command palette (Sprint 2 story §7 GS1).
 *
 * GET /api/search?q=&limit= · permission: signed in with an active shop; each group is filled only when the caller
 * has its permission (`tickets.view` → tickets; `customers.view` → customers and devices), else [] → 200
 * `GlobalSearchResponse`. p95 < 200 ms.
 * - Tickets (≤ limit): number (`parseTicketNumberQuery`), customer name/phone, IMEI/serial.
 * - Customers (≤ limit): name/phone/email; archived excluded unless `includeArchived=true` (R5, check-in); erased
 *   never match by name/phone.
 * - Devices (≤ limit): IMEI/serial; opens `latestTicket` or the customer.
 * - `exactMatch`: the query equals a ticket number, a full IMEI or a full serial → Enter jumps straight there
 *   (barcode-scanner friendly).
 * Errors: 400 VALIDATION_FAILED (q shorter than 2).
 * Web: `/` (not typing) or ⌘K/Ctrl+K opens; debounce 200 ms; Recent = last 10 opened tickets/customers per
 * user+shop in browser storage (`recentItemsKey`), cleared on sign-out; "See all ticket results" →
 * /tickets?view=all&q=….
 */
export const GlobalSearchQuery = z.object({
  q: SearchText,
  limit: z.coerce.number().int().min(1).max(10).default(5),
  /**
   * R5: also return archived customers (each flagged with `archivedAt`), for check-in's customer search
   * ("Restore and use"). Default false: the command palette never shows archived customers. Erased never match.
   */
  includeArchived: QueryBoolean,
});
export type GlobalSearchQuery = z.infer<typeof GlobalSearchQuery>;

export const SearchTicketResult = z.object({
  id: z.string(),
  numberLabel: z.string(),
  customerDisplayName: z.string(),
  deviceLabel: z.string(),
  status: StatusRef,
  /** Sprint 7 (contract ask 14): an imported ticket's old number ("Previous system #4512"); search matches it exactly. */
  externalRef: z.string().nullable().optional(),
});
export type SearchTicketResult = z.infer<typeof SearchTicketResult>;

export const SearchCustomerResult = z.object({
  id: z.string(),
  kind: CustomerKind,
  displayName: z.string(),
  primaryPhone: z.string().nullable(),
  email: z.string().nullable(),
  /** R5: non-null only with `includeArchived=true` (archived customer: offer "Restore and use"). */
  archivedAt: IsoDateTime.nullable(),
});
export type SearchCustomerResult = z.infer<typeof SearchCustomerResult>;

export const SearchDeviceResult = z.object({
  id: z.string(),
  type: DeviceType,
  /** "Apple iPhone 13" */
  label: z.string(),
  imei: z.string().nullable(),
  serial: z.string().nullable(),
  customer: z.object({ id: z.string(), displayName: z.string() }),
  latestTicket: z.object({ id: z.string(), numberLabel: z.string() }).nullable(),
});
export type SearchDeviceResult = z.infer<typeof SearchDeviceResult>;

export const GlobalSearchResponse = z.object({
  tickets: z.array(SearchTicketResult),
  customers: z.array(SearchCustomerResult),
  devices: z.array(SearchDeviceResult),
  /**
   * Sprint 4 BC2.1 (`inventory.view`): exact barcode/SKU hits first (`isExactMatch`), then fuzzy name/SKU matches,
   * shown below tickets and customers. Absent until the API fills it, and without `inventory.view`. Enter on a single
   * `isExactMatch` product opens it when `exactMatch` is null (tickets win, C25).
   */
  products: z.array(SearchProductResult).optional(),
  /**
   * Sprint 5 (§10.2, contract ask 15, `pos.sell`): invoice and credit-note numbers (any prefix,
   * `parseDocumentNumberQuery`); an exact number first (`isExactMatch`). Absent without `pos.sell`.
   */
  invoices: z.array(SearchInvoiceResult).optional(),
  /** Where Enter jumps for an exact ticket number / full IMEI / full serial; null otherwise. */
  exactMatch: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('ticket'), ticketId: z.string() }),
      z.object({ kind: z.literal('device'), deviceId: z.string(), customerId: z.string(), ticketId: z.string().nullable() }),
      /** Sprint 5 (E38): an exact invoice / credit-note number. */
      z.object({ kind: z.literal('invoice'), invoiceId: z.string() }),
      z.object({ kind: z.literal('credit_note'), refundId: z.string() }),
    ])
    .nullable(),
});
export type GlobalSearchResponse = z.infer<typeof GlobalSearchResponse>;

export const GLOBAL_SEARCH_PATH = '/api/search';
export const GLOBAL_SEARCH_DEBOUNCE_MS = 200;
export const LIST_SEARCH_DEBOUNCE_MS = 250;
export const RECENT_ITEMS_MAX = 10;

/** Browser-storage key for Recent items (A19): per user + shop. */
export function recentItemsKey(userId: string, shopId: string): string {
  return `repairos:recent:${userId}:${shopId}`;
}

/** A Recent entry kept in browser storage (entries that now 404 are dropped). */
export const RecentItem = z.object({
  kind: z.enum(['ticket', 'customer']),
  id: z.string(),
  label: z.string(),
  openedAt: z.string(),
});
export type RecentItem = z.infer<typeof RecentItem>;
