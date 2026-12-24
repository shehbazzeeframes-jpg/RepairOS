import { Controller, Delete, HttpCode, Inject, Post } from '@nestjs/common';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { DashboardS6Service } from './dashboard-s6.service';

/**
 * Sprint 6 Getting started "Hide this list" and its Undo (F36, screen spec §13.3): `DASHBOARD_GETTING_STARTED_DISMISS_PATH`.
 * The checklist is the Owner's; `billing.manage` is the Owner-only key (its last item is Subscribe). Blocked while the
 * shop is read-only like every other write (the checklist stays visible there: Subscribe is the fix).
 */
@Controller('dashboard/getting-started')
export class DashboardS6Controller {
  constructor(@Inject(DashboardS6Service) private readonly dashboard: DashboardS6Service) {}

  @RequirePermission('billing.manage')
  @Post('dismiss')
  @HttpCode(204)
  async dismiss(@CurrentActor() actor: Actor): Promise<void> {
    await this.dashboard.setDismissed(actor, true);
  }

  @RequirePermission('billing.manage')
  @Delete('dismiss')
  @HttpCode(204)
  async restore(@CurrentActor() actor: Actor): Promise<void> {
    await this.dashboard.setDismissed(actor, false);
  }
}
