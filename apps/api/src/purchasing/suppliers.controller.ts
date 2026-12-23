import { Controller, Get, HttpCode, Inject, Param, Patch, Post } from '@nestjs/common';
import {
  CreateSupplierInput,
  type Supplier,
  SupplierListQuery,
  type SupplierListResponse,
  type SupplierNamesResponse,
  SupplierVersionInput,
  UpdateSupplierInput,
} from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { type CreateSupplierData, SuppliersService, type UpdateSupplierData } from './suppliers.service';

/**
 * Story §7 SU1. Everything needs `purchasing.manage`, except `GET /api/suppliers?names=1` (active names for pickers and
 * filters, `inventory.view`). The list route is declared with `inventory.view` and the service refuses the full list
 * without `purchasing.manage`.
 */
@Controller('suppliers')
export class SuppliersController {
  constructor(@Inject(SuppliersService) private readonly suppliers: SuppliersService) {}

  @RequirePermission('inventory.view')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(SupplierListQuery) q: SupplierListQuery): Promise<SupplierListResponse | SupplierNamesResponse> {
    return this.suppliers.list(actor, q);
  }

  @RequirePermission('purchasing.manage')
  @Post()
  create(@CurrentActor() actor: Actor, @ZodBody(CreateSupplierInput) input: CreateSupplierData): Promise<Supplier> {
    return this.suppliers.create(actor, input);
  }

  @RequirePermission('purchasing.manage')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<Supplier> {
    return this.suppliers.get(actor, id);
  }

  @RequirePermission('purchasing.manage')
  @Patch(':id')
  update(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(UpdateSupplierInput) input: UpdateSupplierData): Promise<Supplier> {
    return this.suppliers.update(actor, id, input);
  }

  @RequirePermission('purchasing.manage')
  @Post(':id/archive')
  @HttpCode(200)
  archive(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SupplierVersionInput) input: SupplierVersionInput): Promise<Supplier> {
    return this.suppliers.setArchived(actor, id, input, true);
  }

  @RequirePermission('purchasing.manage')
  @Post(':id/restore')
  @HttpCode(200)
  restore(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(SupplierVersionInput) input: SupplierVersionInput): Promise<Supplier> {
    return this.suppliers.setArchived(actor, id, input, false);
  }
}
