import { Controller, Get, HttpCode, Inject, Param, Patch, Post, Req, Res, UseInterceptors } from '@nestjs/common';
import {
  CreateProductInput,
  CreateServiceInput,
  type ImportCommitResponse,
  type ImportPreviewResponse,
  type Product,
  ProductListQuery,
  type ProductListResponse,
  type Service,
  SERVICE_CSV_MAX_BYTES,
  ServiceListQuery,
  type ServiceListResponse,
  ServiceSuggestionsQuery,
  UpdateProductInput,
  UpdateServiceInput,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { requireFile, UploadInterceptor, type UploadRequest } from '../files/upload';
import { CatalogService, type CreateProductData, type CreateServiceData, type UpdateProductData, type UpdateServiceData } from './catalog.service';
import { PriceListCsvService } from './price-list-csv.service';

const csvHeaders = (res: Response, filename: string) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
};

/** Price list: services (story §1). Read with `tickets.view` (B2); write with `pricelist.manage`. */
@Controller('services')
export class ServicesController {
  constructor(
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(PriceListCsvService) private readonly csv: PriceListCsvService,
  ) {}

  @RequirePermission('tickets.view')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(ServiceListQuery) q: ServiceListQuery): Promise<ServiceListResponse> {
    return this.catalog.listServices(actor, q);
  }

  @RequirePermission('tickets.view')
  @Get('suggestions')
  suggestions(@CurrentActor() actor: Actor, @ZodQuery(ServiceSuggestionsQuery) q: ServiceSuggestionsQuery): Promise<ServiceListResponse> {
    return this.catalog.suggestions(actor, q);
  }

  @RequirePermission('pricelist.manage')
  @Get('export.csv')
  async exportCsv(@CurrentActor() actor: Actor, @Res({ passthrough: true }) res: Response): Promise<string> {
    const { filename, body } = await this.csv.exportCsv(actor);
    csvHeaders(res, filename);
    return body;
  }

  @RequirePermission('pricelist.manage')
  @Get('import-template.csv')
  template(@Res({ passthrough: true }) res: Response): string {
    csvHeaders(res, 'price-list-template.csv');
    return this.csv.templateCsv();
  }

  @RequirePermission('pricelist.manage')
  @Post('import/preview')
  @HttpCode(200)
  @UseInterceptors(UploadInterceptor(SERVICE_CSV_MAX_BYTES, { limitUser: false }))
  preview(@CurrentActor() actor: Actor, @Req() req: UploadRequest): Promise<ImportPreviewResponse> {
    return this.csv.preview(actor, requireFile(req).buffer);
  }

  @RequirePermission('pricelist.manage')
  @Post('import/:previewId/commit')
  @HttpCode(200)
  commit(@CurrentActor() actor: Actor, @Param('previewId') previewId: string): Promise<ImportCommitResponse> {
    return this.csv.commit(actor, previewId);
  }

  @RequirePermission('pricelist.manage')
  @Get('import/:previewId/errors.csv')
  async errors(@CurrentActor() actor: Actor, @Param('previewId') previewId: string, @Res({ passthrough: true }) res: Response): Promise<string> {
    const body = await this.csv.errorsCsv(actor, previewId);
    csvHeaders(res, 'price-list-errors.csv');
    return body;
  }

  @RequirePermission('tickets.view')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Service> {
    return this.catalog.getService(actor, id);
  }

  @RequirePermission('pricelist.manage')
  @Post()
  create(@CurrentActor() actor: Actor, @ZodBody(CreateServiceInput) input: CreateServiceData): Promise<Service> {
    return this.catalog.createService(actor, input);
  }

  @RequirePermission('pricelist.manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(UpdateServiceInput) input: UpdateServiceData): Promise<Service> {
    return this.catalog.updateService(actor, id, input);
  }

  @RequirePermission('pricelist.manage')
  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Service> {
    return this.catalog.setServiceArchived(actor, id, true);
  }

  @RequirePermission('pricelist.manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Service> {
    return this.catalog.setServiceArchived(actor, id, false);
  }
}

/** Minimal parts (story §2.2). Read with `inventory.view` (cost only with `inventory.view_cost`); write `inventory.manage`. */
@Controller('products')
export class ProductsController {
  constructor(@Inject(CatalogService) private readonly catalog: CatalogService) {}

  @RequirePermission('inventory.view')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(ProductListQuery) q: ProductListQuery): Promise<ProductListResponse> {
    return this.catalog.listProducts(actor, q);
  }

  @RequirePermission('inventory.view')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Product> {
    return this.catalog.getProduct(actor, id);
  }

  @RequirePermission('inventory.manage')
  @Post()
  create(@CurrentActor() actor: Actor, @ZodBody(CreateProductInput) input: CreateProductData): Promise<Product> {
    return this.catalog.createProduct(actor, input);
  }

  @RequirePermission('inventory.manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(UpdateProductInput) input: UpdateProductData): Promise<Product> {
    return this.catalog.updateProduct(actor, id, input);
  }

  @RequirePermission('inventory.manage')
  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Product> {
    return this.catalog.setProductArchived(actor, id, true);
  }

  @RequirePermission('inventory.manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Product> {
    return this.catalog.setProductArchived(actor, id, false);
  }
}
