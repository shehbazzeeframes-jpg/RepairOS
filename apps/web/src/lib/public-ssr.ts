/**
 * Server-side loading of the public status page (decision H1, 2026-12-09). Pure helpers, unit-tested.
 *
 * The web server fetches `/api/public/s/:token` while rendering, so without help the API would see the web server's
 * IP for every customer and one attacker could exhaust the per-IP limits for everyone. The loader therefore sends the
 * browser's IP in `X-RepairOS-Client-IP`, authenticated by `X-RepairOS-Internal: <INTERNAL_SSR_SECRET>` (the API
 * trusts the IP only when the secret matches). Values of those two headers sent by a browser are never forwarded:
 * the loader builds its headers from scratch, and `proxy.ts` strips them from requests proxied to the API.
 */
import { isIP } from 'node:net';

export const CLIENT_IP_HEADER = 'X-RepairOS-Client-IP';
export const INTERNAL_SECRET_HEADER = 'X-RepairOS-Internal';
/** Lower-case names, for stripping from incoming requests. */
export const INTERNAL_HEADER_NAMES = [CLIENT_IP_HEADER.toLowerCase(), INTERNAL_SECRET_HEADER.toLowerCase()] as const;

/**
 * Set by proxy.ts on /s/* requests: the `?v=&q=` part the page passes to the API (`publicQuery`). Root layouts get no
 * search params, so the layout reads this to share the page's cached load (same arguments → one API request).
 */
export const PUBLIC_SEARCH_HEADER = 'x-repairos-public-search';

/** Development/test default, the same as the API's (`apps/api/src/config.ts`). Refused in production. */
export const DEV_INTERNAL_SSR_SECRET = 'dev-internal-ssr-secret-not-for-production';
const WEAK_SECRETS = new Set(['change-me', 'changeme', 'secret', 'password']);

/**
 * INTERNAL_SSR_SECRET as the API reads it: development/test fall back to the shared dev default; production needs
 * 32+ characters and not the dev default. `next start` always runs with NODE_ENV=production, so a production server
 * without a usable secret gets null: the loader then sends no client IP (the API counts the web server's IP, as before
 * H1) and logs the problem once, rather than taking the public page down.
 */
export function internalSsrSecret(env: Record<string, string | undefined> = process.env): string | null {
  const v = env.INTERNAL_SSR_SECRET?.trim();
  const nodeEnv = env.NODE_ENV ?? 'development';
  if (nodeEnv === 'development' || nodeEnv === 'test') return v || DEV_INTERNAL_SSR_SECRET;
  if (!v || v === DEV_INTERNAL_SSR_SECRET || WEAK_SECRETS.has(v) || v.length < 32) {
    warnOnce('INTERNAL_SSR_SECRET must be set to at least 32 random characters in production (the same value as the API): the public page is loading without the client IP.');
    return null;
  }
  return v;
}

let warned = false;
function warnOnce(message: string) {
  if (warned) return;
  warned = true;
  console.error(message);
}

export interface HeaderReader {
  get(name: string): string | null;
}

/** A bare IPv4/IPv6 address from a header value: strips `[v6]:port`, `v4:port` and an IPv6 zone; null when not an IP. */
export function normalizeIp(raw: string | null | undefined): string | null {
  let v = raw?.trim();
  if (!v) return null;
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
  if (bracketed) v = bracketed[1]!;
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(v)) v = v.slice(0, v.lastIndexOf(':'));
  v = v.replace(/%.*$/, '');
  return isIP(v) ? v : null;
}

/**
 * How many proxies in front of the web server append to `X-Forwarded-For` (review SEC-13, same meaning as the API's
 * numeric TRUST_PROXY): the client is the entry that many places from the right. Default 1 (one platform edge, or
 * Next's own server adding the socket address). Non-numeric values (`loopback`…) also mean 1.
 */
export function trustedHops(raw: string | undefined): number {
  const n = Number(raw?.trim());
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : 1;
}

/**
 * The browser's IP as the platform saw it (review SEC-13: never the left-most `X-Forwarded-For` entry, which the
 * client writes itself):
 *  1. on Vercel (`VERCEL=1`), `x-vercel-forwarded-for` / `x-real-ip`, which Vercel's edge sets and overwrites;
 *  2. else the `X-Forwarded-For` entry `TRUST_PROXY` hops from the right (default the right-most);
 *  3. else `x-real-ip`.
 */
export function clientIpFrom(h: HeaderReader, env: Record<string, string | undefined> = process.env): string | null {
  if (env.VERCEL === '1') {
    const v = normalizeIp(h.get('x-vercel-forwarded-for')?.split(',')[0]) ?? normalizeIp(h.get('x-real-ip'));
    if (v) return v;
  }
  const hops = (h.get('x-forwarded-for') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (hops.length) return normalizeIp(hops[Math.max(0, hops.length - trustedHops(env.TRUST_PROXY))]);
  return normalizeIp(h.get('x-real-ip'));
}

/**
 * Headers for the server-side API call. Never copies the incoming request's headers: only `Accept`, plus the client IP
 * and the shared secret when both are known (an IP without the secret would be ignored by the API anyway).
 */
export function ssrApiHeaders(incoming: HeaderReader, secret: string | null | undefined = internalSsrSecret()): Record<string, string> {
  const out: Record<string, string> = { Accept: 'application/json' };
  const ip = clientIpFrom(incoming);
  const s = secret?.trim();
  if (ip && s) {
    out[CLIENT_IP_HEADER] = ip;
    out[INTERNAL_SECRET_HEADER] = s;
  }
  return out;
}

/**
 * What the server render does with the API's answer. Only a definite 404 is a dead end; a 429 (the limit may be the
 * shared one, or the customer's own but about to reset), any other failure or a network error → `retry`: the page
 * loads again from the browser, which reaches the API with its own IP.
 */
export function ssrOutcome(status: number): 'invalid' | 'retry' | 'parse' {
  if (status === 404) return 'invalid';
  if (status >= 200 && status < 300) return 'parse';
  return 'retry';
}
