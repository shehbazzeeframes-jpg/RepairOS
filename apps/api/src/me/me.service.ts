import { Inject, Injectable } from '@nestjs/common';
import { AccountService } from '../account/account.service';
import { backupCodesLeft } from '../auth/auth-front';
import { FeatureFlagsService } from '../beta/feature-flags.service';
import { ACTIVE_IMPORT_STATUSES, bannerFor, hasPermission, type ImportBatchStatus, importKindParamOf, type MeResponse, permissionsFor, shouldPromptTwoFactor } from '@repairos/contracts';
import type { AuthContext } from '../auth/auth-context';
import { forbidden } from '../common/errors';
import { BillingAccessService } from '../billing/billing-access.service';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { ShopsService, toShopDto } from '../shops/shops.service';

@Injectable()
export class MeService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
    @Inject(ShopsService) private readonly shops: ShopsService,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
    @Inject(AccountService) private readonly account: AccountService,
  ) {}

  async getMe(auth: AuthContext): Promise<MeResponse> {
    const userId = auth.user.id;
    // ACTIVE memberships only (Risk #1); the RLS shop read policy also requires ACTIVE.
    const memberships = await this.prisma.forUser(userId, (tx) =>
      tx.membership.findMany({
        where: { userId, status: 'ACTIVE' },
        include: { shop: { select: { name: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    );

    let activeShop: MeResponse['activeShop'] = null;
    if (auth.activeShop) {
      const row = await this.prisma.forShop({ shopId: auth.activeShop.shopId, userId }).client.shop.findFirst();
      activeShop = row ? toShopDto(row) : null;
    }
    const role = activeShop ? (auth.activeShop?.role ?? null) : null;
    let billing: MeResponse['billing'];
    if (activeShop && role) {
      // Sprint 6 (B6.4): the access state for `useCanWrite()` and the frame banner, for this viewer.
      const access = await this.billing.forShop(activeShop.id, userId);
      const isOwnerBilling = hasPermission(role, 'billing.manage');
      billing = {
        mode: access.mode,
        reason: access.reason,
        banner: bannerFor(access, isOwnerBilling),
        status: access.effectiveStatus,
        trialEndsAt: access.trialEndsAt?.toISOString() ?? null,
        trialDaysLeft: access.trialDaysLeft,
        isOwnerBilling,
        allowedWhenReadOnly: [...access.allowedWhenReadOnly],
      };
    }

    // Sprint 7 (screen spec §17 ask 1): security fields, flags, announcement dismissals.
    const now = new Date();
    const flags = activeShop ? await this.flags.forShop(activeShop.id, userId) : this.flags.global();
    const userRow = await this.prisma.base.user.findUnique({
      where: { id: userId },
      select: { emailVerified: true, twoFactorEnabled: true, twoFactorPromptDismissedAt: true, lastSeenChangelogAt: true },
    });
    const twoFactorEnabled = userRow?.twoFactorEnabled === true;
    const isOwner = role === 'OWNER';
    const user: MeResponse['user'] = {
      ...auth.user,
      emailVerified: userRow?.emailVerified === true,
      twoFactorEnabled,
      backupCodesLeft: twoFactorEnabled ? await backupCodesLeft(this.prisma, this.config.authSecret, userId) : 0,
      twoFactorPromptDismissedAt: userRow?.twoFactorPromptDismissedAt?.toISOString() ?? null,
      showTwoFactorPrompt: shouldPromptTwoFactor({
        isOwner,
        twoFactorEnabled,
        flagOn: flags['security.2faPrompt'],
        dismissedAt: userRow?.twoFactorPromptDismissedAt ?? null,
        now,
      }),
      lastSeenChangelogAt: userRow?.lastSeenChangelogAt?.toISOString() ?? null,
    };
    // Sprint 7 (contract ask 17): the shop's running import, for users who can import.
    let runningImport: MeResponse['runningImport'];
    if (activeShop && role && hasPermission(role, 'data.import')) {
      const b = await this.prisma.forShop({ shopId: activeShop.id, userId }).client.importBatch.findFirst({
        where: { status: { in: [...ACTIVE_IMPORT_STATUSES] } },
        select: { id: true, kind: true, status: true, createdByUserId: true },
      });
      if (b) {
        runningImport = { batchId: b.id, kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), status: b.status as ImportBatchStatus, startedByMe: b.createdByUserId === userId };
      }
    }

    return {
      user,
      memberships: memberships.map((m) => ({
        shopId: m.shopId,
        shopName: m.shop.name,
        role: m.role,
        status: m.status,
        membershipId: m.id,
        lowStockDigest: m.lowStockDigest,
        isOwner: m.role === 'OWNER',
        welcomeSeenAt: m.welcomeSeenAt?.toISOString() ?? null,
      })),
      activeShop,
      role,
      permissions: permissionsFor(role),
      accessRemoved: await this.accessRemoved(auth, activeShop !== null),
      deployment: { staging: this.config.staging, billingProvider: this.config.billing.provider, signupMode: this.config.signupMode },
      ...(billing ? { billing } : {}),
      // Sprint 6 (B8, F28): whether "Create a new shop" will succeed, and why not.
      shopCreation: await this.shops.creationState(userId).then(({ owned: _owned, ...c }) => c),
      flags,
      dismissedAnnouncementIds: await this.account.dismissedAnnouncementIds(userId, now),
      ...(runningImport ? { runningImport } : {}),
    };
  }

  /**
   * Non-null when the session's shop was one where the user is now DEACTIVATED, or when the user has no ACTIVE
   * membership but at least one DEACTIVATED one (the most recently deactivated shop).
   */
  private async accessRemoved(auth: AuthContext, hasActiveShop: boolean): Promise<MeResponse['accessRemoved']> {
    let shopId = auth.accessRemovedShopId;
    if (!shopId && !hasActiveShop) {
      const all = await this.prisma.membershipsOf(auth.user.id);
      const deactivated = all
        .filter((m) => m.status === 'DEACTIVATED')
        .sort((a, b) => (b.deactivatedAt?.getTime() ?? 0) - (a.deactivatedAt?.getTime() ?? 0));
      if (all.every((m) => m.status !== 'ACTIVE')) shopId = deactivated[0]?.shopId ?? null;
    }
    if (!shopId) return null;
    // The user may no longer read that shop through RLS (membership not ACTIVE): read only its name, scoped to it.
    const shop = await this.prisma.forShop({ shopId }).client.shop.findFirst({ select: { name: true } });
    return shop ? { shopId, shopName: shop.name } : null;
  }

  /** Switches the session's active shop. 403 unless the user is an ACTIVE member there (deactivated → 403). */
  async setActiveShop(auth: AuthContext, shopId: string): Promise<MeResponse> {
    const membership = await this.prisma.findActiveMembership(auth.user.id, shopId);
    if (!membership) throw forbidden('You are not a member of this shop');
    await this.prisma.base.session.update({ where: { id: auth.sessionId }, data: { activeShopId: shopId } });
    return this.getMe({ ...auth, activeShop: { shopId, role: membership.role }, accessRemovedShopId: null });
  }
}
