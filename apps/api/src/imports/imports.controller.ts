import { once } from 'node:events';
import { Body, Controller, Get, Headers, HttpCode, Inject, Logger, Param, Post, Query, Req, Res, UseInterceptors } from '@nestjs/common';
import { IMPORT_MAX_BYTES } from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { requireFile, UploadInterceptor, type UploadRequest } from '../files/upload';
import { ImportsService } from './imports.service';

const csvHeaders = (res: Response, filename: string) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

/** Mapping JSON for up to 200 columns fits well within this (multer's default text field limit is 2,000 bytes). */
const MAPPING_FIELD_BYTES = 32 * 1024;

/**
 * Sprint 7 §3.7: customer + device and open-ticket imports. Every route needs `data.import` (Owner, Manager). Writes
 * are refused in read-only shops by the global ReadOnlyGuard (402 SHOP_READ_ONLY); history stays readable. Ticket
 * routes (template, preview, and the preview and batch routes of a TICKETS import) are a 404 while the
 * `import.openTickets` feature flag is off for the caller's shop; ImportsService.assertKind checks it (env
 * IMPORT_OPEN_TICKETS=1 is a development/test override, FLAGS_FORCE_OFF wins). Not `@RequireFlag`: the preview and
 * batch routes only know their kind after a lookup.
 */
@Controller('imports')
export class ImportsController {
  private readonly logger = new Logger('Imports');

  constructor(@Inject(ImportsService) private readonly imports: ImportsService) {}

  /** Streams CSV text produced chunk by chunk (one 500-row chunk in memory at a time). */
  private async streamCsv(res: Response, filename: string, write: (emit: (s: string) => Promise<void>) => Promise<void>): Promise<void> {
    csvHeaders(res, filename);
    res.status(200);
    try {
      await write(async (s) => {
        if (!res.write(s)) await once(res, 'drain');
      });
      res.end();
    } catch (err) {
      this.logger.warn(`import CSV stream failed: ${err instanceof Error ? err.message : String(err)}`);
      res.destroy();
    }
  }

  @RequirePermission('data.import')
  @Get()
  list(@CurrentActor() actor: Actor, @Query() query: Record<string, unknown>) {
    return this.imports.list(actor, query);
  }

  @RequirePermission('data.import')
  @Get(':kind/template.csv')
  async template(@CurrentActor() actor: Actor, @Param('kind') kind: string, @Res({ passthrough: true }) res: Response): Promise<string> {
    const { filename, body } = await this.imports.templateCsv(actor, kind);
    csvHeaders(res, filename);
    return body;
  }

  @RequirePermission('data.import')
  @Post(':kind/preview')
  @HttpCode(200)
  @UseInterceptors(UploadInterceptor(IMPORT_MAX_BYTES, { limitUser: false, fieldSize: MAPPING_FIELD_BYTES }))
  preview(@CurrentActor() actor: Actor, @Param('kind') kind: string, @Req() req: UploadRequest) {
    // ImportsService.preview checks the kind and the flag first, before reading the file.
    return this.imports.preview(actor, kind, requireFile(req), req.body ?? {});
  }

  @RequirePermission('data.import')
  @Post('previews/:previewId/check')
  @HttpCode(200)
  recheck(@CurrentActor() actor: Actor, @Param('previewId') previewId: string, @Body() body: unknown) {
    return this.imports.recheck(actor, previewId, body);
  }

  @RequirePermission('data.import')
  @Get('previews/:previewId/rows')
  rows(@CurrentActor() actor: Actor, @Param('previewId') previewId: string, @Query() query: Record<string, unknown>) {
    return this.imports.previewRows(actor, previewId, query);
  }

  @RequirePermission('data.import')
  @Get('previews/:previewId/result.csv')
  async resultCsv(@CurrentActor() actor: Actor, @Param('previewId') previewId: string, @Res() res: Response): Promise<void> {
    const { filename, write } = await this.imports.resultCsv(actor, previewId);
    await this.streamCsv(res, filename, write);
  }

  @RequirePermission('data.import')
  @Post('previews/:previewId/commit')
  @HttpCode(202)
  commit(@CurrentActor() actor: Actor, @Param('previewId') previewId: string, @Headers('idempotency-key') key: string | undefined) {
    return this.imports.commit(actor, previewId, key);
  }

  @RequirePermission('data.import')
  @Get(':batchId')
  detail(@CurrentActor() actor: Actor, @Param('batchId') batchId: string) {
    return this.imports.detail(actor, batchId);
  }

  @RequirePermission('data.import')
  @Get(':batchId/errors.csv')
  async errorsCsv(@CurrentActor() actor: Actor, @Param('batchId') batchId: string, @Res() res: Response): Promise<void> {
    const { filename, write } = await this.imports.errorsCsv(actor, batchId);
    await this.streamCsv(res, filename, write);
  }

  @RequirePermission('data.import')
  @Post(':batchId/resume')
  @HttpCode(202)
  resume(@CurrentActor() actor: Actor, @Param('batchId') batchId: string) {
    return this.imports.resume(actor, batchId);
  }

  @RequirePermission('data.import')
  @Post(':batchId/undo')
  @HttpCode(202)
  undo(@CurrentActor() actor: Actor, @Param('batchId') batchId: string, @Body() body: unknown) {
    return this.imports.undo(actor, batchId, body);
  }

  /** Review S5: a stuck batch (detail `canRetry`) gets its job again. */
  @RequirePermission('data.import')
  @Post(':batchId/retry')
  @HttpCode(202)
  retry(@CurrentActor() actor: Actor, @Param('batchId') batchId: string) {
    return this.imports.retry(actor, batchId);
  }

  /** Review S5: a stuck batch (detail `canCancel`) is stopped so the shop can import again. */
  @RequirePermission('data.import')
  @Post(':batchId/cancel')
  @HttpCode(202)
  cancel(@CurrentActor() actor: Actor, @Param('batchId') batchId: string) {
    return this.imports.cancel(actor, batchId);
  }
}
