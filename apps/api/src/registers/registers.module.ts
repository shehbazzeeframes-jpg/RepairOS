/**
 * Sprint 5 registers wiring (story §1 Settings → Sales & registers, §2 register sessions), listed here so AppModule only
 * spreads two arrays. The dashboard `sales` block (`dashboard-sales.ts`) is called by the tickets dashboard.
 */
import type { Provider, Type } from '@nestjs/common';
import {
  RegisterSessionsController,
  RegistersController,
  SalesSettingsController,
} from './registers.controller';
import { RegistersService } from './registers.service';
import { SalesSettingsService } from './sales-settings.service';
import { RegisterSessionsService } from './sessions.service';

export const REGISTERS_CONTROLLERS: Type[] = [
  SalesSettingsController,
  RegistersController,
  RegisterSessionsController,
];

export const REGISTERS_PROVIDERS: Provider[] = [
  SalesSettingsService,
  RegistersService,
  RegisterSessionsService,
];
