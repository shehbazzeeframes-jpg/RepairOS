import { Controller, Get, HttpCode, Inject, Param, Post, Res } from '@nestjs/common';
import {
  type SalesPrintData,
  SalesPrintLogInput,
  type SalesPrintLogResponse,
  SalesPrintQuery,
  SendDocumentEmailInput,
  type SendDocumentEmailResponse,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { ReceiptEmailService } from './receipt-email.service';
import { type SalesPrintLogParsed, SalesPrintService, type SalesPrintTarget } from './sales-print.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

/**
 * Sprint 5 print data, print log and receipt emails (story §8, contract ask 13, `SALES_PRINT_PATHS`). Invoices, credit
 * notes and payments: `pos.sell`. Register sessions: `register.operate` here, then `reports.view` or "you closed it"
 * in the service.
 */
abstract class DocumentPrintController {
  constructor(
    protected readonly print: SalesPrintService,
    protected readonly receipts: ReceiptEmailService,
  ) {}
  protected abstract readonly target: Exclude<SalesPrintTarget, 'register_session'>;

  protected data(actor: Actor, id: string, q: SalesPrintQuery, res: Response): Promise<SalesPrintData> {
    res.setHeader('Cache-Control', 'no-store');
    return this.print.printData(actor, this.target, id, q.paper);
  }

  protected email(actor: Actor, id: string, input: SendDocumentEmailInput): Promise<SendDocumentEmailResponse> {
    const t = this.target === 'invoice' ? { invoiceId: id } : this.target === 'credit_note' ? { refundId: id } : { paymentId: id };
    return this.receipts.enqueueReceiptEmail({ shopId: actor.shopId, userId: actor.userId }, t, { to: input.to ?? null });
  }
}

@Controller('invoices/:id')
export class InvoicePrintController extends DocumentPrintController {
  protected readonly target = 'invoice' as const;
  constructor(@Inject(SalesPrintService) print: SalesPrintService, @Inject(ReceiptEmailService) receipts: ReceiptEmailService) {
    super(print, receipts);
  }

  @RequirePermission('pos.sell')
  @Get('print-data')
  printData(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(SalesPrintQuery) q: SalesPrintQuery, @Res({ passthrough: true }) res: Response) {
    return this.data(actor, id, q, res);
  }

  @RequirePermission('pos.sell')
  @Post('print-log')
  @HttpCode(201)
  @AllowedWhenReadOnly('print_log')
  log(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SalesPrintLogInput) input: SalesPrintLogParsed): Promise<SalesPrintLogResponse> {
    return this.print.log(actor, this.target, id, input);
  }

  @RequirePermission('pos.sell')
  @Post('email')
  @HttpCode(202)
  send(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SendDocumentEmailInput) input: SendDocumentEmailInput) {
    return this.email(actor, id, input);
  }
}

@Controller('refunds/:id')
export class RefundPrintController extends DocumentPrintController {
  protected readonly target = 'credit_note' as const;
  constructor(@Inject(SalesPrintService) print: SalesPrintService, @Inject(ReceiptEmailService) receipts: ReceiptEmailService) {
    super(print, receipts);
  }

  @RequirePermission('pos.sell')
  @Get('print-data')
  printData(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(SalesPrintQuery) q: SalesPrintQuery, @Res({ passthrough: true }) res: Response) {
    return this.data(actor, id, q, res);
  }

  @RequirePermission('pos.sell')
  @Post('print-log')
  @HttpCode(201)
  @AllowedWhenReadOnly('print_log')
  log(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SalesPrintLogInput) input: SalesPrintLogParsed): Promise<SalesPrintLogResponse> {
    return this.print.log(actor, this.target, id, input);
  }

  @RequirePermission('pos.sell')
  @Post('email')
  @HttpCode(202)
  send(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SendDocumentEmailInput) input: SendDocumentEmailInput) {
    return this.email(actor, id, input);
  }
}

@Controller('payments/:id')
export class PaymentPrintController extends DocumentPrintController {
  protected readonly target = 'payment' as const;
  constructor(@Inject(SalesPrintService) print: SalesPrintService, @Inject(ReceiptEmailService) receipts: ReceiptEmailService) {
    super(print, receipts);
  }

  @RequirePermission('pos.sell')
  @Get('print-data')
  printData(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(SalesPrintQuery) q: SalesPrintQuery, @Res({ passthrough: true }) res: Response) {
    return this.data(actor, id, q, res);
  }

  @RequirePermission('pos.sell')
  @Post('print-log')
  @HttpCode(201)
  @AllowedWhenReadOnly('print_log')
  log(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SalesPrintLogInput) input: SalesPrintLogParsed): Promise<SalesPrintLogResponse> {
    return this.print.log(actor, this.target, id, input);
  }

  @RequirePermission('pos.sell')
  @Post('email')
  @HttpCode(202)
  send(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SendDocumentEmailInput) input: SendDocumentEmailInput) {
    return this.email(actor, id, input);
  }
}

@Controller('register-sessions/:id')
export class RegisterSessionPrintController {
  constructor(@Inject(SalesPrintService) private readonly print: SalesPrintService) {}

  @RequirePermission('register.operate')
  @Get('print-data')
  printData(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(SalesPrintQuery) q: SalesPrintQuery, @Res({ passthrough: true }) res: Response): Promise<SalesPrintData> {
    res.setHeader('Cache-Control', 'no-store');
    return this.print.printData(actor, 'register_session', id, q.paper, { live: q.live === '1' });
  }

  @RequirePermission('register.operate')
  @Post('print-log')
  @HttpCode(201)
  @AllowedWhenReadOnly('print_log')
  log(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SalesPrintLogInput) input: SalesPrintLogParsed): Promise<SalesPrintLogResponse> {
    return this.print.log(actor, 'register_session', id, input);
  }
}
