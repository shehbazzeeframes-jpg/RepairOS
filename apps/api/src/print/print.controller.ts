import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import {
  LOGO_MAX_INPUT_BYTES,
  type PrintData,
  PrintDataQuery,
  PrintLogInput,
  type PrintLogResponse,
  type PrintSettings,
  PublishTermsInput,
  type TermsVersion,
  type TermsVersionListResponse,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { requireFile, UploadInterceptor, type UploadRequest } from '../files/upload';
import { PrintService } from './print.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

/** Print data and the print log (story §4, PR1–PR3). */
@Controller('tickets/:id')
export class TicketPrintController {
  constructor(@Inject(PrintService) private readonly print: PrintService) {}

  @RequirePermission('tickets.view')
  @Get('print-data')
  async printData(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodQuery(PrintDataQuery) q: PrintDataQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PrintData> {
    res.setHeader('Cache-Control', 'no-store');
    return this.print.printData(actor, id, q.document);
  }

  @RequirePermission('tickets.view')
  @Post('print-log')
  @HttpCode(201)
  @AllowedWhenReadOnly('print_log')
  log(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(PrintLogInput) input: ReturnType<typeof PrintLogInput.parse>): Promise<PrintLogResponse> {
    return this.print.log(actor, id, input);
  }
}

/** Settings → Receipts & printing, logo, terms (PR4). */
@Controller('shop')
export class PrintSettingsController {
  constructor(@Inject(PrintService) private readonly print: PrintService) {}

  @RequirePermission('settings.view')
  @Get('print-settings')
  get(@CurrentActor() actor: Actor): Promise<PrintSettings> {
    return this.print.getSettings(actor);
  }

  /** Body parsed with `printSettingsSchema(shop.country)` in the service. */
  @RequirePermission('settings.manage')
  @Patch('print-settings')
  update(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<PrintSettings> {
    return this.print.updateSettings(actor, body);
  }

  @RequirePermission('settings.manage')
  @Get('print-preview')
  async preview(@CurrentActor() actor: Actor, @ZodQuery(PrintDataQuery) q: PrintDataQuery, @Res({ passthrough: true }) res: Response): Promise<PrintData> {
    res.setHeader('Cache-Control', 'no-store');
    return this.print.preview(actor, q.document);
  }

  @RequirePermission('settings.manage')
  @Post('logo')
  @HttpCode(200)
  @UseInterceptors(UploadInterceptor(LOGO_MAX_INPUT_BYTES))
  uploadLogo(@CurrentActor() actor: Actor, @Req() req: UploadRequest): Promise<PrintSettings> {
    return this.print.uploadLogo(actor, requireFile(req).buffer);
  }

  @RequirePermission('settings.manage')
  @Delete('logo')
  @HttpCode(200)
  removeLogo(@CurrentActor() actor: Actor): Promise<PrintSettings> {
    return this.print.removeLogo(actor);
  }

  @RequirePermission('tickets.view')
  @Get('terms')
  terms(@CurrentActor() actor: Actor): Promise<TermsVersion> {
    return this.print.terms(actor);
  }

  @RequirePermission('settings.manage')
  @Get('terms/versions')
  versions(@CurrentActor() actor: Actor): Promise<TermsVersionListResponse> {
    return this.print.termsVersions(actor);
  }

  /** 201 with a new version; 200 with the current one when the text is unchanged. */
  @RequirePermission('settings.manage')
  @Post('terms')
  async publish(@CurrentActor() actor: Actor, @ZodBody(PublishTermsInput) input: PublishTermsInput, @Res({ passthrough: true }) res: Response): Promise<TermsVersion> {
    const { terms, created } = await this.print.publishTerms(actor, input);
    res.status(created ? 201 : 200);
    return terms;
  }
}
