/**
 * Sprint 6 dashboard additions (story §P1, F36), listed here so AppModule only spreads two arrays. The blocks are added
 * to `GET /api/dashboard` by `TicketQueryService.dashboard`.
 */
import type { Provider, Type } from '@nestjs/common';
import { DashboardS6Controller } from './dashboard-s6.controller';
import { DashboardS6Service } from './dashboard-s6.service';

export const DASHBOARD_S6_CONTROLLERS: Type[] = [DashboardS6Controller];
export const DASHBOARD_S6_PROVIDERS: Provider[] = [DashboardS6Service];
