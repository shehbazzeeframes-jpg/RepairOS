/**
 * Sprint 4 inventory API wiring (products/catalogue, categories, stock adjustments and ledger, stock takes,
 * Settings → Inventory, summary, BK6 tax-mode notice, membership preferences). AppModule spreads these arrays.
 *
 * `InventoryProductsController` replaces the Sprint 3 catalog `ProductsController` on the same paths (superset DTO).
 * Other modules adding static `/api/products/<name>` routes must be listed before it.
 */
import type { Provider, Type } from '@nestjs/common';
import { CategoriesService, ProductCategoriesController } from './categories';
import {
  InventorySettingsController,
  ProductStockController,
  ShopNoticesController,
  ShopNoticesService,
  StockCountsController,
  StockMovementsController,
} from './inventory.controller';
import { InventoryProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { StockCountsService } from './stock-counts.service';
import { StockService } from './stock.service';

export const INVENTORY_CONTROLLERS: Type[] = [
  ProductStockController,
  InventoryProductsController,
  ProductCategoriesController,
  StockMovementsController,
  StockCountsController,
  InventorySettingsController,
  ShopNoticesController,
];

export const INVENTORY_PROVIDERS: Provider[] = [ProductsService, CategoriesService, StockService, StockCountsService, ShopNoticesService];
