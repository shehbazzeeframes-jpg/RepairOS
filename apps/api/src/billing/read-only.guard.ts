import { type CanActivate, type ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Permission, type ReadOnlyAllowedAction, SHOP_READ_ONLY_MESSAGES } from '@repairos/contracts';
import { type AuthedRequest, IS_PUBLIC, PERMISSION, SHOP_SCOPED } from '../auth/auth-context';
import { apiError } from '../common/errors';
import { BillingAccessService } from './billing-access.service';

export const READ_ONLY_ACTION = 'repairos:readOnlyAction';

/**
 * Marks a shop-scoped write route that stays allowed while the shop is READ_ONLY (F20, B6.3), naming the allow-list
 * entry (contracts `READ_ONLY_ALLOWED_ACTIONS`, mirrored by the web's `useCanWrite()`). Every other shop-scoped write
 * answers 402 SHOP_READ_ONLY. A test lists every write route and checks the allow-list is exactly these.
 */
export const AllowedWhenReadOnly = (action: ReadOnlyAllowedAction) => SetMetadata(READ_ONLY_ACTION, action);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard, after AuthGuard (req.auth) and PermissionGuard (active shop + permission). Applies only to
 * shop-scoped (@RequirePermission / @ShopScoped) non-GET routes: public routes (status pages, quote approval,
 * unsubscribe, webhooks) and signed-in-only routes (create a shop, accept an invite, /api/me) never see it.
 * The access state is computed per request from the billing row (no job flips it), so a trial ends on time.
 */
@Injectable()
export class ReadOnlyGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const req = ctx.switchToHttp().getRequest<AuthedRequest>();
    if (SAFE_METHODS.has(req.method.toUpperCase())) return true;
    const permission = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION, targets);
    const shopScoped = !!permission || !!this.reflector.getAllAndOverride<boolean>(SHOP_SCOPED, targets);
    if (!shopScoped) return true;
    if (this.reflector.getAllAndOverride<ReadOnlyAllowedAction | undefined>(READ_ONLY_ACTION, targets)) return true;
    const shop = req.auth?.activeShop;
    if (!shop) return true; // PermissionGuard already refused; never reached.
    const access = await this.billing.forRequest(req, shop.shopId, req.auth?.user.id ?? null);
    if (access.mode === 'READ_ONLY' && access.reason) {
      throw apiError('SHOP_READ_ONLY', undefined, SHOP_READ_ONLY_MESSAGES[access.reason], { reason: access.reason });
    }
    return true;
  }
}
