import { requestJson, sanitizeTemplateParam, isRecord, str } from './http';
import { detectOptKeyword } from './keywords';
import {
  MessagingSendError,
  rawBodyString,
  validateOutgoing,
  type InboundMessageEvent,
  type MessageStatus,
  type MessagingCapabilities,
  type MessagingErrorCode,
  type MessagingProvider,
  type MessagingWebhookEvent,
  type OutgoingMessage,
  type SendResult,
  type StatusUpdateEvent,
  type WebhookRequest,
  type WhatsAppTemplateRef,
} from './provider';
import { handleMetaVerification, validateMetaRequest } from './webhook-security';

export interface MetaWhatsAppOptions {
  /** System-user access token (permanent) with whatsapp_business_messaging. */
  accessToken: string;
  /** The WhatsApp Business phone number id (not the phone number). */
  phoneNumberId: string;
  /** App Secret, for X-Hub-Signature-256. */
  appSecret: string;
  /** Our chosen token for the GET verification handshake. */
  verifyToken: string;
  /** Graph API version, e.g. "v23.0". */
  apiVersion?: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

export const DEFAULT_META_API_VERSION = 'v23.0';

/** Free-text body limit of the Cloud API. */
export const META_TEXT_MAX = 4096;

/** Cloud API error codes (developers.facebook.com/docs/whatsapp/cloud-api/support/error-codes) → our codes. */
export function mapMetaError(httpStatus: number, code: number | undefined): MessagingErrorCode {
  switch (code) {
    case 131047: // re-engagement message: more than 24 h since the customer last replied
      return 'OUTSIDE_SESSION_WINDOW';
    case 131026: // message undeliverable (no WhatsApp, old app, …)
    case 131030: // recipient not in the allowed list (test number)
    case 131021: // sender and recipient are the same
      return 'INVALID_RECIPIENT';
    case 131050: // the user stopped marketing messages
      return 'RECIPIENT_OPTED_OUT';
    case 132000: // parameter count mismatch
    case 132001: // template does not exist
    case 132005: // translated text too long
    case 132007: // format character policy violated
    case 132012: // parameter format mismatch
    case 132015: // template paused
    case 132016: // template disabled
    case 132018: // parameter has new lines / tabs / >4 spaces
      return 'TEMPLATE_ERROR';
    case 0:
    case 190:
    case 10:
    case 200:
      return 'AUTH';
    case 4:
    case 80007:
    case 130429:
    case 131048:
    case 131056:
      return 'RATE_LIMITED';
    case 1:
    case 2:
    case 131000:
    case 131016:
      return 'PROVIDER_UNAVAILABLE';
    case 100:
    case 131008:
    case 131009:
      return 'BAD_REQUEST';
  }
  if (httpStatus === 401 || httpStatus === 403) return 'AUTH';
  if (httpStatus === 429) return 'RATE_LIMITED';
  if (httpStatus >= 500) return 'PROVIDER_UNAVAILABLE';
  return 'UNKNOWN';
}

const META_STATUS: Record<string, MessageStatus> = {
  accepted: 'accepted',
  held_for_quality_assessment: 'accepted',
  sent: 'sent',
  delivered: 'delivered',
  read: 'read',
  failed: 'failed',
  deleted: 'canceled',
};

/** Meta uses digits without "+" (wa_id); we use E.164. */
const toE164 = (waId: string | undefined): string | undefined => (waId && /^\d{7,15}$/.test(waId) ? `+${waId}` : waId);

export function buildMetaTemplatePayload(to: string, t: WhatsAppTemplateRef): Record<string, unknown> {
  const components: Record<string, unknown>[] = [];
  const textParams = (values: string[]) => values.map((text) => ({ type: 'text', text: sanitizeTemplateParam(text) }));
  if (t.headerParams?.length) components.push({ type: 'header', parameters: textParams(t.headerParams) });
  if (t.bodyParams.length) components.push({ type: 'body', parameters: textParams(t.bodyParams) });
  for (const b of t.urlButtonParams ?? []) {
    components.push({ type: 'button', sub_type: 'url', index: String(b.index), parameters: [{ type: 'text', text: b.text }] });
  }
  return {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: to.replace(/^\+/, ''),
    type: 'template',
    template: { name: t.name, language: { code: t.language }, ...(components.length ? { components } : {}) },
  };
}

/**
 * Meta WhatsApp Cloud API (POST /{version}/{phone-number-id}/messages), no SDK. Template messages any time;
 * free text only inside the 24-hour customer-service window (otherwise Meta rejects with 131047 →
 * OUTSIDE_SESSION_WINDOW, and a later webhook may also report it as a failed status).
 */
export class MetaWhatsAppProvider implements MessagingProvider {
  readonly name = 'meta-whatsapp' as const;
  readonly channel = 'whatsapp' as const;
  readonly capabilities: MessagingCapabilities = { freeText: true, templates: true, statusCallbacks: true, inbound: true };
  private readonly fetchFn: typeof fetch;
  private readonly baseUrl: string;

  constructor(private readonly options: MetaWhatsAppOptions) {
    for (const key of ['accessToken', 'phoneNumberId', 'appSecret', 'verifyToken'] as const) {
      if (!options[key]) throw new Error(`MetaWhatsAppProvider: ${key} is required`);
    }
    this.fetchFn = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://graph.facebook.com').replace(/\/$/, '');
  }

  async send(message: OutgoingMessage): Promise<SendResult> {
    validateOutgoing(message, 'whatsapp');
    let payload: Record<string, unknown>;
    if (message.template) {
      payload = buildMetaTemplatePayload(message.to, message.template);
    } else {
      const body = message.body as string;
      if (body.length > META_TEXT_MAX) throw new MessagingSendError(`WhatsApp text is limited to ${META_TEXT_MAX} characters`, 'BAD_REQUEST');
      payload = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: message.to.replace(/^\+/, ''),
        type: 'text',
        text: { preview_url: false, body },
      };
    }
    if (message.reference) payload.biz_opaque_callback_data = message.reference.slice(0, 512);

    const version = this.options.apiVersion ?? DEFAULT_META_API_VERSION;
    const url = `${this.baseUrl}/${version}/${encodeURIComponent(this.options.phoneNumberId)}/messages`;
    const res = await requestJson(
      this.fetchFn,
      this.name,
      url,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.options.accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      this.options.timeoutMs ?? 15_000,
    );
    const body = isRecord(res.json) ? res.json : {};
    if (!res.ok) {
      const error = isRecord(body.error) ? body.error : {};
      const code = typeof error.code === 'number' ? error.code : undefined;
      const details = isRecord(error.error_data) ? str(error.error_data.details) : undefined;
      const detail = [str(error.message), details].filter(Boolean).join(': ') || `HTTP ${res.status}`;
      throw new MessagingSendError(`Meta WhatsApp responded ${res.status}: ${detail}`, mapMetaError(res.status, code), {
        httpStatus: res.status,
        providerCode: code === undefined ? undefined : String(code),
        provider: this.name,
      });
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const first = isRecord(messages[0]) ? messages[0] : {};
    const id = str(first.id);
    if (!id) throw new MessagingSendError('Meta WhatsApp response has no message id', 'UNKNOWN', { httpStatus: res.status, provider: this.name });
    const raw = str(first.message_status) ?? 'accepted';
    return { provider: this.name, channel: 'whatsapp', providerMessageId: id, status: META_STATUS[raw] ?? 'accepted' };
  }

  verifyWebhook(request: WebhookRequest): boolean {
    return validateMetaRequest(this.options.appSecret, request);
  }

  /** The GET handshake for this app's verify token; null → 403. */
  verifySubscription(query: URLSearchParams | Record<string, string | string[] | undefined>): string | null {
    return handleMetaVerification(query, this.options.verifyToken);
  }

  /**
   * One Meta webhook can batch several entries/changes, each with `statuses` and/or `messages`. Changes for another
   * phone number id (several numbers on one WABA) are skipped.
   */
  parseWebhook(request: WebhookRequest): MessagingWebhookEvent[] {
    let payload: unknown;
    try {
      payload = JSON.parse(rawBodyString(request));
    } catch {
      return [];
    }
    if (!isRecord(payload) || payload.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) return [];
    const events: MessagingWebhookEvent[] = [];
    for (const entry of payload.entry) {
      if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
      for (const change of entry.changes) {
        if (!isRecord(change) || change.field !== 'messages' || !isRecord(change.value)) continue;
        const value = change.value;
        const metadata = isRecord(value.metadata) ? value.metadata : {};
        if (str(metadata.phone_number_id) !== this.options.phoneNumberId) continue;
        const ourNumber = str(metadata.display_phone_number);
        const contacts = Array.isArray(value.contacts) ? value.contacts.filter(isRecord) : [];
        const profileFor = (waId: string | undefined) => {
          const c = contacts.find((x) => str(x.wa_id) === waId);
          return c && isRecord(c.profile) ? str(c.profile.name) : undefined;
        };

        for (const s of Array.isArray(value.statuses) ? value.statuses : []) {
          if (!isRecord(s)) continue;
          const id = str(s.id);
          const raw = str(s.status);
          if (!id || !raw) continue;
          const err = Array.isArray(s.errors) && isRecord(s.errors[0]) ? s.errors[0] : undefined;
          const event: StatusUpdateEvent = {
            type: 'status',
            provider: this.name,
            channel: 'whatsapp',
            providerMessageId: id,
            status: META_STATUS[raw] ?? 'sent',
            rawStatus: raw,
            to: toE164(str(s.recipient_id)),
            occurredAt: unixDate(str(s.timestamp)),
          };
          if (err) {
            event.errorCode = str(err.code);
            event.errorMessage = str(err.title) ?? str(err.message);
          }
          events.push(event);
        }

        for (const m of Array.isArray(value.messages) ? value.messages : []) {
          if (!isRecord(m)) continue;
          const id = str(m.id);
          const from = str(m.from);
          if (!id || !from) continue;
          const body = inboundText(m);
          const event: InboundMessageEvent = {
            type: 'inbound',
            provider: this.name,
            channel: 'whatsapp',
            providerMessageId: id,
            from: toE164(from) as string,
            to: ourNumber ? toE164(ourNumber.replace(/\D/g, '')) : undefined,
            body,
            keyword: detectOptKeyword(body),
            mediaCount: ['image', 'audio', 'video', 'document', 'sticker'].includes(str(m.type) ?? '') ? 1 : 0,
            profileName: profileFor(from),
            receivedAt: unixDate(str(m.timestamp)),
          };
          events.push(event);
        }
      }
    }
    return events;
  }
}

function unixDate(ts: string | undefined): Date | undefined {
  const n = Number(ts);
  return ts && Number.isFinite(n) ? new Date(n * 1000) : undefined;
}

/** Text of an inbound message: text body, quick-reply button text, interactive reply title, or a media caption. */
function inboundText(m: Record<string, unknown>): string {
  const type = str(m.type);
  const part = type && isRecord(m[type]) ? (m[type] as Record<string, unknown>) : {};
  switch (type) {
    case 'text':
      return str(part.body) ?? '';
    case 'button':
      return str(part.text) ?? str(part.payload) ?? '';
    case 'interactive': {
      const reply = isRecord(part.button_reply) ? part.button_reply : isRecord(part.list_reply) ? part.list_reply : {};
      return str(reply.title) ?? '';
    }
    default:
      return str(part.caption) ?? '';
  }
}
