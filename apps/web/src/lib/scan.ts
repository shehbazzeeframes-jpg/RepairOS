/**
 * Scan anywhere (spec sprint3 §8 step 5): a scanned label → the ticket to open. Any 0–5 letter
 * prefix is accepted (`parseTicketNumberQuery`, B18), so labels printed before a prefix change still
 * work; the API's global search decides which ticket it is (`exactMatch`).
 */
import { parseTicketNumberQuery, type GlobalSearchResponse } from '@repairos/contracts';

export type ScanResult =
  | { kind: 'open'; ticketId: string; label: string }
  | { kind: 'already-open'; label: string }
  | { kind: 'not-found'; label: string }
  | { kind: 'not-a-ticket'; label: string };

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
