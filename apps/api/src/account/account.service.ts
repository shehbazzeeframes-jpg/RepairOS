import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS,
  PASSWORD_RECHECK_IP_MAX_FAILURES,
  PASSWORD_RECHECK_MAX_FAILURES,
  PASSWORD_RECHECK_WINDOW_SECONDS,
  parseUserAgent,
  type RevokeOtherSessionsResponse,
  SESSION_FRESH_SECONDS,
  type SessionListResponse,
} from '@repairos/contracts';
import { AUTH, type Auth } from '../auth/auth';
import type { AuthContext } from '../auth/auth-context';
import { SecurityEvents } from '../auth/security-events';
import { apiError, ApiException, notFound } from '../common/errors';
import { RateLimitStore } from '../common/rate-limit-store';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

type ResponseHeaders = { setHeader(name: string, value: string): unknown };

/** Where a revoke request came from (review S7: the password re-check is limited per IP too). */
export interface RequestOrigin {
  ip: string;
  userAgent: string | null;
}

/**
 * Sprint 7 account routes under /api/me (AS2 sessions, AS1.5 prompt, PB2 changelog/announcements, OB1.4 welcome).
 * Sessions are the user's own rows in `sessions` (platform table, read through the base client by userId); tokens
 * are never selected (SEC-03).
 */
@Injectable()
export class AccountService {
  private readonly logger = new Logger('Account');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AUTH) private readonly auth: Auth,
    @Inject(SecurityEvents) private readonly security: SecurityEvents,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async sessions(auth: AuthContext, now = new Date()): Promise<SessionListResponse> {
    const rows = await this.prisma.base.session.findMany({
      where: { userId: auth.user.id, expiresAt: { gt: now } },
      select: { id: true, userAgent: true, ipAddress: true, createdAt: true, updatedAt: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
    });
    const items = rows.map((r) => {
      const ua = parseUserAgent(r.userAgent);
      return {
        id: r.id,
        isCurrent: r.id === auth.sessionId,
        userAgent: r.userAgent,
        browser: ua.browser,
        os: ua.os,
        deviceKind: ua.deviceKind,
        ipAddress: r.ipAddress,
        createdAt: r.createdAt.toISOString(),
        lastActiveAt: r.updatedAt.toISOString(),
      };
    });
    items.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));
    return { items };
  }

  /**
   * AS2.2 (ask 8): revoking needs a fresh session (signed in within the last hour) or the password:
   * stale without password → 403 SESSION_NOT_FRESH; wrong password → 400 PASSWORD_INCORRECT.
   *
   * Review S7: the re-check is a password oracle for whoever holds the session, so every attempt counts in three
   * Redis buckets first: per user (5 / 15 min), per IP (20 / 15 min) and the SEC-01 per-account sign-in bucket (the
   * same key the sign-in limiter uses, so wrong passwords here and at sign-in share one budget). Any bucket over →
   * 429 RATE_LIMITED with Retry-After and a warn-level `ALERT` line, before the password is looked at. A right
   * password gives the attempt back, as the sign-in limiter does.
   */
  private async assertFresh(auth: AuthContext, password: string | undefined, origin: RequestOrigin, now: Date, res?: ResponseHeaders): Promise<void> {
    const created = auth.sessionCreatedAt?.getTime() ?? 0;
    if (now.getTime() - created < SESSION_FRESH_SECONDS * 1000) return;
    if (!password) throw apiError('SESSION_NOT_FRESH');

    const email = auth.user.email.trim().toLowerCase();
    const buckets: [name: string, subject: string, max: number, windowSeconds: number][] = [
      ['password-recheck-user', auth.user.id, PASSWORD_RECHECK_MAX_FAILURES, PASSWORD_RECHECK_WINDOW_SECONDS],
      ['password-recheck-ip', origin.ip, PASSWORD_RECHECK_IP_MAX_FAILURES, PASSWORD_RECHECK_WINDOW_SECONDS],
      ['express:sign-in-email', `email:${email}`, this.config.signInPerAccount.max, this.config.signInPerAccount.windowSeconds],
    ];
    const hits = await Promise.all(buckets.map(([name, subject, max, win]) => this.limits.hit(name, subject, max, win)));
    const over = hits.filter((h) => !h.allowed);
    if (over.length) {
      this.logger.warn(`ALERT auth-password-recheck-throttled user=${auth.user.id}`);
      const retryAfter = Math.max(1, ...over.map((h) => h.retryAfter));
      res?.setHeader('Retry-After', String(retryAfter));
      throw new ApiException(429, 'RATE_LIMITED', 'Too many wrong passwords. Try again later.');
    }

    const account = await this.prisma.base.account.findFirst({
      where: { userId: auth.user.id, providerId: 'credential' },
      select: { password: true },
    });
    const ctx = await this.auth.$context;
    const ok = !!account?.password && (await ctx.password.verify({ hash: account.password, password }));
    if (!ok) throw apiError('PASSWORD_INCORRECT');
    await Promise.all(buckets.map(([name, subject]) => this.limits.refund(name, subject)));
  }

  /** DELETE /api/me/sessions/:id → 204. Another user's session or the current one → 404 (sign out instead). */
  async revoke(auth: AuthContext, id: string, password: string | undefined, origin: RequestOrigin, res?: ResponseHeaders, now = new Date()): Promise<void> {
    if (id === auth.sessionId) throw notFound();
    const target = await this.prisma.base.session.findFirst({ where: { id, userId: auth.user.id }, select: { id: true } });
    if (!target) throw notFound();
    await this.assertFresh(auth, password, origin, now, res);
    await this.prisma.base.session.deleteMany({ where: { id, userId: auth.user.id } });
    await this.security.record(auth.user.id, 'auth.session_revoked', { userAgent: origin.userAgent, data: { sessionId: id } });
  }

  /** POST /api/me/sessions/revoke-others → 200 `{ revoked }`. */
  async revokeOthers(auth: AuthContext, password: string | undefined, origin: RequestOrigin, res?: ResponseHeaders, now = new Date()): Promise<RevokeOtherSessionsResponse> {
    await this.assertFresh(auth, password, origin, now, res);
    const { count } = await this.prisma.base.session.deleteMany({ where: { userId: auth.user.id, id: { not: auth.sessionId } } });
    await this.security.record(auth.user.id, 'auth.sessions_revoked_all', { userAgent: origin.userAgent, data: { revoked: count } });
    return { revoked: count };
  }

  async dismissTwoFactorPrompt(auth: AuthContext, now = new Date()): Promise<void> {
    await this.prisma.base.user.update({ where: { id: auth.user.id }, data: { twoFactorPromptDismissedAt: now } });
  }

  async changelogSeen(auth: AuthContext, now = new Date()): Promise<void> {
    await this.prisma.base.user.update({ where: { id: auth.user.id }, data: { lastSeenChangelogAt: now } });
  }

  /** Idempotent: a second dismissal keeps the first date. */
  async dismissAnnouncement(auth: AuthContext, announcementId: string): Promise<void> {
    await this.prisma.base.userAnnouncementDismissal.upsert({
      where: { userId_announcementId: { userId: auth.user.id, announcementId } },
      create: { userId: auth.user.id, announcementId },
      update: {},
    });
  }

  async dismissedAnnouncementIds(userId: string, now = new Date()): Promise<string[]> {
    const since = new Date(now.getTime() - ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS * 86_400_000);
    const rows = await this.prisma.base.userAnnouncementDismissal.findMany({
      where: { userId, dismissedAt: { gte: since } },
      select: { announcementId: true },
      orderBy: { dismissedAt: 'asc' },
    });
    return rows.map((r) => r.announcementId);
  }

  /** POST /api/me/welcome-seen → 204: the active shop's membership (first time only). */
  async welcomeSeen(auth: AuthContext, now = new Date()): Promise<void> {
    const shopId = auth.activeShop?.shopId;
    if (!shopId) throw notFound();
    await this.prisma.forShop({ shopId, userId: auth.user.id }).tx((tx) =>
      tx.membership.updateMany({ where: { shopId, userId: auth.user.id, welcomeSeenAt: null }, data: { welcomeSeenAt: now } }),
    );
  }
}
