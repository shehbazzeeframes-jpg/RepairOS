/**
 * Provider-agnostic SMS / WhatsApp messaging (docs/MARKETS.md "Messaging"). Business code talks to
 * `MessagingProvider` only; vendor HTTP calls live in the adapters (outbox, Twilio SMS, Twilio WhatsApp,
 * Meta WhatsApp Cloud API, and later a local Pakistani SMS gateway).
 */

export type MessagingChannel = 'sms' | 'whatsapp';

/** Built-in adapter names. A custom adapter (e.g. a local SMS gateway) may use any other string. */
export type BuiltInMessagingProviderName = 'outbox' | 'twilio-sms' | 'twilio-whatsapp' | 'meta-whatsapp';

/**
 * Normalised delivery status. Every vendor status maps onto one of these:
 * - `queued`/`accepted`/`sending`: the provider has it, not yet handed to the carrier
 * - `sent`: handed to the carrier / WhatsApp servers
 * - `delivered`, `read` (WhatsApp only): reached the handset
 * - `undelivered`/`failed`: final failure (see the error code)
 * - `received`: inbound message
 */
export type MessageStatus =
  | 'queued'
  | 'accepted'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'undelivered'
  | 'failed'
  | 'canceled'
  | 'received';

/** Statuses after which no further callbacks change the outcome (except delivered → read on WhatsApp). */
export const FINAL_MESSAGE_STATUSES: readonly MessageStatus[] = ['delivered', 'read', 'undelivered', 'failed', 'canceled'];

/** Ranking used to ignore out-of-order callbacks (a late "sent" must not overwrite "delivered"). */
const STATUS_RANK: Record<MessageStatus, number> = {
  queued: 0,
  accepted: 1,
  sending: 2,
  sent: 3,
  delivered: 4,
  read: 5,
  undelivered: 6,
  failed: 6,
  canceled: 6,
  received: 0,
};

/** True when `next` should replace `current` in the message log (callbacks can arrive out of order). */
export function isStatusProgression(current: MessageStatus, next: MessageStatus): boolean {
  return STATUS_RANK[next] > STATUS_RANK[current];
}

/**
 * A pre-approved WhatsApp template (required outside the 24-hour customer-service window).
 * Meta identifies it by `name` + `language`; Twilio by a Content SID (`HX…`) created from the same template.
 */
export interface WhatsAppTemplateRef {
  /** Meta template name, e.g. "repair_ready_for_pickup". */
  name: string;
  /** Template language code, e.g. "en", "en_US", "ur". */
  language: string;
  /** Body parameters in order: {{1}}, {{2}}, … */
  bodyParams: string[];
  /** Optional header text parameter ({{1}} in a TEXT header). */
  headerParams?: string[];
  /** Optional URL-button suffix parameter (e.g. the status-page token). Index 0 = first button. */
  urlButtonParams?: { index: number; text: string }[];
  /** Twilio Content SID (HX…) for the same template; required by the Twilio WhatsApp adapter. */
  twilioContentSid?: string;
}

export interface OutgoingMessage {
  channel: MessagingChannel;
  /** Recipient in E.164 (`+923001234567`). Use `normalizePhone` from @repairos/contracts before sending. */
  to: string;
  /**
   * Free text. SMS: always. WhatsApp: only inside the 24-hour customer-service window
   * (`isWithinCustomerServiceWindow`), otherwise send a `template`.
   */
  body?: string;
  /** WhatsApp only: a template message. Takes precedence over `body`. */
  template?: WhatsAppTemplateRef;
  /** Overrides the adapter's default delivery-status webhook URL for this message. */
  statusCallbackUrl?: string;
  /** Our own id (e.g. MessageLog id), echoed into the outbox and logs; never sent to the customer. */
  reference?: string;
}

export interface SendResult {
  provider: string;
  channel: MessagingChannel;
  /** Provider message id: Twilio SM…/MM… SID, Meta wamid, outbox file id. Store it to match status callbacks. */
  providerMessageId: string;
  status: MessageStatus;
  /** SMS segments billed (Twilio reports it; computed locally otherwise). */
  segments?: number;
}

/** What a webhook handler receives; build it from the raw HTTP request (signature checks need the raw body). */
export interface WebhookRequest {
  method: string;
  /** The full public URL the provider called, including the query string (as configured at the provider). */
  url: string;
  /** Header names in any case. */
  headers: Record<string, string | string[] | undefined>;
  /** The raw, unparsed body. */
  rawBody: string | Buffer;
}

export interface StatusUpdateEvent {
  type: 'status';
  provider: string;
  channel: MessagingChannel;
  providerMessageId: string;
  status: MessageStatus;
  /** The vendor's own status string, for the log. */
  rawStatus: string;
  errorCode?: string;
  errorMessage?: string;
  /** Recipient, E.164 when the provider gives it. */
  to?: string;
  occurredAt?: Date;
}

export type OptKeyword = 'opt_out' | 'opt_in' | 'help';

export interface InboundMessageEvent {
  type: 'inbound';
  provider: string;
  channel: MessagingChannel;
  providerMessageId: string;
  /** Sender, E.164. */
  from: string;
  /** Our number / sender id, when given. */
  to?: string;
  /** Text (button/interactive replies give their title; media-only messages give ""). */
  body: string;
  /** STOP/START/HELP detection on `body` (`detectOptKeyword`). */
  keyword: OptKeyword | null;
  /** Number of media attachments (not downloaded here). */
  mediaCount: number;
  /** WhatsApp profile name, when given. */
  profileName?: string;
  receivedAt?: Date;
}

export type MessagingWebhookEvent = StatusUpdateEvent | InboundMessageEvent;

export interface MessagingCapabilities {
  /** Free text messages (WhatsApp: only inside the 24 h window). */
  freeText: boolean;
  /** WhatsApp template messages. */
  templates: boolean;
  /** Sends delivery-status webhooks. */
  statusCallbacks: boolean;
  /** Receives inbound messages (replies, STOP). */
  inbound: boolean;
}

/**
 * One channel through one vendor. The app holds at most one provider per channel (see `createMessagingProviders`).
 *
 * `send` throws `MessagingSendError` on failure; `error.retryable` tells the queue whether to retry.
 * `verifyWebhook` must be called (and return true) before `parseWebhook`; parsing never trusts unverified input.
 */
export interface MessagingProvider {
  readonly name: BuiltInMessagingProviderName | (string & {});
  readonly channel: MessagingChannel;
  readonly capabilities: MessagingCapabilities;
  send(message: OutgoingMessage): Promise<SendResult>;
  /** Signature check of a webhook request (status callback or inbound). */
  verifyWebhook(request: WebhookRequest): boolean;
  /** Status updates and inbound messages carried by one (verified) webhook request. */
  parseWebhook(request: WebhookRequest): MessagingWebhookEvent[];
}

/** Stable error codes the API/worker can branch on. */
export type MessagingErrorCode =
  /** The number is not valid or cannot receive this channel (no WhatsApp account, landline, …). */
  | 'INVALID_RECIPIENT'
  /** The recipient replied STOP (carrier/provider-level block). Mark the customer opted out. */
  | 'RECIPIENT_OPTED_OUT'
  /** WhatsApp free text outside the 24-hour window: send an approved template instead. */
  | 'OUTSIDE_SESSION_WINDOW'
  /** Template unknown, not approved, or wrong number of parameters. */
  | 'TEMPLATE_ERROR'
  /** Credentials wrong or expired. */
  | 'AUTH'
  | 'RATE_LIMITED'
  /** Provider down / 5xx / connection failed before the request was sent. */
  | 'PROVIDER_UNAVAILABLE'
  /** Review M2: timeout or reset after the request was sent; the message may have gone out. Never retried. */
  | 'INTERRUPTED'
  /** Caller error (missing body, template on SMS, …). */
  | 'BAD_REQUEST'
  | 'UNKNOWN';

/**
 * Review M2 (DECISIONS 2026-12-09): only failures that cannot have sent the message are retried — HTTP 429 / rate
 * limits, HTTP 503, and PROVIDER_UNAVAILABLE without an HTTP answer (a connection that was never made). Other 5xx
 * answers and INTERRUPTED are ambiguous: the provider may have accepted the message.
 */
export function isRetryableSendError(code: MessagingErrorCode, httpStatus: number | undefined): boolean {
  if (code === 'RATE_LIMITED') return true;
  if (code === 'PROVIDER_UNAVAILABLE') return httpStatus === undefined || httpStatus === 503;
  return false;
}

export class MessagingSendError extends Error {
  readonly retryable: boolean;

  constructor(
    message: string,
    readonly code: MessagingErrorCode,
    readonly details: { httpStatus?: number; providerCode?: string; provider?: string } = {},
  ) {
    super(message);
    this.name = 'MessagingSendError';
    this.retryable = isRetryableSendError(code, details.httpStatus);
  }
}

/** Case-insensitive header lookup; the first value when repeated. */
export function getHeader(request: Pick<WebhookRequest, 'headers'>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export function rawBodyString(request: Pick<WebhookRequest, 'rawBody'>): string {
  return typeof request.rawBody === 'string' ? request.rawBody : request.rawBody.toString('utf8');
}

/** WhatsApp customer-service window: free-form messages are allowed until 24 h after the customer's last message. */
export const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * True when free text may be sent on WhatsApp. Keeps a 5-minute safety margin by default, so a message queued
 * just before the window closes does not bounce with OUTSIDE_SESSION_WINDOW.
 */
export function isWithinCustomerServiceWindow(
  lastInboundAt: Date | null | undefined,
  now: Date = new Date(),
  marginMs = 5 * 60 * 1000,
): boolean {
  if (!lastInboundAt) return false;
  const age = now.getTime() - lastInboundAt.getTime();
  return age >= 0 && age < CUSTOMER_SERVICE_WINDOW_MS - marginMs;
}

/** E.164 check used by every adapter before calling a vendor (format only; validity is the caller's job). */
export const E164 = /^\+[1-9]\d{6,14}$/;

export function assertE164(to: string): void {
  if (!E164.test(to)) throw new MessagingSendError(`Recipient must be E.164 (got "${to.slice(0, 20)}")`, 'INVALID_RECIPIENT');
}

/** Validates the message shape for a channel; returns the free text when no template is used. */
export function validateOutgoing(message: OutgoingMessage, channel: MessagingChannel): void {
  if (message.channel !== channel) {
    throw new MessagingSendError(`This provider sends ${channel}, not ${message.channel}`, 'BAD_REQUEST');
  }
  assertE164(message.to);
  if (channel === 'sms' && message.template) {
    throw new MessagingSendError('SMS has no templates: render the text and send it as body', 'BAD_REQUEST');
  }
  if (!message.template && !message.body?.trim()) {
    throw new MessagingSendError('Message has neither body nor template', 'BAD_REQUEST');
  }
}
