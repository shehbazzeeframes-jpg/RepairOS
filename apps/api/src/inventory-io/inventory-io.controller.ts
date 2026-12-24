import { Controller, Get, HttpCode, Inject, Param, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import {
  PRODUCT_CSV_MAX_BYTES,
  type ProductImportCommitResponse,
  ProductImportPreviewFields,
  type ProductImportPreviewResponse,
  type ProductLabelsData,
  ProductLabelsInput,
  ReceiptLabelsInput,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission, ShopScoped } from '../auth/auth-context';
import { validationFailed } from '../common/errors';
import { ZodBody } from '../common/zod';
import { requireFile, UploadInterceptor, type UploadRequest } from '../files/upload';
import { LabelsService } from './labels.service';
import { ProductCsvService } from './product-csv.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

const csvHeaders = (res: Response, filename: string) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

/**
 * Sprint 4 integrations under /api/products (story §6 labels, §10 CSV). Registered BEFORE the Sprint 3 products
 * controller, whose `GET /products/:id` would otherwise take `export.csv` / `import-template.csv`.
 */
@Controller('products')
export class ProductIoController {
  constructor(
    @Inject(LabelsService) private readonly labels: LabelsService,
    @Inject(ProductCsvService) private readonly csv: ProductCsvService,
  ) {}

  @RequirePermission('inventory.view')
  @Post('labels/print-data')
  @HttpCode(200)
  @AllowedWhenReadOnly('read')
  labelsPrintData(@CurrentActor() actor: Actor, @ZodBody(ProductLabelsInput) input: ProductLabelsInput): Promise<ProductLabelsData> {
    return this.labels.productLabels(actor, input);
  }

  @RequirePermission('inventory.manage')
  @Get('import-template.csv')
  template(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response): string {
    csvHeaders(res, 'products-template.csv');
    return this.csv.templateCsv(actor);
  }

  @RequirePermission('inventory.manage')
  @Get('export.csv')
  async exportCsv(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response): Promise<string> {
    const { filename, body } = await this.csv.exportCsv(actor);
    csvHeaders(res, filename);
    return body;
  }

  @RequirePermission('inventory.manage')
  @Post('import/preview')
  @HttpCode(200)
  @UseInterceptors(UploadInterceptor(PRODUCT_CSV_MAX_BYTES, { limitUser: false }))
  preview(@CurrentActor() actor: Actor, @Req() req: UploadRequest): Promise<ProductImportPreviewResponse> {
    const file = requireFile(req);
    const fields = ProductImportPreviewFields.safeParse(req.body ?? {});
    if (!fields.success) throw validationFailed(fields.error.issues.map((i) => ({ path: i.path, message: i.message })));
    return this.csv.preview(actor, file.buffer, fields.data);
  }

  @RequirePermission('inventory.manage')
  @Post('import/:previewId/commit')
  @HttpCode(200)
  commit(@CurrentActor() actor: Actor, @Param('previewId') previewId: string): Promise<ProductImportCommitResponse> {
    return this.csv.commit(actor, previewId);
  }

  @RequirePermission('inventory.manage')
  @Get('import/:previewId/errors.csv')
  async errors(@CurrentActor() actor: Actor, @Param('previewId') previewId: string, @Res({ passthrough: true }) res: Response): Promise<string> {
    const body = await this.csv.errorsCsv(actor, previewId);
    csvHeaders(res, 'products-import-errors.csv');
    return body;
  }
}

/** Labels for the items of a PO receipt (LB1.1). `inventory.view` OR `purchasing.receive`, checked in the service. */
@Controller('purchase-orders')
export class ReceiptLabelsController {
  constructor(@Inject(LabelsService) private readonly labels: LabelsService) {}

  @ShopScoped()
  @Post(':id/receipts/:receiptId/labels/print-data')
  @HttpCode(200)
  @AllowedWhenReadOnly('read')
  receiptLabels(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Param('receiptId') receiptId: string,
    @ZodBody(ReceiptLabelsInput) input: ReceiptLabelsInput,
  ): Promise<ProductLabelsData> {
    return this.labels.receiptLabels(actor, id, receiptId, input);
  }
}

export const INVENTORY_IO_CONTROLLERS = [ProductIoController, ReceiptLabelsController];
export const INVENTORY_IO_PROVIDERS = [LabelsService, ProductCsvService];
