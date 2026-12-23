import { Controller, Get, Inject } from '@nestjs/common';
import type { InventorySummary, LowStockResponse } from '@repairos/contracts';
import { type Actor, CurrentActor, RequirePermission } from '../auth/auth-context';
import { LowStockService } from './low-stock.service';

/** Story §9 LS1/LS2/LS4 reads (`inventory.view`; no cost except `valueMinor` with `inventory.view_cost`). */
@Controller('inventory')
export class LowStockController {
  constructor(@Inject(LowStockService) private readonly lowStock: LowStockService) {}

  @RequirePermission('inventory.view')
  @Get('summary')
  summary(@CurrentActor() actor: Actor): Promise<InventorySummary> {
    return this.lowStock.summary(actor);
  }

  @RequirePermission('inventory.view')
  @Get('low-stock')
  list(@CurrentActor() actor: Actor): Promise<LowStockResponse> {
    return this.lowStock.lowStock(actor);
  }
}
