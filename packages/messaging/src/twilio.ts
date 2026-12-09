import { requestJson, sanitizeTemplateParam, isRecord, str } from './http';
import { detectOptKeyword } from './keywords';
import {
  MessagingSendError,
  getHeader,
  rawBodyString,
  validateOutgoing,
  type MessageStatus,
  type MessagingCapabilities,
  type MessagingChannel,
  type MessagingErrorCode,
  type MessagingProvider,
  type MessagingWebhookEvent,
  type OutgoingMessage,
  type SendResult,
  type WebhookRequest,
} from './provider';
import { countSmsSegments } from './segments';
import { parseFormBody, validateTwilioRequest, type FormParams } from './webhook-security';

export interface TwilioOptions {
  /** AC… */
  accountSid: string;
  /** Used for Basic auth and for X-Twilio-Signature validation. */
  authToken: string;
  /** Sender number in E.164 (or an alphanumeric sender id for UK SMS). One of `from` / `messagingServiceSid`. */
  from?: string;
  /** MG… (recommended for US 10DLC: the service holds the registered numbers). */
  messagingServiceSid?: string;
  /** Default StatusCallback URL (our public webhook URL). */
  statusCallbackUrl?: string;
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

const TWILIO_STATUS: Record<string, MessageStatus> = {
  queued: 'queued',
  scheduled: 'queued',
  accepted: 'accepted',
  sending: 'sending',
  sent: 'sent',
  partially_delivered: 'sent',
  delivered: 'delivered',
  read: 'read',
  undelivered: 'undelivered',
  failed: 'failed',
  canceled: 'canceled',
  receiving: 'received',
  received: 'received',
};

export function mapTwilioStatus(raw: string | undefined): MessageStatus {
  return (raw && TWILIO_STATUS[raw.toLowerCase()]) || 'queued';
}

/** Twilio error codes (twilio.com/docs/api/errors) → our codes. */
export function mapTwilioError(httpStatus: number, code: number | undefined): MessagingErrorCode {
  switch (code) {
    case 21211: // invalid To
    case 21612: // cannot route to this number
    case 21614: // not a mobile number
    case 21408: // region not enabled
    case 63003: // WhatsApp: invalid destination (no WhatsApp account)
      return 'INVALID_RECIPIENT';
    case 21610: // recipient replied STOP
      return 'RECIPIENT_OPTED_OUT';
    case 63016: // WhatsApp free-form outside the 24 h window
      return 'OUTSIDE_SESSION_WINDOW';
    case 21656: // ContentVariables invalid
    case 63027: // template does not exist for the language
    case 63005:
      return 'TEMPLATE_ERROR';
    case 20003:
    case 20005:
      return 'AUTH';
    case 20429:
    case 63018: // WhatsApp rate limit
      return 'RATE_LIMITED';
  }
  if (httpStatus === 401 || httpStatus === 403) return 'AUTH';
  if (httpStatus === 429) return 'RATE_LIMITED';
  if (httpStatus >= 500) return 'PROVIDER_UNAVAILABLE';
  if (httpStatus === 400) return 'BAD_REQUEST';
  return 'UNKNOWN';
}

const WA_PREFIX = 'whatsapp:';
const stripWa = (v: string | undefined): string | undefined => (v?.startsWith(WA_PREFIX) ? v.slice(WA_PREFIX.length) : v);
const first = (p: FormParams, key: string): string | undefined => {
  const v = p[key];
  return Array.isArray(v) ? v[0] : v;
};

/**
 * Twilio Programmable Messaging over REST (POST /2010-04-01/Accounts/{sid}/Messages.json), no SDK: one endpoint,
 * form-encoded, Basic auth. Shared by the SMS and WhatsApp adapters below.
 */
abstract class TwilioMessagingProvider implements MessagingProvider {
  abstract readonly name: 'twilio-sms' | 'twilio-whatsapp';
  abstract readonly channel: MessagingChannel;
  abstract readonly capabilities: MessagingCapabilities;
  protected readonly fetchFn: typeof fetch;
  protected readonly baseUrl: string;

  constructor(protected readonly options: TwilioOptions) {
    if (!options.accountSid) throw new Error('Twilio: accountSid is required');
    if (!options.authToken) throw new Error('Twilio: authToken is required');
    this.fetchFn = options.fetch ?? fetch;
    this.baseUrl = (options.baseUrl ?? 'https://api.twilio.com').replace(/\/$/, '');
  }

  protected abstract address(e164: string): string;
  protected abstract contentParams(message: OutgoingMessage): Record<string, string>;
  protected abstract senderParams(): Record<string, string>;

  async send(message: OutgoingMessage): Promise<SendResult> {
    validateOutgoing(message, this.channel);
    const form = new URLSearchParams({ To: this.address(message.to), ...this.senderParams(), ...this.contentParams(message) });
    const callback = message.statusCallbackUrl ?? this.options.statusCallbackUrl;
    if (callback) form.set('StatusCallback', callback);

    const auth = Buffer.from(`${this.options.accountSid}:${this.options.authToken}`).toString('base64');
    const url = `${this.baseUrl}/2010-04-01/Accounts/${encodeURIComponent(this.options.accountSid)}/Messages.json`;
    const res = await requestJson(
      this.fetchFn,
      this.name,
      url,
      {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      },
      this.options.timeoutMs ?? 15_000,
    );
    const body = isRecord(res.json) ? res.json : {};
    if (!res.ok) {
      const code = typeof body.code === 'number' ? body.code : undefined;
      const detail = str(body.message) ?? `HTTP ${res.status}`;
      throw new MessagingSendError(`Twilio responded ${res.status}: ${detail}`, mapTwilioError(res.status, code), {
        httpStatus: res.status,
        providerCode: code === undefined ? undefined : String(code),
        provider: this.name,
      });
    }
    const sid = str(body.sid);
    if (!sid) throw new MessagingSendError('Twilio response has no sid', 'UNKNOWN', { httpStatus: res.status, provider: this.name });
    const segments = Number(str(body.num_segments));
    return {
      provider: this.name,
      channel: this.channel,
      providerMessageId: sid,
      status: mapTwilioStatus(str(body.status)),
      segments: Number.isFinite(segments) && segments > 0 ? segments : this.channel === 'sms' && message.body ? countSmsSegments(message.body).segments : undefined,
    };
  }

  verifyWebhook(request: WebhookRequest): boolean {
    return validateTwilioRequest(this.options.authToken, request);
  }

  /**
   * One Twilio webhook = one event. Status callbacks carry `MessageStatus`; inbound messages carry `Body` and
   * `SmsStatus=received`. Requests for another account, or for the other channel, yield no events.
   */
  parseWebhook(request: WebhookRequest): MessagingWebhookEvent[] {
    const contentType = getHeader(request, 'content-type') ?? '';
    if (contentType && !contentType.toLowerCase().includes('application/x-www-form-urlencoded')) return [];
    const p = parseFormBody(rawBodyString(request));
    if (first(p, 'AccountSid') !== this.options.accountSid) return [];
    const isWhatsApp = (first(p, 'From') ?? '').startsWith(WA_PREFIX) || (first(p, 'To') ?? '').startsWith(WA_PREFIX) || first(p, 'ChannelPrefix') === 'whatsapp';
    if (isWhatsApp !== (this.channel === 'whatsapp')) return [];
    const sid = first(p, 'MessageSid') ?? first(p, 'SmsSid') ?? first(p, 'SmsMessageSid');
    if (!sid) return [];

    const messageStatus = first(p, 'MessageStatus');
    if (messageStatus && messageStatus !== 'received') {
      const errorCode = first(p, 'ErrorCode');
      return [
        {
          type: 'status',
          provider: this.name,
          channel: this.channel,
          providerMessageId: sid,
          status: mapTwilioStatus(messageStatus),
          rawStatus: messageStatus,
          errorCode: errorCode || undefined,
          errorMessage: first(p, 'ErrorMessage') || undefined,
          to: stripWa(first(p, 'To')),
        },
      ];
    }
    const from = stripWa(first(p, 'From'));
    if (!from) return [];
    const body = first(p, 'Body') ?? '';
    return [
      {
        type: 'inbound',
        provider: this.name,
        channel: this.channel,
        providerMessageId: sid,
        from,
        to: stripWa(first(p, 'To')),
        body,
        keyword: detectOptKeyword(body),
        mediaCount: Number(first(p, 'NumMedia') ?? '0') || 0,
        profileName: first(p, 'ProfileName') || undefined,
      },
    ];
  }
}

/** Twilio SMS (US/UK). */
export class TwilioSmsProvider extends TwilioMessagingProvider {
  readonly name = 'twilio-sms' as const;
  readonly channel = 'sms' as const;
  readonly capabilities: MessagingCapabilities = { freeText: true, templates: false, statusCallbacks: true, inbound: true };

  constructor(options: TwilioOptions) {
    super(options);
    if (!options.from && !options.messagingServiceSid) throw new Error('TwilioSmsProvider: from or messagingServiceSid is required');
  }

  protected address(e164: string): string {
    return e164;
  }
  protected senderParams(): Record<string, string> {
    return this.options.messagingServiceSid ? { MessagingServiceSid: this.options.messagingServiceSid } : { From: this.options.from as string };
  }
  protected contentParams(message: OutgoingMessage): Record<string, string> {
    return { Body: message.body as string };
  }
}

/**
 * Twilio WhatsApp. Templates are sent as Content API messages (`ContentSid` HX… + `ContentVariables` {"1": …}),
 * created in the Twilio console from the approved WhatsApp template.
 */
export class TwilioWhatsAppProvider extends TwilioMessagingProvider {
  readonly name = 'twilio-whatsapp' as const;
  readonly channel = 'whatsapp' as const;
  readonly capabilities: MessagingCapabilities = { freeText: true, templates: true, statusCallbacks: true, inbound: true };

  constructor(options: TwilioOptions) {
    super(options);
    if (!options.from && !options.messagingServiceSid) throw new Error('TwilioWhatsAppProvider: from or messagingServiceSid is required');
  }

  protected address(e164: string): string {
    return `${WA_PREFIX}${e164}`;
  }
  protected senderParams(): Record<string, string> {
    return this.options.messagingServiceSid
      ? { MessagingServiceSid: this.options.messagingServiceSid }
      : { From: this.address(this.options.from as string) };
  }
  protected contentParams(message: OutgoingMessage): Record<string, string> {
    const t = message.template;
    if (!t) return { Body: message.body as string };
    if (!t.twilioContentSid) {
      throw new MessagingSendError(`Template "${t.name}" has no Twilio Content SID`, 'TEMPLATE_ERROR', { provider: this.name });
    }
    const vars: Record<string, string> = {};
    t.bodyParams.forEach((v, i) => (vars[String(i + 1)] = sanitizeTemplateParam(v)));
    return { ContentSid: t.twilioContentSid, ContentVariables: JSON.stringify(vars) };
  }
}
