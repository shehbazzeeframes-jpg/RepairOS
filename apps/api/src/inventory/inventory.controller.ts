import { Controller, Get, Headers, HttpCode, Inject, Injectable, Param, Patch, Post, Put, Res } from '@nestjs/common';
import {
  AdjustStockInput,
  CancelStockCountInput,
  CreateStockCountInput,
  hasPermission,
  type InventorySettings,
  type InventorySummary,
  ManualReceiveInput,
  type MembershipPreferences,
  PostStockCountInput,
  SaveStockCountLineInput,
  type StockCountDetail,
  type StockCountLine,
  StockCountListQuery,
  type StockCountListResponse,
  StockMovementListQuery,
  type StockMovementListResponse,
  type StockWriteResponse,
  type TaxModeNotice,
  UpdateInventorySettingsInput,
  UpdateMembershipPreferencesInput,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, type AuthUser, CurrentActor, CurrentUser, RequirePermission, ShopScoped, SignedIn } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { forbidden, notFound } from '../common/errors';
import { ZodBody, ZodQuery } from '../common/zod';
import { PrismaService } from '../prisma/prisma.service';
import { StockCountsService } from './stock-counts.service';
import { StockService } from './stock.service';
import { checkIdempotencyKey } from './stock-write';

type AdjustData = ReturnType<typeof AdjustStockInput.parse>;
type ReceiveData = ReturnType<typeof ManualReceiveInput.parse>;
type CreateCountData = ReturnType<typeof CreateStockCountInput.parse>;
type SaveLineData = ReturnType<typeof SaveStockCountLineInput.parse>;
type PostCountData = ReturnType<typeof PostStockCountInput.parse>;

/** AD1 / AD2: single-product adjustments and manual receive (`Idempotency-Key`, C26). */
@Controller('products')
export class ProductStockController {
  constructor(@Inject(StockService) private readonly stock: StockService) {}

  @RequirePermission('inventory.adjust')
  @Post(':id/adjust')
  @HttpCode(200)
  adjust(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(AdjustStockInput) input: AdjustData, @Headers('idempotency-key') key: string | undefined): Promise<StockWriteResponse> {
    return this.stock.adjust(actor, id, input, checkIdempotencyKey(key));
  }

  @RequirePermission('inventory.adjust')
  @Post(':id/receive')
  @HttpCode(200)
  receive(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(ManualReceiveInput) input: ReceiveData, @Headers('idempotency-key') key: string | undefined): Promise<StockWriteResponse> {
    return this.stock.receive(actor, id, input, checkIdempotencyKey(key));
  }
}

/** SL1.4–5: the shop-wide ledger and its CSV export (cost columns only with `inventory.view_cost`). */
@Controller('stock-movements')
export class StockMovementsController {
  constructor(@Inject(StockService) private readonly stock: StockService) {}

  @RequirePermission('inventory.view')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(StockMovementListQuery) q: StockMovementListQuery): Promise<StockMovementListResponse> {
    return this.stock.movements(actor, q);
  }

  @RequirePermission('inventory.view')
  @Get('export.csv')
  async exportCsv(@CurrentActor() actor: Actor, @ZodQuery(StockMovementListQuery) q: StockMovementListQuery, @Res({ passthrough: true }) res: Response): Promise<string> {
    const { filename, body } = await this.stock.exportCsv(actor, q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return body;
  }
}

/** AD3 stock take. */
@Controller('stock-counts')
export class StockCountsController {
  constructor(@Inject(StockCountsService) private readonly counts: StockCountsService) {}

  @RequirePermission('inventory.adjust')
  @Get()
  list(@CurrentActor() actor: Actor, @ZodQuery(StockCountListQuery) q: StockCountListQuery): Promise<StockCountListResponse> {
    return this.counts.list(actor, q);
  }

  @RequirePermission('inventory.adjust')
  @Post()
  create(@CurrentActor() actor: Actor, @ZodBody(CreateStockCountInput) input: CreateCountData): Promise<StockCountDetail> {
    return this.counts.create(actor, input);
  }

  @RequirePermission('inventory.adjust')
  @Get(':id')
  get(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<StockCountDetail> {
    return this.counts.get(actor, id);
  }

  @RequirePermission('inventory.adjust')
  @Put(':id/lines/:productId')
  saveLine(@CurrentActor() actor: Actor, @Param('id') id: string, @Param('productId') productId: string, @ZodBody(SaveStockCountLineInput) input: SaveLineData): Promise<StockCountLine> {
    return this.counts.saveLine(actor, id, productId, input);
  }

  @RequirePermission('inventory.adjust')
  @Post(':id/post')
  @HttpCode(200)
  post(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(PostStockCountInput) input: PostCountData): Promise<StockCountDetail> {
    return this.counts.post(actor, id, input);
  }

  @RequirePermission('inventory.adjust')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(CancelStockCountInput) input: CancelStockCountInput): Promise<StockCountDetail> {
    return this.counts.cancel(actor, id, input);
  }
}

/** Settings → Inventory and the summary tile. */
@Controller()
export class InventorySettingsController {
  constructor(@Inject(StockService) private readonly stock: StockService) {}

  @RequirePermission('settings.view')
  @Get('shop/inventory-settings')
  get(@CurrentActor() actor: Actor): Promise<InventorySettings> {
    return this.stock.getSettings(actor);
  }

  @RequirePermission('settings.manage')
  @Patch('shop/inventory-settings')
  update(@CurrentActor() actor: Actor, @ZodBody(UpdateInventorySettingsInput) input: UpdateInventorySettingsInput): Promise<InventorySettings> {
    return this.stock.updateSettings(actor, input);
  }

  @RequirePermission('inventory.view')
  @Get('inventory/summary')
  summary(@CurrentActor() actor: Actor): Promise<InventorySummary> {
    return this.stock.summary(actor);
  }
}

// ---------- BK6 tax-mode notice and LS3.6 membership preference ----------

/** BK6 (C37): the shop-wide "prices were entered in the other tax mode" notice. */
@Injectable()
export class ShopNoticesService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private check(actor: Actor) {
    if (!hasPermission(actor.role, 'pricelist.manage') && !hasPermission(actor.role, 'inventory.manage')) throw forbidden();
  }

  async taxModeNotice(actor: Actor): Promise<TaxModeNotice> {
    this.check(actor);
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx(async (tx) => {
      const shop = await tx.shop.findFirst({ select: { taxModeChangedAt: true, pricesEnteredIncludingTax: true } });
      if (!shop?.taxModeChangedAt || shop.pricesEnteredIncludingTax === null) return null;
      const before = { archivedAt: null, updatedAt: { lt: shop.taxModeChangedAt } };
      const [services, products] = await Promise.all([tx.service.count({ where: before }), tx.product.count({ where: before })]);
      return { changedAt: shop.taxModeChangedAt.toISOString(), enteredIncludingTax: shop.pricesEnteredIncludingTax, services, products };
    });
  }

  async dismissTaxModeNotice(actor: Actor): Promise<void> {
    this.check(actor);
    await this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }).tx(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "shops" WHERE "id" = ${actor.shopId} FOR UPDATE`;
      const shop = await tx.shop.findFirst({ select: { taxModeChangedAt: true, pricesEnteredIncludingTax: true } });
      if (!shop?.taxModeChangedAt) return;
      await tx.shop.update({ where: { id: actor.shopId }, data: { taxModeChangedAt: null, pricesEnteredIncludingTax: null } });
      await writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'shop.tax_mode_notice_dismissed',
        entityId: actor.shopId,
        before: { taxModeChangedAt: shop.taxModeChangedAt.toISOString(), pricesEnteredIncludingTax: shop.pricesEnteredIncludingTax },
        after: { taxModeChangedAt: null, pricesEnteredIncludingTax: null },
      });
    });
  }

  /** LS3.6: the member's own daily low-stock email switch (another user's membership → 404). */
  async updateMembership(user: AuthUser, membershipId: string, lowStockDigest: boolean): Promise<MembershipPreferences> {
    const own = await this.prisma.forUser(user.id, (tx) => tx.membership.findFirst({ where: { id: membershipId, userId: user.id }, select: { id: true, shopId: true } }));
    if (!own) throw notFound();
    const m = await this.prisma.forShop({ shopId: own.shopId, userId: user.id }).tx((tx) =>
      tx.membership.update({ where: { id: own.id }, data: { lowStockDigest }, select: { id: true, shopId: true, lowStockDigest: true } }),
    );
    return { membershipId: m.id, shopId: m.shopId, lowStockDigest: m.lowStockDigest };
  }
}

@Controller()
export class ShopNoticesController {
  constructor(@Inject(ShopNoticesService) private readonly notices: ShopNoticesService) {}

  /** `pricelist.manage` or `inventory.manage` (checked in the service). */
  @ShopScoped()
  @Get('shop/tax-mode-notice')
  async taxModeNotice(@CurrentActor() actor: Actor, @Res() res: Response): Promise<void> {
    // Sent as JSON explicitly: the body may be `null` (no notice), which Nest would turn into an empty body.
    const notice: TaxModeNotice = await this.notices.taxModeNotice(actor);
    res.status(200).json(notice);
  }

  @ShopScoped()
  @Post('shop/tax-mode-notice/dismiss')
  @HttpCode(204)
  async dismiss(@CurrentActor() actor: Actor): Promise<void> {
    await this.notices.dismissTaxModeNotice(actor);
  }

  @SignedIn()
  @Patch('me/memberships/:id')
  updateMembership(@CurrentUser() user: AuthUser, @Param('id') id: string, @ZodBody(UpdateMembershipPreferencesInput) input: UpdateMembershipPreferencesInput): Promise<MembershipPreferences> {
    return this.notices.updateMembership(user, id, input.lowStockDigest);
  }
}
