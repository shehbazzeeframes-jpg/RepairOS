import { Inject, Injectable, Logger } from '@nestjs/common';
import { parseUserAgent, type PlatformAuditAction } from '@repairos/contracts';
import { securityNoticeEmail, type SecurityNoticeKind } from '@repairos/email';
import { writePlatformAudit } from '../common/platform-audit';
import { CONFIG, type AppConfig } from '../config';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

/** "26 Dec 2026, 10:42 UTC" (security emails are shop-less: UTC, screen spec §9.12). */
export function formatUtc(d: Date): string {
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(d);
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' }).format(d);
  return `${date}, ${time} UTC`;
}

export function browserLabel(userAgent: string | null | undefined): string | null {
  const ua = parseUserAgent(userAgent);
  if (ua.browser && ua.os) return `${ua.browser} on ${ua.os}`;
  return ua.browser ?? ua.os ?? null;
}

/**
 * AS3 security notices + platform audit for account changes (2FA on/off, backup codes, password changed, support
 * reset). Never throws: the change already happened; a failed email or audit is logged.
 */
@Injectable()
export class SecurityEvents {
  private readonly logger = new Logger('SecurityEvents');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(EmailService) private readonly email: EmailService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  async record(
    userId: string,
    action: PlatformAuditAction,
    opts: { notice?: SecurityNoticeKind; userAgent?: string | null; data?: Record<string, unknown>; now?: Date } = {},
  ): Promise<void> {
    try {
      await writePlatformAudit(this.prisma.base, { action, userId, ...(opts.data ? { data: opts.data } : {}) });
    } catch (err) {
      this.logger.error(`platform audit ${action} failed (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!opts.notice) return;
    try {
      const user = await this.prisma.base.user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
      if (!user) return;
      const mail = securityNoticeEmail({
        kind: opts.notice,
        name: user.name,
        when: formatUtc(opts.now ?? new Date()),
        browser: browserLabel(opts.userAgent),
        resetUrl: `${this.config.appUrl}/forgot-password`,
        supportUrl: this.config.supportEmail ? `mailto:${this.config.supportEmail}` : `${this.config.appUrl}/help`,
      });
      await this.email.dispatch({ to: user.email, ...mail });
    } catch (err) {
      this.logger.error(`security email ${opts.notice} failed (${err instanceof Error ? err.message : String(err)})`);
    }
  }
}
