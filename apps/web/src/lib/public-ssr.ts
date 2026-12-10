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
 * The browser's IP as the front proxy reported it: the first hop of `x-forwarded-for`, else `x-real-ip`.
 * (The web server must sit behind a proxy that sets these; see TRUST_PROXY in the decision log.)
 */
export function clientIpFrom(h: HeaderReader): string | null {
  const first = h.get('x-forwarded-for')?.split(',')[0];
  return normalizeIp(first) ?? normalizeIp(h.get('x-real-ip'));
}

/**
 * Headers for the server-side API call. Never copies the incoming request's headers: only `Accept`, plus the client IP
 * and the shared secret when both are known (an IP without the secret would be ignored by the API anyway).
 */
export function ssrApiHeaders(incoming: HeaderReader, secret: string | undefined = process.env.INTERNAL_SSR_SECRET): Record<string, string> {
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
