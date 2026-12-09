import { createHmac } from 'node:crypto';
import { getHeader, rawBodyString, type WebhookRequest } from './provider';
import { safeEqual } from './webhook-security';

/**
 * Resend email webhooks, delivered through Svix (Sprint 3 §6.6.4, SEC3.2). Pure functions: the API verifies the
 * signature FIRST, rejects stale timestamps (replay), then maps the event.
 *
 * Svix signing: `svix-signature` holds space-separated `v1,<base64 HMAC-SHA256>` entries computed over
 * `${svix-id}.${svix-timestamp}.${rawBody}` with the secret's bytes (`whsec_<base64>`).
 */

export const SVIX_TOLERANCE_SECONDS = 300;

function secretBytes(secret: string): Buffer {
  const s = secret.trim();
  return Buffer.from(s.startsWith('whsec_') ? s.slice(6) : s, 'base64');
}

/** `v1,<base64>` for the given id/timestamp/body (tests and the dev simulator sign with this). */
export function computeSvixSignature(secret: string, id: string, timestamp: string | number, rawBody: string): string {
  const mac = createHmac('sha256', secretBytes(secret)).update(`${id}.${timestamp}.${rawBody}`, 'utf8').digest('base64');
  return `v1,${mac}`;
}

export type SvixVerification = { ok: true; id: string; timestamp: number } | { ok: false; reason: 'missing_headers' | 'bad_signature' | 'stale' };

/**
 * Verifies Svix headers. A valid signature with a timestamp more than `toleranceSeconds` from `now` is `stale`
 * (replay). Constant-time comparison per candidate signature.
 */
export function verifySvixRequest(
  secret: string,
  request: Pick<WebhookRequest, 'headers' | 'rawBody'>,
  now: Date = new Date(),
  toleranceSeconds = SVIX_TOLERANCE_SECONDS,
): SvixVerification {
  const id = getHeader(request, 'svix-id');
  const ts = getHeader(request, 'svix-timestamp');
  const sigHeader = getHeader(request, 'svix-signature');
  if (!secret || !id || !ts || !sigHeader) return { ok: false, reason: 'missing_headers' };
  const expected = computeSvixSignature(secret, id, ts, rawBodyString(request));
  const candidates = sigHeader.split(' ').map((s) => s.trim()).filter((s) => s.startsWith('v1,'));
  if (!candidates.some((c) => safeEqual(c, expected))) return { ok: false, reason: 'bad_signature' };
  const seconds = Number(ts);
  if (!Number.isFinite(seconds) || Math.abs(now.getTime() / 1000 - seconds) > toleranceSeconds) return { ok: false, reason: 'stale' };
  return { ok: true, id, timestamp: seconds };
}

export type ResendEventKind = 'sent' | 'delivered' | 'bounced' | 'complained' | 'delayed' | 'other';

export interface ResendEmailEvent {
  kind: ResendEventKind;
  /** Resend email id (what `ResendEmailProvider.send` returned). */
  emailId: string;
  occurredAt: Date | null;
  /** Bounce detail, plain words (no addresses). */
  detail: string | null;
}

/** Maps a verified Resend webhook body; null when it is not an email event we track. */
export function parseResendEvent(rawBody: string): ResendEmailEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (typeof json !== 'object' || json === null) return null;
  const body = json as { type?: unknown; created_at?: unknown; data?: { email_id?: unknown; bounce?: { message?: unknown; type?: unknown } } };
  const emailId = typeof body.data?.email_id === 'string' ? body.data.email_id : null;
  if (!emailId || typeof body.type !== 'string') return null;
  const kinds: Record<string, ResendEventKind> = {
    'email.sent': 'sent',
    'email.delivered': 'delivered',
    'email.bounced': 'bounced',
    'email.complained': 'complained',
    'email.delivery_delayed': 'delayed',
  };
  const kind = kinds[body.type] ?? 'other';
  const at = typeof body.created_at === 'string' ? new Date(body.created_at) : null;
  const bounce = body.data?.bounce;
  const detail = kind === 'bounced' ? (typeof bounce?.type === 'string' ? `Email bounced (${bounce.type})` : 'Email bounced') : null;
  return { kind, emailId, occurredAt: at && !Number.isNaN(at.getTime()) ? at : null, detail };
}
