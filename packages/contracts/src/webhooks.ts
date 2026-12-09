import { z } from 'zod';

/**
 * Provider webhook routes (Sprint 3 story §6.6, §6.7, §7 SEC3). Paths and documented headers only: request bodies
 * are the providers' own formats, parsed and signature-checked by `@repairos/messaging` (integrations engineer).
 *
 * Rules for every handler:
 * - Verify the signature FIRST; invalid → 403 WEBHOOK_SIGNATURE_INVALID with nothing stored.
 * - Idempotent by (provider, eventId) in `ProviderWebhookEvent` (platform table; purged after 30 days);
 *   duplicates → 2xx, ignored. A status callback that arrives before our QUEUED commit is stored and re-applied.
 * - Respond 2xx quickly; process asynchronously (worker).
 * - Bodies (message text, phone numbers) are never logged.
 * - The shop is resolved from `webhookKey` (random 128-bit id of the MessagingAccount), never from shopId or a
 *   phone number in the URL; unknown key → 404 with no detail.
 * - The public URL used for Twilio signatures comes from `PUBLIC_WEBHOOK_BASE_URL`, never from `Host`.
 */

/** base64url of 16 random bytes. */
export const WebhookKey = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
export type WebhookKey = z.infer<typeof WebhookKey>;

export const WEBHOOK_PATHS = {
  /** Twilio message status callbacks (SMS and WhatsApp): queued/sent/delivered/read/failed/undelivered. → 204. */
  twilioStatus: '/api/webhooks/twilio/:webhookKey/status',
  /**
   * Twilio inbound SMS/WhatsApp: keyword handling (STOP/START/HELP via `optOutEffects`), reply matching (OP2),
   * WhatsApp 24-hour window tracking. → 200 `text/xml` empty TwiML `<Response/>` (HELP replies are sent through the
   * API, not TwiML, so they are logged as messages).
   */
  twilioInbound: '/api/webhooks/twilio/:webhookKey/inbound',
  /** Resend email events: `email.delivered`, `email.bounced` (marks the email invalid), `email.complained` (opt-out). → 204. */
  resend: '/api/webhooks/resend',
} as const;

/** Documented request headers per provider. */
export const WEBHOOK_HEADERS = {
  twilio: {
    /** Base64 HMAC-SHA1 of the full public URL + sorted POST params, keyed by the shop's SUBACCOUNT auth token. */
    signature: 'X-Twilio-Signature',
    contentType: 'application/x-www-form-urlencoded',
  },
  resend: {
    /** Svix headers, verified with `RESEND_WEBHOOK_SECRET`. */
    id: 'svix-id',
    timestamp: 'svix-timestamp',
    signature: 'svix-signature',
    contentType: 'application/json',
  },
} as const;

/** Svix timestamps older (or newer) than this are rejected as replays (SEC3.2). */
export const WEBHOOK_REPLAY_TOLERANCE_SECONDS = 300;
/** ProviderWebhookEvent rows are purged after this (worker `webhook-event-purge`). */
export const WEBHOOK_EVENT_RETENTION_DAYS = 30;

export const WebhookProvider = z.enum(['TWILIO', 'RESEND']);
export type WebhookProvider = z.infer<typeof WebhookProvider>;

/** Pure replay check for Svix-style timestamps (seconds since epoch). */
export function webhookTimestampFresh(timestampSeconds: number, now: Date): boolean {
  return Number.isFinite(timestampSeconds) && Math.abs(now.getTime() / 1000 - timestampSeconds) <= WEBHOOK_REPLAY_TOLERANCE_SECONDS;
}

/** Environment variables the webhook/messaging/storage code needs (placeholders in `.env.example`, SEC5). */
export const SPRINT3_ENV_VARS = [
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'RESEND_WEBHOOK_SECRET',
  'PUBLIC_WEBHOOK_BASE_URL',
  'STORAGE_DRIVER',
  'R2_ACCOUNT_ID',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
  'R2_BUCKET',
  'STORAGE_URL_SIGNING_KEY',
  'SMS_SEGMENTS_PLAN',
  'SMS_SEGMENTS_TRIAL',
] as const;
