import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS,
  parseUserAgent,
  type RevokeOtherSessionsResponse,
  SESSION_FRESH_SECONDS,
  type SessionListResponse,
} from '@repairos/contracts';
import { AUTH, type Auth } from '../auth/auth';
import { recheckPassword } from '../auth/password-recheck';
import type { AuthContext } from '../auth/auth-context';
import { SecurityEvents } from '../auth/security-events';
import { apiError, notFound } from '../common/errors';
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
   * Review S7: the re-check is rate limited per user, per IP and in the SEC-01 per-account bucket
   * (auth/password-recheck.ts).
   */
  private async assertFresh(auth: AuthContext, password: string | undefined, origin: RequestOrigin, now: Date, res?: ResponseHeaders): Promise<void> {
    const created = auth.sessionCreatedAt?.getTime() ?? 0;
    if (now.getTime() - created < SESSION_FRESH_SECONDS * 1000) return;
    if (!password) throw apiError('SESSION_NOT_FRESH');

    await recheckPassword(
      { prisma: this.prisma, auth: this.auth, limits: this.limits, config: this.config, warn: (line) => this.logger.warn(line) },
      auth.user,
      origin.ip,
      password,
      res,
    );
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
