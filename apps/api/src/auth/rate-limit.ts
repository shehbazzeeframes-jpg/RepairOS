import type { ApiError } from '@repairos/contracts';
import express, { type Request, type Response, type Router } from 'express';
import { rateLimit, type Store } from 'express-rate-limit';
import { sendApiError } from '../common/api-error.filter';

const WINDOW_MS = 60_000;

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

/** The credential-route limits moved to auth-front.ts (Sprint 7). */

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
