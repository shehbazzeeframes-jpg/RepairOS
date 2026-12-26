import {
  type ApiError,
  EMAIL_VERIFY_ERROR_REDIRECT,
  PILOT_CODE_CHECKS_PER_HOUR,
  RESET_PASSWORD_PAGE,
  TWO_FACTOR_LOCK_SECONDS,
  TWO_FACTOR_MAX_FAILURES,
} from '@repairos/contracts';
import { fromNodeHeaders } from 'better-auth/node';
import { symmetricDecrypt } from 'better-auth/crypto';
import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { sendApiError, toApiError } from '../common/api-error.filter';
import { clientIp } from '../common/client-ip';
import { apiError, ApiException } from '../common/errors';
import { jsonBody } from '../common/json-body';
import { originAllowed, refuseCrossSite } from '../common/origin-guard';
import type { RateLimitStore } from '../common/rate-limit-store';
import type { AppConfig } from '../config';
import type { PrismaService } from '../prisma/prisma.service';
import { releasePilotCode, reservePilotCode } from '../beta/pilot-codes';
import { type Auth, AUTH_CLIENT_IP_HEADER, type AuthRequestState, authRequestState, verifiedRedirect } from './auth';
import { recheckPassword } from './password-recheck';
import { assertPasswordStrong } from './password-policy';
import { normaliseEmail, type StoreFor } from './rate-limit';
import type { SecurityEvents } from './security-events';
import { claimTotpStep, matchTotpStep, totpKey } from './totp-replay';

/**
 * Sprint 7 "auth front": everything in front of Better Auth (BA) on /api/auth/*.
 *  - only the BA routes the apps use are reachable (`ALLOWED_AUTH_ROUTES`); get-session, list-sessions, update-user,
 *    revoke-*, change-email, delete-user … answer 404 (SEC-03, SEC-07);
 *  - JSON bodies only, 64 KB (SEC-07); the client IP header BA records on sessions is set by the API's rule;
 *  - rate limits in the shared Redis store (B32, SEC-01 per-account sign-in bucket, 2FA attempts per IP);
 *  - new passwords: min 10 + common list (S1, SEC-15); change-password always revokes other sessions (SEC-02);
 *  - sign-up: name 1–80, no image, SIGNUP_MODE / pilot code / invite token (PB1), verification redirect (AS4);
 *  - POSTs must pass the SEC-04 origin rule first (BUG-S7QA-01), before any limit or code check;
 *  - turning 2FA off also needs a current code (AS1.4); new backup codes need a current authenticator code, and
 *    `enable` is refused while 2FA is on (review B1); the password is checked before the code (BUG-S7QA-02); these
 *    session-side codes count towards the per-user lockout; a TOTP code is accepted once (BUG-S7QA-03);
 * and `authHandler` serves BA itself, removing session tokens from JSON bodies (SEC-03), adding Retry-After to the
 * 2FA lockout and recording security events (AS3 emails, platform audit).
 */

export interface AuthFrontDeps {
  config: AppConfig;
  auth: Auth;
  prisma: PrismaService;
  limits: RateLimitStore;
  security: SecurityEvents;
  /** Validates an invite token for sign-up in code mode (PB1.4): the invite's email, or null. */
  pendingInviteEmail: (token: string) => Promise<string | null>;
}

/** `METHOD path` (path below /api/auth; `:token` matches one segment). */
export const ALLOWED_AUTH_ROUTES = [
  'POST /sign-up/email',
  'POST /sign-in/email',
  'POST /sign-out',
  'POST /request-password-reset',
  'GET /reset-password/:token',
  'POST /reset-password',
  'POST /change-password',
  'POST /send-verification-email',
  'GET /verify-email',
  'POST /two-factor/enable',
  'POST /two-factor/disable',
  'POST /two-factor/verify-totp',
  'POST /two-factor/verify-backup-code',
  'POST /two-factor/generate-backup-codes',
] as const;

const BASE = '/api/auth';
const WINDOW_MS = 60_000;

function routeAllowed(method: string, path: string): boolean {
  const rel = path.startsWith(BASE) ? path.slice(BASE.length) || '/' : path;
  return ALLOWED_AUTH_ROUTES.some((r) => {
    const [m, p] = r.split(' ') as [string, string];
    if (m !== method && !(m === 'GET' && method === 'HEAD')) return false;
    const re = new RegExp(`^${p.replace(/:[a-z]+/g, '[^/]+')}/?$`);
    return re.test(rel);
  });
}

function tooMany(_req: Request, res: Response) {
  const body: ApiError = { statusCode: 429, code: 'RATE_LIMITED', message: 'Too many attempts. Try again in a minute.' };
  sendApiError(res, body);
}

const isJson = (req: Request) => {
  const type = req.headers['content-type'];
  return !type || /^application\/json\b/i.test(type);
};

const bodyOf = (req: Request): Record<string, unknown> =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Record<string, unknown>) : {};

type FrontRequest = Request & { authFront?: { pilotCodeId?: string } };

/** Wraps an async middleware so a thrown ApiException becomes the ApiError response. */
const wrap =
  (fn: (req: Request, res: Response) => Promise<void> | void) =>
  (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => fn(req, res))
      .then(() => next(), (err: unknown) => sendApiError(res, toApiError(err)));
  };

/** The user of a pending 2FA sign-in challenge (cookie `…two_factor` = `<identifier>.<signature>`). */
async function challengeUser(prisma: PrismaService, req: Request): Promise<string | null> {
  const cookie = req.headers.cookie ?? '';
  const m = cookie.match(/(?:^|;\s*)(?:__Secure-)?repairos\.two_factor=([^;]+)/);
  if (!m) return null;
  let value: string;
  try {
    value = decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
  const identifier = value.slice(0, value.lastIndexOf('.'));
  if (!identifier.startsWith('2fa-')) return null;
  const v = await prisma.base.verification.findFirst({ where: { identifier }, select: { value: true } });
  return v?.value ?? null;
}

export function authFront(deps: AuthFrontDeps): Router {
  const { config, limits } = deps;
  const storeFor: StoreFor = (name) => limits.expressStore(name);
  const max = config.authRateLimitMax;
  const router = express.Router();
  const ip = (req: Request) => clientIp(req, config.internalSsrSecret);
  const expectedOrigin = new URL(config.appUrl).origin;
  const common = { windowMs: WINDOW_MS, standardHeaders: 'draft-7' as const, legacyHeaders: false, handler: tooMany };

  // Allow-list, JSON only, 64 KB, client IP for Better Auth.
  router.use(BASE, (req: Request, res: Response, next: NextFunction) => {
    if (!routeAllowed(req.method, req.baseUrl + req.path)) {
      sendApiError(res, { statusCode: 404, code: 'NOT_FOUND', message: 'Not found' });
      return;
    }
    // BUG-S7QA-01: the SEC-04 origin rule before anything else here (rate limits, pilot codes, 2FA code checks), so a
    // foreign-origin request is refused (403) before it can count towards a limit or the 2FA lockout. Better Auth's
    // own origin/CSRF check still runs behind it.
    if (req.method === 'POST' && !originAllowed(req, expectedOrigin)) {
      refuseCrossSite(req, res);
      return;
    }
    if (req.method === 'POST' && !isJson(req)) {
      sendApiError(res, { statusCode: 415, code: 'VALIDATION_FAILED', message: 'Send JSON (Content-Type: application/json)' });
      return;
    }
    req.headers[AUTH_CLIENT_IP_HEADER] = ip(req);
    next();
  });
  router.use(BASE, jsonBody('64kb'));

  // --- Rate limits (Redis store) ---
  const signIn = [`${BASE}/sign-in/email`];
  router.use(
    signIn,
    rateLimit({ ...common, limit: max * 5, skipSuccessfulRequests: true, keyGenerator: (req) => `ip:${ip(req)}`, store: storeFor('sign-in-ip') }),
    rateLimit({
      ...common,
      limit: max,
      skipSuccessfulRequests: true,
      keyGenerator: (req) => `ip-email:${ip(req)}|${normaliseEmail(req.body)}`,
      store: storeFor('sign-in-ip-email'),
    }),
    // SEC-01: per account, whatever the IP (20 failures per 15 minutes by default, same 429 as the IP limits).
    rateLimit({
      ...common,
      windowMs: config.signInPerAccount.windowSeconds * 1000,
      limit: config.signInPerAccount.max,
      skipSuccessfulRequests: true,
      keyGenerator: (req) => `email:${normaliseEmail(req.body)}`,
      store: storeFor('sign-in-email'),
      handler: (req, res) => {
        // SEC-01: the user id, never the email, in the alert line.
        const email = normaliseEmail(req.body);
        void deps.prisma.base.user
          .findFirst({ where: { email: { equals: email, mode: 'insensitive' } }, select: { id: true } })
          .then((u) => req.log?.warn(`ALERT auth-account-throttled user=${u?.id ?? 'unknown'}`))
          .catch(() => req.log?.warn('ALERT auth-account-throttled user=unknown'));
        tooMany(req, res);
      },
    }),
  );
  router.use(`${BASE}/sign-up/email`, rateLimit({ ...common, limit: max, keyGenerator: (req) => `ip:${ip(req)}`, store: storeFor('sign-up-ip') }));
  router.use(
    [`${BASE}/request-password-reset`, `${BASE}/reset-password`, `${BASE}/change-password`, `${BASE}/send-verification-email`],
    rateLimit({ ...common, limit: max, keyGenerator: (req) => `ip-email:${ip(req)}|${normaliseEmail(req.body)}`, store: storeFor('reset-ip-email') }),
  );
  // AS1.2: 2FA codes per IP (the per-user lockout is Better Auth's: 5 wrong codes → 15 minutes).
  router.use(
    [`${BASE}/two-factor/verify-totp`, `${BASE}/two-factor/verify-backup-code`, `${BASE}/two-factor/disable`, `${BASE}/two-factor/enable`, `${BASE}/two-factor/generate-backup-codes`],
    rateLimit({ ...common, limit: max * 2, keyGenerator: (req) => `ip:${ip(req)}`, store: storeFor('two-factor-ip') }),
  );

  // --- Body rules ---
  // D4: the reset link must land on the web app's /reset-password page; default it when the client omits it.
  router.post(`${BASE}/request-password-reset`, (req, _res, next) => {
    const body = bodyOf(req);
    if (!body.redirectTo) body.redirectTo = `${config.appUrl}${RESET_PASSWORD_PAGE}`;
    req.body = body;
    next();
  });
  router.post(
    `${BASE}/reset-password`,
    wrap((req) => assertPasswordStrong(bodyOf(req).newPassword, 'newPassword')),
  );
  router.post(
    `${BASE}/change-password`,
    wrap((req) => {
      const body = bodyOf(req);
      assertPasswordStrong(body.newPassword, 'newPassword');
      // SEC-02 / S1: changing the password always signs out every other session.
      body.revokeOtherSessions = true;
      req.body = body;
    }),
  );
  router.post(`${BASE}/send-verification-email`, (req, _res, next) => {
    const body = bodyOf(req);
    body.callbackURL = verifiedRedirect(config);
    req.body = body;
    next();
  });
  router.post(
    `${BASE}/sign-up/email`,
    wrap(async (req, res) => {
      const body = bodyOf(req);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (name.length < 1 || name.length > 80) {
        throw new ApiException(400, 'VALIDATION_FAILED', 'Enter your name (up to 80 characters)', [{ path: ['name'], message: 'Enter your name (up to 80 characters)' }]);
      }
      assertPasswordStrong(body.password);
      const pilotCode = typeof body.pilotCode === 'string' && body.pilotCode.trim() ? body.pilotCode : null;
      const inviteToken = typeof body.inviteToken === 'string' && body.inviteToken.trim() ? body.inviteToken : null;
      const email = normaliseEmail(body);
      // Only the fields Better Auth should see (SEC-07: no image, no extra fields).
      req.body = { name, email: body.email, password: body.password, callbackURL: verifiedRedirect(config) };

      let invited = false;
      if (inviteToken && config.signupMode === 'code') {
        const inviteEmail = await deps.pendingInviteEmail(inviteToken).catch(() => null);
        invited = !!inviteEmail && inviteEmail.trim().toLowerCase() === email;
      }
      if (pilotCode) {
        await limits.enforce(res, 'pilot-code-ip', ip(req), PILOT_CODE_CHECKS_PER_HOUR, 3600, 'Too many tries. Try again in an hour.');
        const reserved = await reservePilotCode(deps.prisma.base, pilotCode);
        if (!reserved) throw apiError('PILOT_CODE_INVALID');
        (req as FrontRequest).authFront = { pilotCodeId: reserved.id };
      } else if (config.signupMode === 'code' && !invited) {
        throw apiError('PILOT_CODE_INVALID');
      }
    }),
  );
  /** The signed-in user (null without a session). */
  async function sessionInfo(req: Request): Promise<{ id: string; email: string; twoFactorEnabled: boolean } | null> {
    const session = await deps.auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null);
    if (!session) return null;
    return { id: session.user.id, email: session.user.email, twoFactorEnabled: !!(session.user as { twoFactorEnabled?: boolean }).twoFactorEnabled };
  }

  type TwoFactorRow = { id: string; secret: string; verified: boolean | null; lockedUntil: Date | null };
  const twoFactorOf = (userId: string): Promise<TwoFactorRow | null> =>
    deps.prisma.base.twoFactor.findFirst({ where: { userId }, select: { id: true, secret: true, verified: true, lockedUntil: true } });

  const isLocked = (tf: TwoFactorRow, now = Date.now()) => !!tf.lockedUntil && tf.lockedUntil.getTime() > now;

  /** 429 with Retry-After while the per-user 2FA lock (shared with Better Auth's sign-in step) is on. */
  function assertNotLocked(tf: TwoFactorRow, res: Response): void {
    const now = Date.now();
    if (!isLocked(tf, now)) return;
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((tf.lockedUntil!.getTime() - now) / 1000))));
    throw new ApiException(429, 'RATE_LIMITED', 'Too many wrong codes. Try again in 15 minutes.');
  }

  const REPLAYED_MESSAGE = 'That code was already used. Wait for the next code from your app.';

  /**
   * A wrong (or replayed) code: +1 failure on the `two_factors` row (5 → locked for 15 minutes; the same columns and
   * rule as Better Auth's sign-in step, so either side's failures lock both), `auth.2fa_failed` (no code values),
   * then 400 VALIDATION_FAILED on `code`.
   */
  async function codeFailed(tf: TwoFactorRow, userId: string, kind: 'totp' | 'backup_code', step: 'session' | 'sign_in', replayed: boolean): Promise<never> {
    const now = Date.now();
    // Atomic increment, then lock once the budget is spent. An expired lock starts a new count.
    const expired = !!tf.lockedUntil && tf.lockedUntil.getTime() <= now;
    const updated = await deps.prisma.base.twoFactor.update({
      where: { id: tf.id },
      data: expired ? { failedVerificationCount: 1, lockedUntil: null } : { failedVerificationCount: { increment: 1 } },
      select: { failedVerificationCount: true },
    });
    if (updated.failedVerificationCount >= TWO_FACTOR_MAX_FAILURES) {
      await deps.prisma.base.twoFactor.updateMany({
        where: { id: tf.id, failedVerificationCount: { gte: TWO_FACTOR_MAX_FAILURES } },
        data: { lockedUntil: new Date(now + TWO_FACTOR_LOCK_SECONDS * 1000) },
      });
    }
    await deps.security.record(userId, 'auth.2fa_failed', { data: { method: kind, step, ...(replayed ? { reason: 'replayed' } : {}) } });
    const message = replayed ? REPLAYED_MESSAGE : "That code isn't right. Try the current code from your app.";
    throw new ApiException(400, 'VALIDATION_FAILED', message, [{ path: ['code'], message: replayed ? 'That code was already used' : "That code isn't right" }]);
  }

  /**
   * Review B1: a code typed while signed in (disable, generate-backup-codes). Better Auth checks these with no
   * per-user lockout (only its sign-in step counts failures), so this does the same bookkeeping on the same
   * `two_factors` columns: a lock set here also stops the sign-in step, and the other way round. A right code clears
   * the count. BUG-S7QA-03: a TOTP code is accepted once (the user's last accepted step, in Redis); a replay counts
   * as a wrong code. The caller has checked the lock and the password (BUG-S7QA-02) already.
   */
  async function verifySessionCode(req: Request, tf: TwoFactorRow, userId: string, code: string, kind: 'totp' | 'backup_code'): Promise<void> {
    const headers = fromNodeHeaders(req.headers);
    let ok: boolean;
    try {
      if (kind === 'totp') await deps.auth.api.verifyTOTP({ body: { code }, headers });
      else await deps.auth.api.verifyBackupCode({ body: { code, disableSession: true }, headers });
      ok = true;
    } catch {
      ok = false;
    }
    if (ok && kind === 'totp') {
      const step = matchTotpStep(await totpKey(config.authSecret, tf.secret), code);
      if (step === null) ok = false;
      else if (!(await claimTotpStep(limits, userId, step))) await codeFailed(tf, userId, kind, 'session', true);
    }
    if (!ok) await codeFailed(tf, userId, kind, 'session', false);
    await deps.prisma.base.twoFactor.updateMany({ where: { id: tf.id }, data: { failedVerificationCount: 0, lockedUntil: null } });
  }

  /**
   * The session-side 2FA routes (disable, generate-backup-codes), in this order: 429 while locked; the password
   * (BUG-S7QA-02: before any code is looked at, so a wrong password never uses up a backup code nor counts as a wrong
   * code; it counts in the password re-check buckets instead); then the code. Without a signed-in user with 2FA on,
   * Better Auth answers as it does without a code.
   */
  async function checkPasswordThenCode(req: Request, res: Response, password: unknown, code: string, kind: 'totp' | 'backup_code'): Promise<void> {
    const user = await sessionInfo(req);
    if (!user?.twoFactorEnabled) return;
    const tf = await twoFactorOf(user.id);
    if (!tf) return;
    assertNotLocked(tf, res);
    if (typeof password !== 'string' || !password) {
      throw new ApiException(400, 'VALIDATION_FAILED', 'Enter your password', [{ path: ['password'], message: 'Enter your password' }]);
    }
    await recheckPassword({ prisma: deps.prisma, auth: deps.auth, limits, config, warn: (line) => req.log?.warn(line) }, user, ip(req), password, res);
    await verifySessionCode(req, tf, user.id, code, kind);
  }

  // B1: setting up 2FA again while it is on would replace the secret with the password alone. Turn it off first.
  router.post(
    `${BASE}/two-factor/enable`,
    wrap(async (req) => {
      const session = await sessionInfo(req);
      if (session?.twoFactorEnabled) {
        throw new ApiException(409, 'CONFLICT', 'Two-step verification is already on. Turn it off first to set it up again.');
      }
    }),
  );
  /**
   * BUG-S7QA-03: the sign-in step and the enrolment verify accept a TOTP code once. Better Auth verifies the code; here
   * the code's time step is claimed first (atomic in Redis, so two parallel requests can't both use it). A replay is
   * refused (400 VALIDATION_FAILED on `code`) and, once 2FA is on, counts as a wrong code. A code that matches no
   * step goes on to Better Auth, which refuses and counts it as before.
   */
  router.post(
    `${BASE}/two-factor/verify-totp`,
    wrap(async (req) => {
      const code = typeof bodyOf(req).code === 'string' ? (bodyOf(req).code as string) : '';
      const session = await sessionInfo(req);
      const userId = session?.id ?? (await challengeUser(deps.prisma, req));
      if (!userId || !code) return;
      const tf = await twoFactorOf(userId);
      if (!tf || isLocked(tf)) return; // Better Auth answers (429 while locked on the sign-in step).
      const step = matchTotpStep(await totpKey(config.authSecret, tf.secret).catch(() => Buffer.alloc(0)), code);
      if (step === null) return;
      if (await claimTotpStep(limits, userId, step)) return;
      if (tf.verified !== false) await codeFailed(tf, userId, 'totp', session ? 'session' : 'sign_in', true);
      throw new ApiException(400, 'VALIDATION_FAILED', REPLAYED_MESSAGE, [{ path: ['code'], message: 'That code was already used' }]);
    }),
  );
  // AS1.4: turning 2FA off needs the password and a current authenticator or backup code.
  router.post(
    `${BASE}/two-factor/disable`,
    wrap(async (req, res) => {
      const body = bodyOf(req);
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (code.length < 6) throw new ApiException(400, 'VALIDATION_FAILED', 'Enter a code from your authenticator app or a backup code', [{ path: ['code'], message: 'Enter a code' }]);
      await checkPasswordThenCode(req, res, body.password, code, /^\d{6}$/.test(code) ? 'totp' : 'backup_code');
      req.body = { password: body.password };
    }),
  );
  // B1: new backup codes need the password and a current authenticator code. A backup code is not enough: otherwise
  // the password alone could mint codes and then turn 2FA off with one of them.
  router.post(
    `${BASE}/two-factor/generate-backup-codes`,
    wrap(async (req, res) => {
      const body = bodyOf(req);
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) {
        throw new ApiException(400, 'VALIDATION_FAILED', 'Enter the 6-digit code from your authenticator app', [{ path: ['code'], message: 'Enter the 6-digit code' }]);
      }
      await checkPasswordThenCode(req, res, body.password, code, 'totp');
      req.body = { password: body.password };
    }),
  );

  return router;
}

/**
 * The Better Auth routes in `ALLOWED_AUTH_ROUTES` whose JSON body can carry a session token (SEC-03): sign-in and
 * sign-up, the two 2FA sign-in steps (and the enrolment verify-totp, which mints a new session), and change-password,
 * which mints a new session because the front always revokes the others (review S1). `authHandler` strips `token`
 * from EVERY JSON body it serves, so a route missing here still leaks nothing; the list documents where tokens come
 * from and drives the regression test that walks them.
 */
export const STRIP_TOKEN_PATHS = new Set([
  '/sign-in/email',
  '/sign-up/email',
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/change-password',
]);

/** Removes every `token` property (top level, `session.token`, any depth) from a BA JSON body (SEC-03, review S1). */
export function stripTokens(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(stripTokens);
  if (!body || typeof body !== 'object') return body;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    if (k === 'token') continue;
    out[k] = stripTokens(v);
  }
  return out;
}

interface SessionUser {
  userId: string;
  twoFactorEnabled: boolean;
}

/**
 * Serves Better Auth (instead of `toNodeHandler`): builds the Web Request from the already-parsed JSON body, runs the
 * handler inside the per-request state (pilot code), then post-processes the response.
 */
export function authHandler(deps: AuthFrontDeps) {
  const { auth, config, prisma, security } = deps;

  async function sessionUser(req: Request): Promise<SessionUser | null> {
    try {
      const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
      if (!s) return null;
      return { userId: s.user.id, twoFactorEnabled: !!(s.user as { twoFactorEnabled?: boolean }).twoFactorEnabled };
    } catch {
      return null;
    }
  }

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const rel = req.path.startsWith(BASE) ? req.path.slice(BASE.length) : req.path;
      const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null;
      // Who the request is about, read before Better Auth changes it.
      let before: SessionUser | null = null;
      let resetUserId: string | null = null;
      let challengeUserId: string | null = null;
      if (['/two-factor/verify-totp', '/two-factor/disable', '/two-factor/generate-backup-codes', '/change-password'].includes(rel)) {
        before = await sessionUser(req);
      }
      if (rel === '/reset-password' && req.method === 'POST') {
        const token = bodyOf(req).token;
        if (typeof token === 'string') {
          const v = await prisma.base.verification.findFirst({ where: { identifier: `reset-password:${token}` }, select: { value: true } });
          resetUserId = v?.value ?? null;
        }
      }
      if ((rel === '/two-factor/verify-totp' || rel === '/two-factor/verify-backup-code') && !before) challengeUserId = await challengeUser(prisma, req);

      const url = new URL(req.originalUrl, config.appUrl);
      const headers = fromNodeHeaders(req.headers);
      headers.delete('content-length');
      const init: RequestInit = { method: req.method, headers };
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        headers.set('content-type', 'application/json');
        init.body = JSON.stringify(req.body ?? {});
      }
      const state: AuthRequestState = { pilotCodeId: (req as FrontRequest).authFront?.pilotCodeId };
      const response = await authRequestState.run(state, () => auth.handler(new Request(url, init)));
      if (state.pilotCodeId && !state.pilotCodeBound) await releasePilotCode(prisma.base, state.pilotCodeId).catch(() => undefined);

      const ok = response.status >= 200 && response.status < 300;
      const subject = before?.userId ?? challengeUserId;
      // --- Security events (AS3, platform audit) ---
      if (ok && rel === '/two-factor/verify-totp' && before && !before.twoFactorEnabled) {
        await security.record(before.userId, 'auth.2fa_enabled', { notice: 'two_factor_on', userAgent });
      } else if (ok && rel === '/two-factor/disable' && before) {
        await security.record(before.userId, 'auth.2fa_disabled', { notice: 'two_factor_off', userAgent });
      } else if (ok && rel === '/two-factor/generate-backup-codes' && before) {
        await security.record(before.userId, 'auth.backup_codes_regenerated', { notice: 'backup_codes', userAgent });
      } else if (ok && rel === '/change-password' && before) {
        await security.record(before.userId, 'auth.password_changed', { notice: 'password_changed', userAgent, data: { via: 'change' } });
      } else if (ok && rel === '/reset-password' && resetUserId) {
        await security.record(resetUserId, 'auth.password_changed', { notice: 'password_changed', userAgent, data: { via: 'reset' } });
      } else if (!ok && (rel === '/two-factor/verify-totp' || rel === '/two-factor/verify-backup-code') && subject && response.status !== 429) {
        await security.record(subject, 'auth.2fa_failed', { data: { method: rel.endsWith('totp') ? 'totp' : 'backup_code' } });
      }

      // --- Response ---
      res.status(response.status);
      for (const cookie of response.headers.getSetCookie()) res.append('Set-Cookie', cookie);
      response.headers.forEach((value, key) => {
        if (key === 'set-cookie' || key === 'content-length' || key === 'content-encoding' || key === 'transfer-encoding') return;
        res.setHeader(key, value);
      });
      // AS2 / ask 9: the 2FA lockout's 429 says when to try again.
      if (response.status === 429 && !response.headers.get('retry-after') && subject) {
        const tf = await prisma.base.twoFactor.findFirst({ where: { userId: subject }, select: { lockedUntil: true } });
        const secs = tf?.lockedUntil ? Math.ceil((tf.lockedUntil.getTime() - Date.now()) / 1000) : 0;
        res.setHeader('Retry-After', String(Math.max(1, secs || 900)));
      }
      // AS4: a bad or expired verification link lands on the sign-in page.
      const location = response.headers.get('location');
      if (rel === '/verify-email' && location && /[?&]error=/.test(location)) res.setHeader('Location', `${config.appUrl}${EMAIL_VERIFY_ERROR_REDIRECT}`);

      const type = response.headers.get('content-type') ?? '';
      const raw = Buffer.from(await response.arrayBuffer());
      // SEC-03 / review S1: no JSON body from Better Auth carries a session token, whatever the route.
      if (/application\/json/i.test(type) && raw.length) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw.toString('utf8'));
        } catch {
          parsed = undefined;
        }
        if (parsed !== undefined) {
          res.send(Buffer.from(JSON.stringify(stripTokens(parsed))));
          return;
        }
      }
      res.end(raw);
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Remaining unused backup codes of a user (AS1, ask 6: count only). Better Auth stores them encrypted with
 * BETTER_AUTH_SECRET as a JSON list; 0 when 2FA is off or the list can't be read.
 */
export async function backupCodesLeft(prisma: PrismaService, secret: string, userId: string): Promise<number> {
  const row = await prisma.base.twoFactor.findFirst({ where: { userId }, select: { backupCodes: true, verified: true } });
  return backupCodesLeftOf(row, secret);
}

/** `backupCodesLeft` for a `two_factors` row the caller already read (GET /api/me reads it in its transaction). */
export async function backupCodesLeftOf(row: { backupCodes: string; verified: boolean } | null | undefined, secret: string): Promise<number> {
  if (!row || row.verified === false) return 0;
  try {
    const list = JSON.parse(await symmetricDecrypt({ key: secret, data: row.backupCodes })) as unknown;
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

