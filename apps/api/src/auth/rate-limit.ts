import { type ApiError, RESET_PASSWORD_PAGE } from '@repairos/contracts';
import express, { type Request, type Response, type Router } from 'express';
import { rateLimit, type Store } from 'express-rate-limit';
import { sendApiError } from '../common/api-error.filter';
import { jsonBody } from '../common/json-body';

const WINDOW_MS = 60_000;

const SIGN_IN = ['/api/auth/sign-in'];
const SIGN_UP = ['/api/auth/sign-up'];
const RESET = ['/api/auth/request-password-reset', '/api/auth/reset-password', '/api/auth/change-password'];

function tooMany(_req: Request, res: Response) {
  const body: ApiError = { statusCode: 429, code: 'RATE_LIMITED', message: 'Too many attempts. Try again in a minute.' };
  sendApiError(res, body);
}

const ipOf = (req: Request) => req.ip ?? req.socket.remoteAddress ?? 'unknown';

export function normaliseEmail(body: unknown): string {
  const email = (body as { email?: unknown } | undefined)?.email;
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

/** Backlog B32: where a limiter keeps its counters (the shared Redis store in the app; in-memory when not given). */
export type StoreFor = (name: string) => Store | undefined;
const memory: StoreFor = () => undefined;

/** §3: the public invite preview (GET /api/invites/:token) is limited per IP, so tokens can't be probed quickly. */
export function invitePreviewRateLimit(max: number, storeFor: StoreFor = memory): Router {
  const router = express.Router();
  router.get(
    '/api/invites/:token',
    rateLimit({
      windowMs: WINDOW_MS,
      limit: max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: tooMany,
      keyGenerator: (req) => `invite-preview:${ipOf(req)}`,
      store: storeFor('invite-preview'),
    }),
  );
  return router;
}

/**
 * Rate limits for credential endpoints, each with its own bucket (backlog B32: in the shared Redis store, so every API
 * instance sees the same counts; in-memory only when no store is given):
 *  - sign-in: per IP + normalised email (`max`), plus a looser per-IP cap (`5 × max`) against
 *    spraying many emails; successful sign-ins are not counted;
 *  - sign-up: per IP (`max`);
 *  - password reset/change: per IP + email (`max`).
 * JSON bodies of these routes are parsed here so the email can be read; Better Auth accepts a
 * pre-parsed body.
 */
export function authRateLimits(max: number, appUrl: string, storeFor: StoreFor = memory): Router {
  const router = express.Router();
  const common = { windowMs: WINDOW_MS, standardHeaders: 'draft-7' as const, legacyHeaders: false, handler: tooMany };

  router.use([...SIGN_IN, ...SIGN_UP, ...RESET], jsonBody('64kb'));
  // D4: the reset link must land on the web app's /reset-password page; default it when the client omits it.
  router.post('/api/auth/request-password-reset', (req, _res, next) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (body && typeof body === 'object' && !body.redirectTo) body.redirectTo = `${appUrl}${RESET_PASSWORD_PAGE}`;
    next();
  });

  router.use(
    SIGN_IN,
    rateLimit({ ...common, limit: max * 5, skipSuccessfulRequests: true, keyGenerator: (req) => `ip:${ipOf(req)}`, store: storeFor('sign-in-ip') }),
    rateLimit({
      ...common,
      limit: max,
      skipSuccessfulRequests: true,
      keyGenerator: (req) => `ip-email:${ipOf(req)}|${normaliseEmail(req.body)}`,
      store: storeFor('sign-in-ip-email'),
    }),
  );
  router.use(SIGN_UP, rateLimit({ ...common, limit: max, keyGenerator: (req) => `ip:${ipOf(req)}`, store: storeFor('sign-up-ip') }));
  router.use(
    RESET,
    rateLimit({ ...common, limit: max, keyGenerator: (req) => `ip-email:${ipOf(req)}|${normaliseEmail(req.body)}`, store: storeFor('reset-ip-email') }),
  );
  return router;
}
