/**
 * Sprint 6 Part A reports wiring, spread by AppModule. The report functions themselves are plain exports (see
 * `index.ts`) so the dashboard can reuse them inside its own snapshot.
 */
import type { Provider, Type } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import { ReportsService } from './reports.service';

export const REPORTS_CONTROLLERS: Type[] = [ReportsController];
export const REPORTS_PROVIDERS: Provider[] = [ReportsService];
