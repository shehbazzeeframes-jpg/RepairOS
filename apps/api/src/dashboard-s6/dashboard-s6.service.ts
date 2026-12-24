import { Inject, Injectable } from '@nestjs/common';
import { type DashboardSummary, hasPermission } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { BillingAccessService } from '../billing/billing-access.service';
import { writeAudit } from '../common/audit';
import { PrismaService } from '../prisma/prisma.service';
import type { ShopInfo } from '../repair/read';
import { dashboardBusiness } from './business';
import { gettingStartedState } from './getting-started';
import { waitingForPickup } from './waiting-for-pickup';

export type DashboardS6Blocks = Pick<DashboardSummary, 'business' | 'waitingForPickup' | 'gettingStarted'>;

/**
 * Sprint 6 dashboard blocks (story §P1, F36), added to `GET /api/dashboard` by `TicketQueryService.dashboard` inside
 * its transaction. Each block is one SQL statement and is only computed for users who get it:
 * `business` with `reports.view`, `waitingForPickup` with `tickets.view`, `gettingStarted` for Owners (plus one
 * billing snapshot read), absent when dismissed or all done.
 */
@Injectable()
export class DashboardS6Service {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
  ) {}

  async blocks(tx: ScopedTx, actor: Actor, shop: ShopInfo, now: Date): Promise<DashboardS6Blocks> {
    const out: DashboardS6Blocks = {};
    if (hasPermission(actor.role, 'reports.view')) out.business = await dashboardBusiness(tx, shop, now);
    if (hasPermission(actor.role, 'tickets.view')) out.waitingForPickup = await waitingForPickup(tx, shop, now);
    if (actor.role === 'OWNER') {
      const { access } = await this.billing.inTx(tx, actor.shopId, { now });
      const gs = await gettingStartedState(tx, actor.shopId, actor.userId, now, access);
      if (!gs.dismissed && !gs.allDone) out.gettingStarted = { dismissed: false, items: gs.items };
    }
    return out;
  }

  /** POST (hide) / DELETE (undo) `DASHBOARD_GETTING_STARTED_DISMISS_PATH`. Audited only when the state changes. */
  async setDismissed(actor: Actor, dismissed: boolean, now = new Date()): Promise<void> {
    await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx(async (tx) => {
      const [row] = await tx.$queryRaw<{ at: Date | null }[]>`
        SELECT "gettingStartedDismissedAt" AS "at" FROM "shops" WHERE "id" = ${actor.shopId} FOR UPDATE`;
      if (!row || (row.at !== null) === dismissed) return;
      await tx.shop.update({ where: { id: actor.shopId }, data: { gettingStartedDismissedAt: dismissed ? now : null } });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: dismissed ? 'shop.getting_started_dismissed' : 'shop.getting_started_restored',
        entityId: actor.shopId,
        after: {},
      });
    });
  }
}
