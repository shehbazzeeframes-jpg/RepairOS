/**
 * Sprint 4 purchasing wiring (story §7 suppliers, §8 purchase orders and receiving, §9 low-stock list and summary),
 * listed here so AppModule only spreads two arrays.
 */
import type { Provider, Type } from '@nestjs/common';
import { LowStockController } from './low-stock.controller';
import { LowStockService } from './low-stock.service';
import { PurchaseOrdersController } from './purchase-orders.controller';
import { PurchaseOrdersService } from './purchase-orders.service';
import { SuppliersController } from './suppliers.controller';
import { SuppliersService } from './suppliers.service';

export const PURCHASING_CONTROLLERS: Type[] = [SuppliersController, PurchaseOrdersController, LowStockController];

export const PURCHASING_PROVIDERS: Provider[] = [SuppliersService, PurchaseOrdersService, LowStockService];
