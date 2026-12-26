import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  type EarlyAccessRequestInput,
  type OnboardingDefaultsResponse,
  type PilotCodeCheckResponse,
  ROLE_LABELS,
  SKIPPABLE_ITEMS,
  type GettingStartedItemKey,
  type SignupConfigResponse,
  SUPPORT_TOPIC_LABELS,
  supportSafePath,
  type SupportRequestContext,
  type SupportRequestCreated,
  type SupportRequestInput,
} from '@repairos/contracts';
import { earlyAccessEmail, supportRequestCopyEmail, supportRequestEmail } from '@repairos/email';
import type { Actor } from '../auth/auth-context';
import { BillingAccessService } from '../billing/billing-access.service';
import { apiError, notFound } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { EmailService } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';
import { ShopsService } from '../shops/shops.service';
import { FeatureFlagsService } from './feature-flags.service';
import { findUsablePilotCode } from './pilot-codes';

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
      valid: true,
      ...(terms.market ? { market: terms.market } : {}),
      ...(terms.complimentaryDays ? { complimentaryDays: terms.complimentaryDays } : {}),
    };
  }

  async onboardingDefaults(userId: string): Promise<OnboardingDefaultsResponse> {
    const pilot = await this.shops.pendingPilot(userId);
    if (!pilot) return {};
    return { ...(pilot.market ? { lockedCountry: pilot.market } : {}), pilot: { complimentaryDays: pilot.complimentaryDays } };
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
    if (!this.config.supportEmail) return;
    const mail = earlyAccessEmail({ ...input, currentTool: input.currentTool ?? null });
    await this.email.dispatch({ to: this.config.supportEmail, replyTo: input.email, ...mail });
    await this.prisma.base.earlyAccessRequest.update({ where: { id: row.id }, data: { emailedAt: new Date() } });
  }

  /**
   * CS1: stored in the shop's `support_requests` (RLS), emailed after commit to the support inbox (reply-to = the
   * user) with a copy to the user. Context added server-side: shop, role, market, billing state, API version.
   */
  async supportRequest(actor: Actor, input: SupportRequestInput): Promise<SupportRequestCreated> {
    const access = await this.billing.forShop(actor.shopId, actor.userId);
    const db = this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
    const { row, context } = await db.tx(async (tx) => {
      const shop = await tx.shop.findFirstOrThrow({ select: { name: true, country: true } });
      const context: SupportRequestContext = {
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
      return { row, context };
    });
    const topicLabel = SUPPORT_TOPIC_LABELS[input.topic];
    if (this.config.supportEmail) {
      const lines: [string, string][] = [
        ['Shop', `${context.shopName} (${context.shopId})`],
        ['Role', ROLE_LABELS[context.role]],
        ['Market', context.market],
        ['Billing', context.billingState],
        ['Page', context.path],
        ['App version', context.appVersion ?? '—'],
        ['API version', context.apiVersion],
        ['Browser', context.browser ?? '—'],
        ['Last error request', context.lastErrorRequestId ?? '—'],
      ];
      await this.email.dispatch({
        to: this.config.supportEmail,
        replyTo: actor.email,
        ...supportRequestEmail({ requestId: row.id, topicLabel, message: input.message, userName: actor.name, userEmail: actor.email, context: lines }),
      });
      await db.tx((tx) => tx.supportRequest.updateMany({ where: { id: row.id }, data: { emailedAt: new Date(), emailAttempts: { increment: 1 } } }));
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
