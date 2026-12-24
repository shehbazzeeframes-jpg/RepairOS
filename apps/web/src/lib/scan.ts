/**
 * Scan anywhere (spec sprint3 §8 step 5): a scanned label → the ticket to open. Any 0–5 letter
 * prefix is accepted (`parseTicketNumberQuery`, B18), so labels printed before a prefix change still
 * work; the API's global search decides which ticket it is (`exactMatch`).
 */
import {
  parseDocumentNumberQuery,
  parseTicketNumberQuery,
  type DocumentLookupResponse,
  type GlobalSearchResponse,
  type ProductLookupResponse,
} from '@repairos/contracts';

export type ScanResult =
  | { kind: 'open'; ticketId: string; label: string }
  | { kind: 'already-open'; label: string }
  | { kind: 'not-found'; label: string }
  | { kind: 'not-a-ticket'; label: string }
  | { kind: 'product'; productId: string; name: string; isArchived: boolean }
  | { kind: 'document'; document: 'invoice' | 'credit_note'; id: string; label: string };

export interface ScanAbilities {
  tickets: boolean;
  products: boolean;
  /** Sprint 5 (spec sprint5 §17, `pos.sell`): invoice / credit-note numbers, between tickets and products. */
  invoices?: boolean;
}

/**
 * Sprint 4 scan anywhere (spec sprint4 §10.2): ticket → product → palette. The ticket step is skipped without
 * `tickets.view`, the product step without `inventory.view`.
 */
export async function resolveScanAnywhere(
  value: string,
  deps: {
    search: (q: string) => Promise<GlobalSearchResponse>;
    lookup: (code: string) => Promise<ProductLookupResponse | null>;
    document?: (code: string) => Promise<DocumentLookupResponse | null>;
  },
  currentTicketId: string | null,
  abilities: ScanAbilities,
): Promise<ScanResult> {
  const label = value.trim();
  let ticket: ScanResult = { kind: 'not-a-ticket', label };
  if (abilities.tickets) {
    ticket = await resolveScan(label, deps.search, currentTicketId);
    if (ticket.kind === 'open' || ticket.kind === 'already-open') return ticket;
  }
  if (abilities.invoices && deps.document && parseDocumentNumberQuery(label) !== null) {
    const d = await deps.document(label);
    if (d) return { kind: 'document', document: d.kind, id: d.id, label: d.numberDisplay };
  }
  if (abilities.products) {
    const p = await deps.lookup(label);
    if (p?.product) return { kind: 'product', productId: p.product.id, name: p.product.name, isArchived: p.isArchived };
    return { kind: 'not-found', label };
  }
  if (abilities.invoices && ticket.kind === 'not-a-ticket') return { kind: 'not-found', label };
  return ticket;
}

export async function resolveScan(
  value: string,
  search: (q: string) => Promise<GlobalSearchResponse>,
  currentTicketId: string | null,
): Promise<ScanResult> {
  const label = value.trim();
  if (parseTicketNumberQuery(label) === null) return { kind: 'not-a-ticket', label };
  const r = await search(label);
  const exact = r.exactMatch?.kind === 'ticket' ? r.exactMatch.ticketId : null;
  if (!exact) return { kind: 'not-found', label };
  const shown = r.tickets.find((t) => t.id === exact)?.numberLabel ?? label;
  if (exact === currentTicketId) return { kind: 'already-open', label: shown };
  return { kind: 'open', ticketId: exact, label: shown };
}

/** The open ticket's id from a pathname (`/tickets/tkt_1`), else null. */
export function ticketIdFromPath(pathname: string): string | null {
  const m = /^\/tickets\/([^/]+)$/.exec(pathname);
  return m && m[1] !== 'new' ? decodeURIComponent(m[1]!) : null;
}
