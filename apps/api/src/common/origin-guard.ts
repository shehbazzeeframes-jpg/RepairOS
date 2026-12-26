import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { sendApiError } from './api-error.filter';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Prefixes with their own request authentication (Better Auth's origin check, signatures, cron secret, public forms).
 * Matched against `normalisePath(req.path)` only.
 */
export const ORIGIN_EXEMPT = /^\/api\/(auth|webhooks|billing\/webhooks|cron|public)(\/|$)/;

/**
 * Review S2: the path the exemption is decided on. Express and Nest route case-insensitively and some clients send
 * `//`, a trailing `/` or percent-encoded letters, so: percent-decoded (repeatedly, up to 3 times), lower-cased, runs of
 * `/` collapsed, trailing `/` dropped. Returns null when the path cannot be decoded or has a `.`/`..` segment: such a
 * request is never exempt.
 */
export function normalisePath(path: string): string | null {
  let p = path;
  try {
    for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(p); i++) p = decodeURIComponent(p);
  } catch {
    return null;
  }
  if (/%[0-9a-f]{2}/i.test(p) || p.includes('\\')) return null;
  p = p.toLowerCase().replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (p.split('/').some((seg) => seg === '.' || seg === '..')) return null;
  return p;
}

/** True when the origin rule does not apply: a safe method, or a route under ORIGIN_EXEMPT (review S2). */
export function originExempt(method: string, path: string): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) return true;
  const p = normalisePath(path);
  return p !== null && ORIGIN_EXEMPT.test(p);
}

const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none']);
const BODY_TYPES = /^(application\/json|multipart\/form-data)\b/i;

const header = (req: Request, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
};

const hasBody = (req: Request): boolean => {
  const len = header(req, 'content-length');
  if (len !== undefined) return Number(len) > 0;
  return header(req, 'transfer-encoding') !== undefined;
};

/**
 * SEC-04 (CSRF defence in depth, on top of SameSite=Lax cookies): every state-changing request outside ORIGIN_EXEMPT
 * must come from the web app. Decided on the method and the normalised route only (review S2): there is no `/api/`
 * prefix test any more, so `/API/customers`, `//api/customers/` or `/api/%63ustomers` are checked like `/api/customers`.
 *  - `Origin` present → it must equal APP_URL's origin;
 *  - `Origin` absent → `Sec-Fetch-Site` must be `same-origin` or `none`; with neither header, only cookie-less
 *    requests pass (non-browser clients, e.g. health checks and scripts using no session);
 *  - a body must be JSON or multipart (a cross-site HTML form can only send urlencoded/text/plain/multipart, and
 *    multipart still needs the Origin rule above).
 * Anything else → 403 FORBIDDEN (415 for a wrong body type).
 */
/**
 * The SEC-04 origin rule on its own (no exemptions, no body-type check): `Origin` present → it must equal `expected`;
 * absent → `Sec-Fetch-Site` must be `same-origin` or `none`; with neither header, only cookie-less requests pass.
 * BUG-S7QA-01: the auth front applies the same rule to /api/auth/* before it does any work of its own.
 */
export function originAllowed(req: Request, expected: string): boolean {
  const origin = header(req, 'origin');
  if (origin !== undefined) return origin === expected;
  const site = header(req, 'sec-fetch-site');
  return site !== undefined ? ALLOWED_FETCH_SITES.has(site) : !header(req, 'cookie');
}

/** Logs and answers the SEC-04 refusal (403 FORBIDDEN). */
export function refuseCrossSite(req: Request, res: Response): void {
  req.log?.warn({ origin: header(req, 'origin') ?? null }, 'cross-site request refused');
  sendApiError(res, { statusCode: 403, code: 'FORBIDDEN', message: 'This request must come from the RepairOS app' });
}

export function originGuard(appUrl: string): RequestHandler {
  const expected = new URL(appUrl).origin;
  return (req: Request, res: Response, next: NextFunction) => {
    if (originExempt(req.method, req.path)) return next();
    if (!originAllowed(req, expected)) {
      refuseCrossSite(req, res);
      return;
    }
    if (hasBody(req) && !BODY_TYPES.test(header(req, 'content-type') ?? '')) {
      sendApiError(res, { statusCode: 415, code: 'VALIDATION_FAILED', message: 'Send JSON (Content-Type: application/json)' });
      return;
    }
    next();
  };
}
