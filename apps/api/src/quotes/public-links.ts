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

/**
 * Sprint 3 B seam (merge): messaging checks and hand-off around a quote send. `beforeSend` refuses an explicitly
 * chosen channel that can't be used (CHANNEL_NOT_AVAILABLE, CUSTOMER_OPTED_OUT, NO_CONTACT_ADDRESS,
 * SMS_QUOTA_EXCEEDED); `afterSend` (after the commit) hands the `approval_requested` event to the messaging outbox
 * consumer at once, so the "Quote ready" message is planned/sent without waiting for the worker's next tick.
 */
export interface QuoteSendHooks {
  beforeSend(actor: { shopId: string; userId: string }, ticketId: string, input: { channel?: string | null; copyOnly?: boolean }): Promise<void>;
  afterSend(shopId: string, ticketId: string): Promise<void>;
}
export const QUOTE_SEND_HOOKS = Symbol('QUOTE_SEND_HOOKS');
