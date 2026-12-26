import { type CanActivate, type ExecutionContext, Inject, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type FeatureFlagKey, type FeatureFlags, resolveFlags } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { AuthedRequest } from '../auth/auth-context';
import { notFound } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Sprint 7 PB6 (G31): feature flags. Value = env kill switch (FLAGS_FORCE_OFF, then FLAGS_FORCE_ON) → per-shop row in
 * `shop_feature_flags` (set with `pnpm flags:set`) → the declared default (contracts FEATURE_FLAGS). There is no
 * global row: "global" is the default plus the env switches. Exposed in GET /api/me as `flags`.
 */
@Injectable()
export class FeatureFlagsService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Without a shop (signed-out pages, users without a shop). */
  global(): FeatureFlags {
    return resolveFlags(this.config.flags);
  }

  /** Flags from shop overrides the caller already read (e.g. in its own statement). */
  resolve(overrides: Record<string, boolean>): FeatureFlags {
    return resolveFlags({ ...this.config.flags, shopOverrides: overrides });
  }

  async inTx(tx: ScopedTx): Promise<FeatureFlags> {
    const rows = await tx.shopFeatureFlag.findMany({ select: { flagKey: true, enabled: true } });
    return resolveFlags({ ...this.config.flags, shopOverrides: Object.fromEntries(rows.map((r) => [r.flagKey, r.enabled])) });
  }

  async forShop(shopId: string, userId?: string): Promise<FeatureFlags> {
    return this.prisma.forShop({ shopId, ...(userId ? { userId } : {}) }).tx((tx) => this.inTx(tx));
  }
}

export const REQUIRE_FLAG = 'repairos:requireFlag';
/** The route answers 404 NOT_FOUND while the flag is off for the caller's active shop (PB6.3). */
export const RequireFlag = (flag: FeatureFlagKey) => SetMetadata(REQUIRE_FLAG, flag);

/** Global guard for `@RequireFlag` (runs after PermissionGuard; flags of the active shop, else global). */
@Injectable()
export class FeatureFlagGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(FeatureFlagsService) private readonly flags: FeatureFlagsService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const flag = this.reflector.getAllAndOverride<FeatureFlagKey | undefined>(REQUIRE_FLAG, [ctx.getHandler(), ctx.getClass()]);
    if (!flag) return true;
    const auth = ctx.switchToHttp().getRequest<AuthedRequest>().auth;
    const values = auth?.activeShop ? await this.flags.forShop(auth.activeShop.shopId, auth.user.id) : this.flags.global();
    if (!values[flag]) throw notFound();
    return true;
  }
}
