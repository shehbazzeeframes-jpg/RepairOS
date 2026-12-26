import { Inject, Injectable } from '@nestjs/common';
import {
  ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS,
  parseUserAgent,
  type RevokeOtherSessionsResponse,
  SESSION_FRESH_SECONDS,
  type SessionListResponse,
} from '@repairos/contracts';
import { AUTH, type Auth } from '../auth/auth';
import type { AuthContext } from '../auth/auth-context';
import { SecurityEvents } from '../auth/security-events';
import { apiError, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Sprint 7 account routes under /api/me (AS2 sessions, AS1.5 prompt, PB2 changelog/announcements, OB1.4 welcome).
 * Sessions are the user's own rows in `sessions` (platform table, read through the base client by userId); tokens
 * are never selected (SEC-03).
 */
@Injectable()
export class AccountService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AUTH) private readonly auth: Auth,
    @Inject(SecurityEvents) private readonly security: SecurityEvents,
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
   */
  private async assertFresh(auth: AuthContext, password: string | undefined, now: Date): Promise<void> {
    const created = auth.sessionCreatedAt?.getTime() ?? 0;
    if (now.getTime() - created < SESSION_FRESH_SECONDS * 1000) return;
    if (!password) throw apiError('SESSION_NOT_FRESH');
    const account = await this.prisma.base.account.findFirst({
      where: { userId: auth.user.id, providerId: 'credential' },
      select: { password: true },
    });
    const ctx = await this.auth.$context;
    const ok = !!account?.password && (await ctx.password.verify({ hash: account.password, password }));
    if (!ok) throw apiError('PASSWORD_INCORRECT');
  }

  /** DELETE /api/me/sessions/:id → 204. Another user's session or the current one → 404 (sign out instead). */
  async revoke(auth: AuthContext, id: string, password: string | undefined, userAgent: string | null, now = new Date()): Promise<void> {
    if (id === auth.sessionId) throw notFound();
    const target = await this.prisma.base.session.findFirst({ where: { id, userId: auth.user.id }, select: { id: true } });
    if (!target) throw notFound();
    await this.assertFresh(auth, password, now);
    await this.prisma.base.session.deleteMany({ where: { id, userId: auth.user.id } });
    await this.security.record(auth.user.id, 'auth.session_revoked', { userAgent, data: { sessionId: id } });
  }

  /** POST /api/me/sessions/revoke-others → 200 `{ revoked }`. */
  async revokeOthers(auth: AuthContext, password: string | undefined, userAgent: string | null, now = new Date()): Promise<RevokeOtherSessionsResponse> {
    await this.assertFresh(auth, password, now);
    const { count } = await this.prisma.base.session.deleteMany({ where: { userId: auth.user.id, id: { not: auth.sessionId } } });
    await this.security.record(auth.user.id, 'auth.sessions_revoked_all', { userAgent, data: { revoked: count } });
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
