/**
 * Sprint 5 POS & money routes (story §3–§6, §9, §10). Money writes take the `Idempotency-Key` header; a replay returns
 * the stored first response with the same status.
 */
import { Controller, Get, Headers, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import {
  AddWarrantyItemInput,
  CheckoutInput,
  type CheckoutResponse,
  CreateRefundInput,
  type CustomerInvoicesResponse,
  CursorQuery,
  DepositRefundInput,
  type DepositResponse,
  type DeviceWarrantyResponse,
  DocumentLookupQuery,
  type DocumentLookupResponse,
  type InvoiceDetail,
  InvoiceListQuery,
  type InvoiceListResponse,
  type InvoicePaymentResponse,
  type RefundableResponse,
  type RefundDetail,
  SalesPreviewInput,
  type SalesPreviewResponse,
  TakeDepositInput,
  TakeInvoicePaymentInput,
  type TicketItemsResponse,
  VoidInvoiceInput,
} from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { validationFailed } from '../common/errors';
import { ZodBody, ZodQuery } from '../common/zod';
import { CheckoutService } from './checkout.service';
import { InvoicesService } from './invoices.service';
import { PaymentsService } from './payments.service';
import { WarrantyService } from './warranty.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

const KEY = 'idempotency-key';

@Controller('sales')
export class SalesController {
  constructor(@Inject(CheckoutService) private readonly checkout: CheckoutService) {}

  @RequirePermission('pos.sell')
  @Post('preview')
  @HttpCode(200)
  @AllowedWhenReadOnly('read')
  preview(@CurrentActor() actor: Actor, @ZodBody(SalesPreviewInput) input: SalesPreviewInput): Promise<SalesPreviewResponse> {
    return this.checkout.preview(actor, input);
  }

  @RequirePermission('pos.sell')
  @Post('checkout')
  @HttpCode(201)
  async complete(@CurrentActor() actor: Actor, @ZodBody(CheckoutInput) input: CheckoutInput, @Headers(KEY) key?: string): Promise<CheckoutResponse> {
    return (await this.checkout.checkout(actor, input, key)).body;
  }

  /** Alias of `POST /sales/checkout`. */
  @RequirePermission('pos.sell')
  @Post()
  @HttpCode(201)
  async create(@CurrentActor() actor: Actor, @ZodBody(CheckoutInput) input: CheckoutInput, @Headers(KEY) key?: string): Promise<CheckoutResponse> {
    return (await this.checkout.checkout(actor, input, key)).body;
  }
}

@Controller('tickets/:id')
export class TicketMoneyController {
  constructor(
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(WarrantyService) private readonly warranty: WarrantyService,
  ) {}

  @RequirePermission('pos.sell')
  @Post('deposits')
  @HttpCode(201)
  async deposit(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(TakeDepositInput) input: TakeDepositInput, @Headers(KEY) key?: string): Promise<DepositResponse> {
    return (await this.payments.takeDeposit(actor, id, input, key)).body;
  }

  @RequirePermission('pos.refund')
  @Post('deposits/refund')
  @HttpCode(201)
  async refundDeposit(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(DepositRefundInput) input: DepositRefundInput, @Headers(KEY) key?: string): Promise<RefundDetail> {
    return (await this.payments.refundDeposit(actor, id, input, key)).body;
  }

  @RequirePermission('tickets.edit')
  @Post('items/warranty')
  @HttpCode(201)
  addWarrantyItem(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(AddWarrantyItemInput) input: AddWarrantyItemInput): Promise<TicketItemsResponse> {
    return this.warranty.addWarrantyItem(actor, id, input);
  }
}

@Controller('invoices')
export class InvoicesController {
  constructor(
    @Inject(InvoicesService) private readonly invoices: InvoicesService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
  ) {}

  @RequirePermission('pos.sell')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(InvoiceListQuery) q: InvoiceListQuery): Promise<InvoiceListResponse> {
    return this.invoices.list(actor, q);
  }

  @RequirePermission('pos.sell')
  @Get('lookup')
  lookup(@CurrentActor() actor: Actor, @ZodQuery(DocumentLookupQuery) q: { number: string }): Promise<DocumentLookupResponse> {
    return this.invoices.lookup(actor, q.number);
  }

  @RequirePermission('pos.sell')
  @Get(':id')
  detail(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<InvoiceDetail> {
    return this.invoices.detail(actor, id);
  }

  @RequirePermission('pos.refund')
  @Get(':id/refundable')
  refundable(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<RefundableResponse> {
    return this.invoices.refundable(actor, id);
  }

  /** `pos.sell`; without `pos.refund` only the creator within 10 minutes (E19, checked in the service). */
  @RequirePermission('pos.sell')
  @Post(':id/void')
  @HttpCode(200)
  async void(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(VoidInvoiceInput) input: VoidInvoiceInput, @Headers(KEY) key?: string): Promise<InvoiceDetail> {
    return (await this.invoices.void(actor, id, input, key)).body;
  }

  @RequirePermission('pos.sell')
  @Post(':id/payments')
  @HttpCode(201)
  async pay(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(TakeInvoicePaymentInput) input: TakeInvoicePaymentInput, @Headers(KEY) key?: string): Promise<InvoicePaymentResponse> {
    return (await this.payments.takeInvoicePayment(actor, id, input, key)).body;
  }

  @RequirePermission('pos.refund')
  @Post(':id/refunds')
  @HttpCode(201)
  async refund(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(CreateRefundInput) input: CreateRefundInput, @Headers(KEY) key?: string): Promise<RefundDetail> {
    return (await this.invoices.createRefund(actor, id, input, key)).body;
  }
}

@Controller('refunds')
export class RefundsController {
  constructor(@Inject(InvoicesService) private readonly invoices: InvoicesService) {}

  @RequirePermission('pos.sell')
  @Get(':id')
  detail(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<RefundDetail> {
    return this.invoices.refund(actor, id);
  }
}

@Controller()
export class SalesLookupsController {
  constructor(
    @Inject(InvoicesService) private readonly invoices: InvoicesService,
    @Inject(WarrantyService) private readonly warranty: WarrantyService,
  ) {}

  @RequirePermission('pos.sell')
  @Get('customers/:id/invoices')
  customerInvoices(@CurrentActor() actor: Actor, @Param('id') id: string, @Query('cursor') cursor?: string): Promise<CustomerInvoicesResponse> {
    const c = CursorQuery.safeParse(cursor);
    if (!c.success) throw validationFailed([{ path: ['cursor'], message: 'Invalid cursor' }]);
    return this.invoices.customerDocuments(actor, id, c.data);
  }

  @RequirePermission('tickets.view')
  @Get('devices/:id/warranty')
  deviceWarranty(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<DeviceWarrantyResponse> {
    return this.warranty.deviceWarranty(actor, id);
  }
}
