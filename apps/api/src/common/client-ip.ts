import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';

/**
 * Review H1: the web app renders the public status page on its server, so every customer's request reaches the API
 * from the web server's address. Its server-side loader forwards the browser's IP in `X-RepairOS-Client-IP`, proven
 * by `X-RepairOS-Internal: <INTERNAL_SSR_SECRET>`. The forwarded IP is used ONLY when that secret matches
 * (constant-time); anything else falls back to `req.ip` (express `trust proxy`, see docs/ARCHITECTURE.md).
 * Both headers are dropped from the logs (common/log-redact.ts).
 */
export const CLIENT_IP_HEADER = 'x-repairos-client-ip';
export const INTERNAL_HEADER = 'x-repairos-internal';

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Constant-time string comparison (hashing first makes the lengths equal). */
export function secretMatches(given: string | undefined, secret: string): boolean {
  if (typeof given !== 'string' || !secret) return false;
  return timingSafeEqual(digest(given), digest(secret));
}

const single = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? undefined : v);

/** The real client IP of a request (see above). */
export function clientIp(req: Request, internalSecret: string): string {
  const fallback = req.ip ?? req.socket.remoteAddress ?? 'unknown';
  const forwarded = single(req.headers[CLIENT_IP_HEADER])?.trim();
  if (!forwarded) return fallback;
  if (!secretMatches(single(req.headers[INTERNAL_HEADER]), internalSecret)) return fallback;
  return isIP(forwarded) ? forwarded : fallback;
}
