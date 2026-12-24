import { Controller, Get, Inject, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ReportsService } from './reports.service';

/**
 * Sprint 6 reports (story §1–§8): `GET /api/reports/:key` (JSON, `reports.view`) and
 * `GET /api/reports/:key/export.csv` (`reports.export`; the service also checks `reports.view`), plus the Sales summary
 * invoice-line detail export. All GETs, so read-only shops (F20) can still read and export.
 * The query is validated per report key by the service (contracts `REPORT_QUERY_SCHEMAS`).
 */
@Controller('reports')
export class ReportsController {
  constructor(@Inject(ReportsService) private readonly reports: ReportsService) {}

  // Before `:key/export.csv` (static segment wins only when declared first).
  @RequirePermission('reports.export')
  @Get('sales/invoice-lines.csv')
  invoiceLines(@CurrentActor() actor: Actor, @Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    return this.reports.invoiceLinesCsv(actor, query, res);
  }

  @RequirePermission('reports.export')
  @Get(':key/export.csv')
  exportCsv(@CurrentActor() actor: Actor, @Param('key') key: string, @Query() query: Record<string, unknown>, @Res() res: Response): Promise<void> {
    return this.reports.exportCsv(actor, key, query, res);
  }

  @RequirePermission('reports.view')
  @Get(':key')
  report(@CurrentActor() actor: Actor, @Param('key') key: string, @Query() query: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.reports.report(actor, key, query);
  }
}
