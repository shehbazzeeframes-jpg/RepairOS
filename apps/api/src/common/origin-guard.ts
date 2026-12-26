import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { sendApiError } from './api-error.filter';

/** Prefixes with their own request authentication (Better Auth's origin check, signatures, cron secret, public forms). */
export const ORIGIN_EXEMPT = /^\/api\/(auth|webhooks|billing\/webhooks|cron|public)(\/|$)/;

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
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
 * SEC-04 (CSRF defence in depth, on top of SameSite=Lax cookies): every state-changing /api request outside
 * ORIGIN_EXEMPT must come from the web app.
 *  - `Origin` present → it must equal APP_URL's origin;
 *  - `Origin` absent → `Sec-Fetch-Site` must be `same-origin` or `none`; with neither header, only cookie-less
 *    requests pass (non-browser clients, e.g. health checks and scripts using no session);
 *  - a body must be JSON or multipart (a cross-site HTML form can only send urlencoded/text/plain/multipart, and
 *    multipart still needs the Origin rule above).
 * Anything else → 403 FORBIDDEN (415 for a wrong body type).
 */
export function originGuard(appUrl: string): RequestHandler {
  const expected = new URL(appUrl).origin;
  return (req: Request, res: Response, next: NextFunction) => {
    if (SAFE_METHODS.has(req.method) || !req.path.startsWith('/api/') || ORIGIN_EXEMPT.test(req.path)) return next();
    const origin = header(req, 'origin');
    let allowed: boolean;
    if (origin !== undefined) allowed = origin === expected;
    else {
      const site = header(req, 'sec-fetch-site');
      allowed = site !== undefined ? ALLOWED_FETCH_SITES.has(site) : !header(req, 'cookie');
    }
    if (!allowed) {
      req.log?.warn({ origin: origin ?? null }, 'cross-site request refused');
      sendApiError(res, { statusCode: 403, code: 'FORBIDDEN', message: 'This request must come from the RepairOS app' });
      return;
    }
    if (hasBody(req) && !BODY_TYPES.test(header(req, 'content-type') ?? '')) {
      sendApiError(res, { statusCode: 415, code: 'VALIDATION_FAILED', message: 'Send JSON (Content-Type: application/json)' });
      return;
    }
    next();
  };
}
