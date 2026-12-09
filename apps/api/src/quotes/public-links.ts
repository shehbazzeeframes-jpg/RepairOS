import type { ScopedTx } from '@repairos/db';

/**
 * Seam to the public status link (Sprint 3 §6.10, owned by the messaging/public side, phase B). Pricing and printing
 * need a URL for "Copy link" after a quote send (`SendQuoteResponse.approvalUrl`) and for the receipt QR code
 * (`IntakeReceiptData.statusUrl`), but never create or read `public_ticket_links` themselves.
 *
 * Phase B provides the real implementation under `PUBLIC_LINKS` (create-if-missing, `publicStatusUrl(...)`). Until
 * then `NoPublicLinks` returns null: the receipt prints no QR code and the quote send falls back to the staff ticket
 * URL (`fallbackApprovalUrl`).
 */
export interface PublicLinkProvider {
  /**
   * The ticket's public status URL, creating the link when `create` is true and none is active (inside the caller's
   * transaction). `quoteRevisionNumber` → the quote anchor (`/s/{token}?q={n}#quote`, R8). null = no link.
   */
  statusUrl(tx: ScopedTx, ticketId: string, opts: { create: boolean; quoteRevisionNumber?: number }): Promise<string | null>;
}

export const PUBLIC_LINKS = Symbol('PUBLIC_LINKS');

export class NoPublicLinks implements PublicLinkProvider {
  async statusUrl(): Promise<string | null> {
    return null;
  }
}

export function fallbackApprovalUrl(appUrl: string, ticketId: string): string {
  return `${appUrl}/tickets/${encodeURIComponent(ticketId)}#quote`;
}
