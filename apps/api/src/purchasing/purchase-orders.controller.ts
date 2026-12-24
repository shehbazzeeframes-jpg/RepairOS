import { Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Res } from '@nestjs/common';
import {
  CancelPurchaseOrderInput,
  CreatePurchaseOrderInput,
  FromLowStockInput,
  type FromLowStockResponse,
  type PurchaseOrderDetail,
  type PurchaseOrderPrefill,
  PurchaseOrderPrefillQuery,
  PurchaseOrderListQuery,
  type PurchaseOrderListResponse,
  type PurchaseOrderPrintData,
  PurchaseOrderVersionInput,
  ReceivePurchaseOrderInput,
  type ReceivePurchaseOrderResponse,
  UpdatePurchaseOrderInput,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import {
  type CancelPurchaseOrderData,
  type CreatePurchaseOrderData,
  type FromLowStockData,
  PurchaseOrdersService,
  type ReceivePurchaseOrderData,
  type UpdatePurchaseOrderData,
} from './purchase-orders.service';

/**
 * Story §8 PO1–PO5, §9 LS4. Reads and receipts are declared with `purchasing.receive` (O/M/FD), which every
 * `purchasing.manage` holder also has; the service hides DRAFTs, the internal note and (without
 * `inventory.view_cost`) every cost field from receive-only users. Everything else needs `purchasing.manage`.
 */
@Controller('purchase-orders')
export class PurchaseOrdersController {
  constructor(@Inject(PurchaseOrdersService) private readonly pos: PurchaseOrdersService) {}

  @RequirePermission('purchasing.receive')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(PurchaseOrderListQuery) q: PurchaseOrderListQuery): Promise<PurchaseOrderListResponse> {
    return this.pos.list(actor, q);
  }

  @RequirePermission('purchasing.manage')
  @Post()
  create(@CurrentActor() actor: Actor, @ZodBody(CreatePurchaseOrderInput) input: CreatePurchaseOrderData): Promise<PurchaseOrderDetail> {
    return this.pos.create(actor, input);
  }

  /** 201 with the POs created/extended, or 200 for an idempotent repeat. */
  @RequirePermission('purchasing.manage')
  @Post('from-low-stock')
  async fromLowStock(
    @CurrentActor() actor: Actor,
    @ZodBody(FromLowStockInput) input: FromLowStockData,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<FromLowStockResponse> {
    const { response, created } = await this.pos.fromLowStock(actor, input, key);
    res.status(created ? 201 : 200);
    return response;
  }

  /** Sprint 6 (IR2.3, G21): new-PO form prefill from Low stock. Declared before `:id`. */
  @RequirePermission('purchasing.manage')
  @Get('prefill')
  prefill(@CurrentActor() actor: Actor, @ZodQuery(PurchaseOrderPrefillQuery) q: PurchaseOrderPrefillQuery): Promise<PurchaseOrderPrefill> {
    return this.pos.prefill(actor, q);
  }

  @RequirePermission('purchasing.receive')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<PurchaseOrderDetail> {
    return this.pos.get(actor, id);
  }

  @RequirePermission('purchasing.manage')
  @Get(':id/print-data')
  printData(@CurrentActor() actor: Actor, @Param('id') id: string, @Res({ passthrough: true }) res: Response): Promise<PurchaseOrderPrintData> {
    res.setHeader('Cache-Control', 'no-store');
    return this.pos.printData(actor, id);
  }

  @RequirePermission('purchasing.manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(UpdatePurchaseOrderInput) input: UpdatePurchaseOrderData): Promise<PurchaseOrderDetail> {
    return this.pos.update(actor, id, input);
  }

  @RequirePermission('purchasing.manage')
  @Post(':id/order')
  @HttpCode(200)
  order(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(PurchaseOrderVersionInput) input: PurchaseOrderVersionInput): Promise<PurchaseOrderDetail> {
    return this.pos.order(actor, id, input);
  }

  @RequirePermission('purchasing.manage')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(CancelPurchaseOrderInput) input: CancelPurchaseOrderData): Promise<PurchaseOrderDetail> {
    return this.pos.cancel(actor, id, input);
  }

  @RequirePermission('purchasing.manage')
  @Post(':id/close')
  @HttpCode(200)
  close(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(PurchaseOrderVersionInput) input: PurchaseOrderVersionInput): Promise<PurchaseOrderDetail> {
    return this.pos.close(actor, id, input);
  }

  /** 201 with the new receipt, or 200 for a repeat of the same Idempotency-Key. */
  @RequirePermission('purchasing.receive')
  @Post(':id/receipts')
  async receive(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @ZodBody(ReceivePurchaseOrderInput) input: ReceivePurchaseOrderData,
    @Headers('idempotency-key') key: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReceivePurchaseOrderResponse> {
    const { response, created } = await this.pos.receive(actor, id, input, key);
    res.status(created ? 201 : 200);
    return response;
  }
}
