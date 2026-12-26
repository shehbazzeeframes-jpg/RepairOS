/**
 * Keeps secrets in URLs out of the logs (BUG-01, story E1.5): invite tokens travel in the path
 * (`/api/invites/<token>`, `/api/invites/<token>/accept`), password-reset tokens in the path of Better Auth's
 * callback (`/api/auth/reset-password/<token>`) and in `?token=` of the page it redirects to. The browser also
 * sends the page URL (`/invite/<token>`, `/reset-password?token=`) as `Referer` on every API call from it.
 */

export const REDACTED = '[REDACTED]';

/**
 * Path prefixes whose next segment is a secret token. Sprint 3 (SEC1.6): public status links (`/s/<token>`,
 * `/api/public/s/<token>`), email unsubscribe (`/u/<token>`, `/api/public/unsubscribe/<token>`) and the per-shop
 * webhook key (`/api/webhooks/twilio/<key>`).
 */
const TOKEN_PATH =
  /(\/api\/invites\/|\/api\/auth\/reset-password\/|\/invite\/|\/api\/public\/s\/|\/api\/public\/unsubscribe\/|\/api\/webhooks\/twilio\/|(?<![\w-])\/s\/|(?<![\w-])\/u\/)[^/?#\s]+/g;
/**
 * Review H2: public status (`/s/`) and unsubscribe (`/u/`) tokens by their shape (22 base64url characters), whatever
 * precedes them — absolute URLs (`https://app.example/s/<token>`) included.
 */
const PUBLIC_TOKEN_SHAPE = /\/(s|u)\/[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;
/** `token=…` in a query string; Sprint 3: `sig=…` of signed file URLs (local storage adapter). */
const TOKEN_QUERY = /([?&](?:token|resetToken|sig)=)[^&#\s]*/gi;

/** Masks invite/reset tokens in a URL or any free text that may contain one. */
export function redactSecrets(text: string): string {
  return text
    .replace(PUBLIC_TOKEN_SHAPE, `/$1/${REDACTED}`)
    .replace(TOKEN_PATH, `$1${REDACTED}`)
    .replace(TOKEN_QUERY, `$1${REDACTED}`);
}

/**
 * Review SEC-08: every query-string value is masked (keys kept), so search terms (`?q=<name|phone>`), IMEI and
 * serial lookups and any future filter never put customer data in the request log. Fragments are dropped.
 */
export function redactQueryValues(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const hash = url.indexOf('#', q);
  const query = url.slice(q + 1, hash < 0 ? undefined : hash);
  const masked = query
    .split('&')
    .map((pair) => {
      if (!pair) return pair;
      const eq = pair.indexOf('=');
      return eq < 0 ? pair : `${pair.slice(0, eq)}=${REDACTED}`;
    })
    .join('&');
  return `${url.slice(0, q)}?${masked}`;
}

/** Query object with every value masked (keys kept; SEC-08). */
function redactQueryObject(query: unknown): unknown {
  if (!query || typeof query !== 'object') return query;
  return Object.fromEntries(Object.keys(query as Record<string, unknown>).map((k) => [k, REDACTED]));
}

/** True for request URLs that carry a token in their path (their params/query are dropped from logs). */
export function isTokenUrl(url: string): boolean {
  return /^\/api\/(invites\/[^/?#]+|auth\/reset-password\/[^/?#]+|public\/(s|unsubscribe)\/[^/?#]+|webhooks\/twilio\/[^/?#]+)/.test(url);
}

/**
 * Headers never logged: `referer` holds the page URL, which can carry a token; review H1: the web app's SSR secret
 * and the client IP it forwards.
 */
const DROPPED_HEADERS = new Set(['referer', 'referrer', 'x-repairos-internal', 'x-repairos-client-ip']);

interface SerializedReq {
  url?: string;
  query?: unknown;
  params?: unknown;
  headers?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Body keys whose values are never logged, at any depth (A15: device passcodes travel as `passcode` /
 * `devicePasscode` objects holding `value` or `pattern`; plus passwords and tokens).
 */
const SECRET_BODY_KEYS = new Set(['passcode', 'devicepasscode', 'value', 'pattern', 'password', 'newpassword', 'currentpassword', 'token']);

/** Deep copy of a request body with secret keys replaced by `[REDACTED]`. */
export function redactBody(body: unknown, depth = 0): unknown {
  if (depth > 8 || body === null || typeof body !== 'object') return body;
  if (Array.isArray(body)) return body.map((v) => redactBody(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    out[k] = SECRET_BODY_KEYS.has(k.toLowerCase()) ? REDACTED : redactBody(v, depth + 1);
  }
  return out;
}

/** pino-http `serializers.req`: receives pino-std-serializers' request object. */
export function serializeReq(req: SerializedReq): SerializedReq {
  const url = typeof req.url === 'string' ? req.url : '';
  const out: SerializedReq = { ...req, url: redactQueryValues(redactSecrets(url)) };
  // Request bodies are not logged by pino-std-serializers; if one is ever attached, its secrets are masked.
  if ('body' in out) out.body = redactBody(out.body);
  if ('raw' in out) delete out.raw;
  if (isTokenUrl(url)) {
    delete out.query;
    delete out.params;
  } else if ('query' in out) {
    out.query = redactQueryObject(out.query);
  }
  if (req.headers) {
    const headers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(req.headers)) if (!DROPPED_HEADERS.has(k.toLowerCase())) headers[k] = v;
    out.headers = headers;
  }
  return out;
}

interface SerializedRes {
  headers?: Record<string, unknown>;
  [key: string]: unknown;
}

/** pino-http `serializers.res`: the reset callback answers 302 with `Location: …/reset-password?token=…`. */
export function serializeRes(res: SerializedRes): SerializedRes {
  if (!res.headers) return res;
  const headers = { ...res.headers };
  if (typeof headers.location === 'string') headers.location = redactSecrets(headers.location);
  return { ...res, headers };
}
