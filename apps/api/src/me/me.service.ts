import { Inject, Injectable } from '@nestjs/common';
import { backupCodesLeftOf } from '../auth/auth-front';
import { FeatureFlagsService } from '../beta/feature-flags.service';
import { ACTIVE_IMPORT_STATUSES, bannerFor, hasPermission, type ImportBatchStatus, importKindParamOf, type MeResponse, permissionsFor, shouldPromptTwoFactor } from '@repairos/contracts';
import type { AuthContext } from '../auth/auth-context';
import { forbidden } from '../common/errors';
import { BillingAccessService } from '../billing/billing-access.service';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { ShopsService, toShopDto } from '../shops/shops.service';
import { meUserData } from './me-read';

@Injectable()
export class MeService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
    @Inject(ShopsService) private readonly shops: ShopsService,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
  ) {}

  /**
   * PERF-01: one transaction for the whole response. With an active shop it is that shop's scoped transaction (app.shop_id
   * and app.user_id set), otherwise `userTx`. The user-level reads are raw SQL under the same RLS policies `userTx` relies
   * on (`memberships_self_read`, `shops_member_read`, `app_owned_shops_billing()` by app.user_id), so they return the
   * same rows in either transaction; the shop-level reads go through the scoped client. Was 7 transactions and 3
   * statements outside any transaction.
   */
  async getMe(auth: AuthContext): Promise<MeResponse> {
    const userId = auth.user.id;
    const now = new Date();
    const shopId = auth.activeShop?.shopId ?? null;
    const canImport = !!auth.activeShop && hasPermission(auth.activeShop.role, 'data.import');

    const data = shopId
      ? await this.prisma.forShop({ shopId, userId }).tx(async (tx) => {
          const [user, shopRow, billing, flags, batch] = await Promise.all([
            meUserData(tx, userId, now),
            tx.shop.findFirst(),
            this.billing.inTx(tx, shopId, { now }),
            this.flags.inTx(tx),
            canImport
              ? tx.importBatch.findFirst({
                  where: { status: { in: [...ACTIVE_IMPORT_STATUSES] } },
                  select: { id: true, kind: true, status: true, createdByUserId: true },
                })
              : null,
          ]);
          return { user, shopRow, access: billing.access, flags, batch };
        })
      : { user: await this.prisma.forUser(userId, (tx) => meUserData(tx, userId, now)), shopRow: null, access: null, flags: this.flags.global(), batch: null };
    const { memberships, owned, userRow, twoFactor, dismissedAnnouncementIds } = data.user;

    const activeShop: MeResponse['activeShop'] = data.shopRow ? toShopDto(data.shopRow) : null;
    const role = activeShop ? (auth.activeShop?.role ?? null) : null;
    let billing: MeResponse['billing'];
    if (activeShop && role && data.access) {
      // Sprint 6 (B6.4): the access state for `useCanWrite()` and the frame banner, for this viewer.
      const access = data.access;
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
    const flags = data.flags;
    const twoFactorEnabled = userRow?.twoFactorEnabled === true;
    const isOwner = role === 'OWNER';
    const user: MeResponse['user'] = {
      ...auth.user,
      emailVerified: userRow?.emailVerified === true,
      twoFactorEnabled,
      backupCodesLeft: twoFactorEnabled ? await backupCodesLeftOf(twoFactor, this.config.authSecret) : 0,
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
    const b = activeShop && role && hasPermission(role, 'data.import') ? data.batch : null;
    if (b) {
      runningImport = { batchId: b.id, kind: importKindParamOf(b.kind as 'CUSTOMERS' | 'TICKETS'), status: b.status as ImportBatchStatus, startedByMe: b.createdByUserId === userId };
    }

    return {
      user,
      memberships: memberships.map((m) => ({
        shopId: m.shopId,
        shopName: m.shopName,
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
      shopCreation: await this.shops.creationStateFrom(owned, userId, now).then(({ owned: _owned, ...c }) => c),
      flags,
      dismissedAnnouncementIds,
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
