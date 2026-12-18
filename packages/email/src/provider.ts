/** One outgoing email. `html` and `text` are both required (every email has a plain-text alternative). */
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  replyTo?: string;
  /**
   * Sender display name ("FixIt via RepairOS"); the address stays the configured EMAIL_FROM address (Sprint 3
   * customer notifications, §6.1).
   */
  fromName?: string;
  /** Extra headers, e.g. `List-Unsubscribe` + `List-Unsubscribe-Post` (RFC 8058) on customer notifications. */
  headers?: Record<string, string>;
  /**
   * Review M2: sent as Resend's `Idempotency-Key` (customer notifications use the message id), so a resend of the
   * same message within 24 h is not delivered twice.
   */
  idempotencyKey?: string;
}

export interface SendResult {
  /** Provider message id (outbox: the file id). */
  id: string;
}

/**
 * Delivery mechanism (Sprint 1 story §8, D6). Adapters: `OutboxEmailProvider` (dev/test, JSON files in
 * `<repo>/.outbox/`), `ResendEmailProvider` (production, used only when RESEND_API_KEY is set) and
 * `RecordingEmailProvider` (EMAIL_PROVIDER=disabled, staging only: nothing is sent).
 * `send` throws on failure so queue retries can kick in.
 */
export interface EmailProvider {
  readonly name: 'outbox' | 'resend' | 'disabled';
  /** `meta.shopId`: the shop the email is for (used only by the staging recorder to decide who may read it). */
  send(message: EmailMessage, meta?: { shopId?: string | null }): Promise<SendResult>;
}

export class EmailSendError extends Error {
  /**
   * @param status HTTP status of the provider's answer (none for network errors).
   * @param failure for network errors: 'pre_send' (never reached the provider, safe to retry) or 'interrupted'
   *   (timeout/reset after sending: the email may have gone out; review M2).
   */
  constructor(
    message: string,
    readonly status?: number,
    readonly failure?: 'pre_send' | 'interrupted',
  ) {
    super(message);
    this.name = 'EmailSendError';
  }
}
