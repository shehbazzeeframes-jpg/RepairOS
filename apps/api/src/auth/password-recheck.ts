import { PASSWORD_RECHECK_IP_MAX_FAILURES, PASSWORD_RECHECK_MAX_FAILURES, PASSWORD_RECHECK_WINDOW_SECONDS } from '@repairos/contracts';
import { apiError, ApiException } from '../common/errors';
import type { RateLimitStore } from '../common/rate-limit-store';
import type { AppConfig } from '../config';
import type { PrismaService } from '../prisma/prisma.service';
import type { Auth } from './auth';

type ResponseHeaders = { setHeader(name: string, value: string): unknown };

export interface PasswordRecheckDeps {
  prisma: PrismaService;
  auth: Auth;
  limits: RateLimitStore;
  config: Pick<AppConfig, 'signInPerAccount'>;
  warn?: (line: string) => void;
}

/**
 * Review S7 (and BUG-S7QA-02): checks the password of a signed-in user. The check is a password oracle for whoever
 * holds the session, so every attempt counts in three Redis buckets first: per user (5 / 15 min), per IP
 * (20 / 15 min) and the SEC-01 per-account sign-in bucket (the same key the sign-in limiter uses, so wrong passwords
 * here and at sign-in share one budget). Any bucket over → 429 RATE_LIMITED with Retry-After and a warn-level
 * `ALERT` line, before the password is looked at. Wrong → 400 PASSWORD_INCORRECT. A right password gives the
 * attempt back, as the sign-in limiter does.
 *
 * Used by the session revoke routes (stale session) and, in the auth front, by `two-factor/disable` and
 * `two-factor/generate-backup-codes` before any 2FA code is looked at.
 */
export async function recheckPassword(
  deps: PasswordRecheckDeps,
  user: { id: string; email: string },
  ip: string,
  password: string,
  res?: ResponseHeaders,
): Promise<void> {
  const email = user.email.trim().toLowerCase();
  const buckets: [name: string, subject: string, max: number, windowSeconds: number][] = [
    ['password-recheck-user', user.id, PASSWORD_RECHECK_MAX_FAILURES, PASSWORD_RECHECK_WINDOW_SECONDS],
    ['password-recheck-ip', ip, PASSWORD_RECHECK_IP_MAX_FAILURES, PASSWORD_RECHECK_WINDOW_SECONDS],
    ['express:sign-in-email', `email:${email}`, deps.config.signInPerAccount.max, deps.config.signInPerAccount.windowSeconds],
  ];
  const hits = await Promise.all(buckets.map(([name, subject, max, win]) => deps.limits.hit(name, subject, max, win)));
  const over = hits.filter((h) => !h.allowed);
  if (over.length) {
    deps.warn?.(`ALERT auth-password-recheck-throttled user=${user.id}`);
    const retryAfter = Math.max(1, ...over.map((h) => h.retryAfter));
    res?.setHeader('Retry-After', String(retryAfter));
    throw new ApiException(429, 'RATE_LIMITED', 'Too many wrong passwords. Try again later.');
  }

  const account = await deps.prisma.base.account.findFirst({
    where: { userId: user.id, providerId: 'credential' },
    select: { password: true },
  });
  const ctx = await deps.auth.$context;
  const ok = !!account?.password && (await ctx.password.verify({ hash: account.password, password }));
  if (!ok) throw apiError('PASSWORD_INCORRECT');
  await Promise.all(buckets.map(([name, subject]) => deps.limits.refund(name, subject)));
}
