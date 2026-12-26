import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type EarlyAccessRequestInput,
  type OnboardingDefaultsResponse,
  type PilotCodeCheckResponse,
  SKIPPABLE_ITEMS,
  type GettingStartedItemKey,
  type SignupConfigResponse,
  SUPPORT_TOPIC_LABELS,
  supportSafePath,
  type SupportRequestStoredContext,
  type SupportRequestCreated,
  type SupportRequestInput,
} from '@repairos/contracts';
import { supportRequestCopyEmail } from '@repairos/email';
import type { Actor } from '../auth/auth-context';
import { BillingAccessService } from '../billing/billing-access.service';
import { apiError, notFound } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { ShopsService } from '../shops/shops.service';
import { FeatureFlagsService } from './feature-flags.service';
import { findUsablePilotCode } from './pilot-codes';
import { earlyAccessInboxMessage, supportInboxMessage } from './support-email';

/** Sprint 7 beta operations (PB1 sign-up config and pilot codes, PB1.6 early access, CS1 support, OB1 onboarding). */
@Injectable()
export class BetaService {
  private readonly logger = new Logger('BetaService');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(EmailService) private readonly email: EmailService,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
    @Inject(ShopsService) private readonly shops: ShopsService,
  ) {}

  signupConfig(): SignupConfigResponse {
    return {
      mode: this.config.signupMode,
      earlyAccess: this.flags.global()['site.earlyAccess'],
      ...(this.config.supportEmail ? { supportEmail: this.config.supportEmail } : {}),
    };
  }

  /** PB1.2: every unusable code gets the same 400 PILOT_CODE_INVALID. */
  async checkPilotCode(code: string): Promise<PilotCodeCheckResponse> {
    const terms = await findUsablePilotCode(this.prisma.base, code);
    if (!terms) throw apiError('PILOT_CODE_INVALID');
    return {
      ...(terms.market ? { market: terms.market } : {}),
      ...(terms.complimentaryDays ? { complimentaryDays: terms.complimentaryDays } : {}),
    };
  }

  async onboardingDefaults(userId: string): Promise<OnboardingDefaultsResponse> {
    const pilot = await this.shops.pendingPilot(userId);
    if (!pilot) return {};
    return pilot.market ? { lockedCountry: pilot.market } : {};
  }

  /** PB1.6: stored, then emailed to the support inbox (when SUPPORT_EMAIL is set). The honeypot is handled by the caller. */
  async earlyAccess(input: EarlyAccessRequestInput): Promise<void> {
    const row = await this.prisma.base.earlyAccessRequest.create({
      data: {
        name: input.name,
        shopName: input.shopName,
        email: input.email,
        country: input.country,
        currentTool: input.currentTool ?? null,
        staffCount: input.staffCount,
      },
    });
    if (!this.config.supportEmail) {
      this.logger.warn(`early-access request ${row.id} stored; SUPPORT_EMAIL is not set, so it was not emailed`);
      return;
    }
    // Sent in-process (not queued) so `emailedAt` means sent (review fix; `dispatch` never reports a failure). A failure
    // only counts the attempt: the daily early-access email retry sends it later (EARLY_ACCESS_EMAIL_MAX_ATTEMPTS).
    const sent = await this.email.sendNow(earlyAccessInboxMessage(this.config.supportEmail, row));
    await this.prisma.base.earlyAccessRequest.updateMany({
      where: { id: row.id },
      data: { ...(sent ? { emailedAt: new Date() } : {}), emailAttempts: { increment: 1 } },
    });
    if (!sent) this.logger.warn(`ALERT early-access-email-failed request=${row.id} attempt=1 (stored; the daily job retries it)`);
  }

  /**
   * CS1: stored in the shop's `support_requests` (RLS), emailed after commit to the support inbox (reply-to = the
   * user; `emailedAt` + `emailAttempts` record it, unsent ones are retried daily) with a copy to the user. Context
   * added server-side: shop, role, market, billing state, API version.
   */
  async supportRequest(actor: Actor, input: SupportRequestInput): Promise<SupportRequestCreated> {
    const access = await this.billing.forShop(actor.shopId, actor.userId);
    const db = this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
    const row = await db.tx(async (tx) => {
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true, country: true } });
      const context: SupportRequestStoredContext = {
        shopId: actor.shopId,
        shopName: shop.name,
        role: actor.role,
        market: shop.country,
        billingState: access.mode === 'READ_ONLY' ? `READ_ONLY (${access.reason ?? 'unknown'})` : access.effectiveStatus,
        path: supportSafePath(input.context.path),
        appVersion: input.context.appVersion ?? null,
        apiVersion: this.config.gitSha ?? this.config.version,
        browser: input.context.browser ?? null,
        lastErrorRequestId: input.context.lastErrorRequestId ?? null,
      };
      const row = await tx.supportRequest.create({
        data: { shopId: actor.shopId, userId: actor.userId, topic: input.topic, message: input.message, context },
      });
      return row;
    });
    const topicLabel = SUPPORT_TOPIC_LABELS[input.topic];
    if (this.config.supportEmail) {
      // Sent in-process (not queued) so `emailedAt` means sent. A failure only counts the attempt: the request is
      // stored and the daily support-email retry sends it later (contracts SUPPORT_EMAIL_MAX_ATTEMPTS).
      const sent = await this.email.sendNow(supportInboxMessage(this.config.supportEmail, row, { name: actor.name, email: actor.email }), { shopId: actor.shopId });
      await db.tx((tx) =>
        tx.supportRequest.updateMany({ where: { id: row.id }, data: { ...(sent ? { emailedAt: new Date() } : {}), emailAttempts: { increment: 1 } } }),
      );
      if (!sent) this.logger.warn(`ALERT support-email-failed request=${row.id} attempt=1 (stored; the daily job retries it)`);
    } else {
      this.logger.warn(`support request ${row.id} stored; SUPPORT_EMAIL is not set, so it was not emailed`);
    }
    await this.email.dispatch({
      to: actor.email,
      ...(this.config.supportEmail ? { replyTo: this.config.supportEmail } : {}),
      ...supportRequestCopyEmail({ userName: actor.name, topicLabel, message: input.message }),
    });
    return { id: row.id, createdAt: row.createdAt.toISOString() };
  }

  // ---------- Onboarding (OB1) ----------

  async skip(actor: Actor, itemKey: GettingStartedItemKey): Promise<void> {
    if (!SKIPPABLE_ITEMS.includes(itemKey)) throw apiError('ITEM_NOT_SKIPPABLE');
    await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx(async (tx) => {
      const existing = await tx.shopOnboardingSkip.findFirst({ where: { itemKey }, select: { id: true } });
      if (existing) return;
      await tx.shopOnboardingSkip.create({ data: { shopId: actor.shopId, itemKey, skippedByUserId: actor.userId } });
    });
  }

  async unskip(actor: Actor, itemKey: string): Promise<void> {
    if (!(SKIPPABLE_ITEMS as readonly string[]).includes(itemKey)) throw notFound();
    await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx((tx) => tx.shopOnboardingSkip.deleteMany({ where: { itemKey } }));
  }

  async tourOpened(actor: Actor, now = new Date()): Promise<void> {
    await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx((tx) =>
      tx.shop.updateMany({ where: { id: actor.shopId, tourOpenedAt: null }, data: { tourOpenedAt: now } }),
    );
  }
}
