import { once } from 'node:events';
import { Body, Controller, Get, HttpCode, Inject, Logger, Param, Patch, Post, Res } from '@nestjs/common';
import {
  AppendConsentsInput,
  type ConsentHistoryResponse,
  type CustomerDetail,
  CustomerListQuery,
  type CustomerListResponse,
  CustomerTagsQuery,
  type CustomerTagsResponse,
  DuplicateCheckQuery,
  type DuplicateCheckResponse,
  EraseCustomerInput,
  type EraseCustomerResponse,
  type ErasePreview,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { CustomersService } from './customers.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

/** Customers (story §1). Bodies of create/update are parsed with the country-aware schemas in the service. */
@Controller('customers')
export class CustomersController {
  private readonly logger = new Logger('CustomersController');

  constructor(@Inject(CustomersService) private readonly customers: CustomersService) {}

  @RequirePermission('customers.view')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(CustomerListQuery) q: CustomerListQuery): Promise<CustomerListResponse> {
    return this.customers.list(actor, q);
  }

  @RequirePermission('customers.view')
  @Get('duplicates')
  duplicates(@CurrentActor() actor: Actor, @ZodQuery(DuplicateCheckQuery) q: DuplicateCheckQuery): Promise<DuplicateCheckResponse> {
    return this.customers.duplicates(actor, q);
  }

  @RequirePermission('customers.view')
  @Get('tags')
  tags(@CurrentActor() actor: Actor, @ZodQuery(CustomerTagsQuery) q: CustomerTagsQuery): Promise<CustomerTagsResponse> {
    return this.customers.tags(actor, q.q);
  }

  @RequirePermission('customers.manage')
  @Post()
  @HttpCode(201)
  create(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<CustomerDetail> {
    return this.customers.create(actor, body);
  }

  @RequirePermission('customers.view')
  @Get(':id')
  detail(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<CustomerDetail> {
    return this.customers.detail(actor, id);
  }

  @RequirePermission('customers.manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @Body() body: unknown): Promise<CustomerDetail> {
    return this.customers.update(actor, id, body);
  }

  @RequirePermission('customers.view')
  @Get(':id/consents')
  consents(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<ConsentHistoryResponse> {
    return this.customers.consentHistory(actor, id);
  }

  @RequirePermission('customers.manage')
  @Post(':id/consents')
  @HttpCode(200)
  appendConsents(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodBody(AppendConsentsInput) input: AppendConsentsInput,
  ): Promise<CustomerDetail> {
    return this.customers.appendConsents(actor, id, input);
  }

  @RequirePermission('customers.manage')
  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<CustomerDetail> {
    return this.customers.archive(actor, id);
  }

  @RequirePermission('customers.manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<CustomerDetail> {
    return this.customers.restore(actor, id);
  }

  /** Sprint 3 (PH6.1): a ZIP (manifest.json, customer.json, files/). */
  @RequirePermission('customers.export_delete')
  @Get(':id/export')
  async export(@CurrentActor() actor: Actor, @Param('id') id: string, @Res() res: Response): Promise<void> {
    // Errors up to here (404, 413 CUSTOMER_EXPORT_TOO_LARGE) are normal JSON errors: nothing has been sent yet.
    const { filename, write } = await this.customers.exportZip(actor, id);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200);
    // Review SEC-09: streamed (chunked), one stored file in memory at a time, honouring backpressure.
    try {
      await write(async (chunk) => {
        if (res.destroyed) throw new Error('client went away');
        if (!res.write(chunk)) await once(res, 'drain');
      });
      res.end();
    } catch (err) {
      // Headers are gone: the only signal left is an aborted (truncated, unreadable) download.
      this.logger.warn(`customer export aborted: ${err instanceof Error ? err.name : 'error'}`);
      res.destroy();
    }
  }

  @RequirePermission('customers.export_delete')
  @Get(':id/erase-preview')
  erasePreview(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<ErasePreview> {
    return this.customers.erasePreview(actor, id);
  }

  @RequirePermission('customers.export_delete')
  @Post(':id/erase')
  @HttpCode(200)
  @AllowedWhenReadOnly('customer_privacy')
  erase(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(EraseCustomerInput) input: EraseCustomerInput): Promise<EraseCustomerResponse> {
    return this.customers.erase(actor, id, input);
  }
}
