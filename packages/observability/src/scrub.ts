/**
 * Privacy scrubber for everything that leaves our servers for an error or analytics vendor (story §6.3 PB3.2, G32).
 * Pure string functions, no Node APIs: used by the API, the worker and the web app (server and browser).
 *
 * The URL token rules mirror `apps/api/src/common/log-redact.ts` (the log scrubber); keep both in step. On top of
 * them this masks what an error message may carry about an end customer: email addresses, phone numbers and other
 * long digit runs (IMEI, serial), and the value after words like "passcode", "password" or "token".
 */

export const REDACTED = '[REDACTED]';

/** Path prefixes whose next segment is a bearer token (invites, reset links, public status/unsubscribe, webhook keys). */
const TOKEN_PATH =
  /(\/api\/invites\/|\/api\/auth\/reset-password\/|\/invite\/|\/api\/public\/s\/|\/api\/public\/unsubscribe\/|\/api\/webhooks\/twilio\/|(?<![\w-])\/s\/|(?<![\w-])\/u\/)[^/?#\s]+/g;
/** Public status/unsubscribe tokens by shape (22 base64url characters), whatever precedes them. */
const PUBLIC_TOKEN_SHAPE = /\/(s|u)\/[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
/** Candidate phone numbers / IMEIs / serials: a run of digits with optional separators; checked by digit count. */
const DIGIT_RUN = /(?<![\w.])\+?\d[\d ().-]{5,}\d(?![\w])/g;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}/;
/** "passcode: 1234", "password=hunter2", "token abc", JSON `"pin":"1234"`. */
const SECRET_WORD =
  /\b(passcode|devicepasscode|pin|password|newpassword|currentpassword|passwd|secret|token|apikey|api_key|api-key|authorization|cookie)\b(["']?\s*[:=]\s*|\s+)(["']?)[^\s"',;&}]+/gi;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g;

/** Masks tokens in a URL path and every query-string value (keys kept); drops the fragment. */
export function scrubUrl(url: string): string {
  const masked = url.replace(PUBLIC_TOKEN_SHAPE, `/$1/${REDACTED}`).replace(TOKEN_PATH, `$1${REDACTED}`);
  const q = masked.indexOf('?');
  const hash = masked.indexOf('#');
  const base = masked.slice(0, q >= 0 ? q : hash >= 0 ? hash : undefined);
  if (q < 0) return base;
  const query = masked.slice(q + 1, hash > q ? hash : undefined);
  const pairs = query
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const eq = pair.indexOf('=');
      return eq < 0 ? pair : `${pair.slice(0, eq)}=${REDACTED}`;
    });
  return pairs.length ? `${base}?${pairs.join('&')}` : base;
}

/** Masks tokens, emails, phone-like digit runs (7+ digits) and secret values in free text. */
export function scrubText(text: string): string {
  return text
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(SECRET_WORD, `$1$2$3${REDACTED}`)
    .replace(PUBLIC_TOKEN_SHAPE, `/$1/${REDACTED}`)
    .replace(TOKEN_PATH, `$1${REDACTED}`)
    .replace(/([?&](?:token|resetToken|sig|code)=)[^&#\s]*/gi, `$1${REDACTED}`)
    .replace(EMAIL, REDACTED)
    .replace(DIGIT_RUN, (m) => {
      if (ISO_DATE_TIME.test(m)) return m;
      return (m.match(/\d/g)?.length ?? 0) >= 7 ? REDACTED : m;
    });
}

/** Keys whose values are dropped wherever they appear in an event payload. */
const SECRET_KEYS = new Set([
  'passcode',
  'devicepasscode',
  'pin',
  'pattern',
  'password',
  'newpassword',
  'currentpassword',
  'token',
  'secret',
  'cookie',
  'cookies',
  'authorization',
  'set-cookie',
  'email',
  'phone',
  'phones',
  'e164',
  'imei',
  'serial',
  'name',
  'firstname',
  'lastname',
  'address',
  'ip_address',
]);

/** Deep copy with every string scrubbed and secret/PII keys replaced; bounded depth and size. */
export function scrubDeep(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => scrubDeep(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEYS.has(k.toLowerCase()) ? REDACTED : scrubDeep(v, depth + 1);
  }
  return out;
}

/** Deep copy with every string scrubbed (keys kept as they are). */
export function scrubStrings(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 6) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => scrubStrings(v, depth + 1));
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrubStrings(v, depth + 1)]));
}
