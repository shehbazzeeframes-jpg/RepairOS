import { Inject, Injectable, Logger } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import {
  type CreateShopInput,
  DEFAULT_BUSINESS_HOURS,
  MARKET_DEFAULTS,
  type Shop,
  type ShopCreation,
  type ShopLimitReachedDetails,
} from '@repairos/contracts';
import {
  ensureBillingDefaults,
  ensureInventoryDefaults,
  ensureQuoteDefaults,
  ensureSalesDefaults,
  ensureTicketDefaults,
  type ScopedTx,
  type Shop as ShopRow,
} from '@repairos/db';
import { ensureMessagingDefaults } from '@repairos/notifications';
import { ensurePrintDefaults } from '../print/print-defaults';
import type { AuthContext } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { apiError, ApiException, validationFailed } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { BillingAccessService } from '../billing/billing-access.service';

export function toShopDto(row: ShopRow): Shop {
  return {
    id: row.id,
    name: row.name,
    country: row.country,
    currency: row.currency,
    locale: row.locale,
    timezone: row.timezone,
    pricesIncludeTax: row.pricesIncludeTax,
    phone: row.phone,
    createdAt: row.createdAt.toISOString(),
    taxModeChangedAt: row.taxModeChangedAt ? row.taxModeChangedAt.toISOString() : null,
    pricesEnteredIncludingTax: row.pricesEnteredIncludingTax,
  };
}

/** Canonical IANA name (e.g. "europe/london" → "Europe/London"), or null when unknown. */
export function canonicalTimeZone(tz: string): string | null {
  // Offset zones ("+05:00") are valid for Intl but have no DST rules: require an IANA name.
  if (/^[+-]/.test(tz.trim())) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/**
 * Sliding one-hour window of shop creations per user (§7 SC1.2). In-memory per process, acceptable until the
 * BACKLOG Redis-store item. M1: a slot is reserved before the create (so parallel requests can't all pass the
 * check) and released if the create fails.
 */
export class HourlyLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(private readonly max: number) {}

  private recent(key: string, now: number): number[] {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    this.hits.set(key, recent);
    return recent;
  }

  isLimited(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length >= this.max;
  }

  /** Takes a slot if one is free (check and take are one synchronous step). Returns the slot, or null. */
  tryReserve(key: string, now = Date.now()): number | null {
    const recent = this.recent(key, now);
    if (recent.length >= this.max) return null;
    recent.push(now);
    return now;
  }

  /** Gives back a slot taken by `tryReserve` (the create failed). */
  release(key: string, slot: number): void {
    const list = this.hits.get(key);
    const i = list?.indexOf(slot) ?? -1;
    if (list && i >= 0) list.splice(i, 1);
  }
}

@Injectable()
export class ShopsService {
  private readonly logger = new Logger('ShopsService');
  private readonly createLimiter: HourlyLimiter;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
  ) {
    this.createLimiter = new HourlyLimiter(config.shopCreatePerHour);
  }

  /**
   * Onboarding: creates the shop with market defaults (tax rates with goods/services defaults, D9 business
   * hours, Sprint 2 ticket statuses and ticket settings), a "Main" location, the caller's OWNER membership and an audit entry in one transaction, then makes
   * it the session's active shop. §7: at most `shopOwnedLimit` owned shops and `shopCreatePerHour` per hour.
   */
  /**
   * Sprint 6 B8 (F28): may this user create a shop now? Allowed when they own no shop, or every shop they own is paid
   * for (FULL access with a subscription, or complimentary); the flat cap (SHOP_OWNED_LIMIT, 10) and the hourly limit
   * stay. Also `MeResponse.shopCreation`, so the web can disable "Create a new shop" with the reason.
   */
  async creationState(userId: string, now = new Date()): Promise<ShopCreation & { owned: number }> {
    const memberships = await this.prisma.membershipsOf(userId);
    const owned = memberships.filter((m) => m.status === 'ACTIVE' && m.role === 'OWNER');
    if (owned.length >= this.config.shopOwnedLimit)
      return { allowed: false, reason: 'CAP', blockingShop: null, owned: owned.length };
    for (const m of [...owned].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
      const access = await this.billing.forShop(m.shopId, userId, now);
      if (!access.paid) {
        const shop = await this.prisma
          .forShop({ shopId: m.shopId, userId })
          .client.shop.findFirst({ select: { id: true, name: true } });
        return {
          allowed: false,
          reason: 'UNPAID_SHOP',
          blockingShop: shop ? { id: shop.id, name: shop.name } : null,
          owned: owned.length,
        };
      }
    }
    if (this.createLimiter.isLimited(userId))
      return { allowed: false, reason: 'RATE', blockingShop: null, owned: owned.length };
    return { allowed: true, reason: null, blockingShop: null, owned: owned.length };
  }

  /**
   * Onboarding: creates the shop with market defaults (tax rates with goods/services defaults, D9 business
   * hours, Sprint 2 ticket statuses and ticket settings), a "Main" location, the caller's OWNER membership and an audit entry in one transaction, then makes
   * it the session's active shop. §7 / B8: every owned shop paid for (F28), at most `shopOwnedLimit` owned shops and
   * `shopCreatePerHour` per hour.
   */
  async create(auth: AuthContext, input: CreateShopInput): Promise<Shop> {
    const userId = auth.user.id;
    // Fast path; the cap is re-checked under the per-user lock inside the transaction (M1), and a shop created in
    // parallel (a new trial, so unpaid) blocks this one there too.
    const state = await this.creationState(userId);
    if (!state.allowed && state.reason !== 'RATE')
      this.blocked(userId, state.owned, {
        reason: state.reason!,
        blockingShop: state.blockingShop,
      });

    const market = MARKET_DEFAULTS[input.country];
    const timezone = canonicalTimeZone(input.timezone ?? market.timezone);
    if (!timezone) throw validationFailed([{ path: ['timezone'], message: 'Unknown time zone' }]);

    // M1: reserve the hourly slot before creating, so N parallel requests can't all pass the check.
    const slot = this.createLimiter.tryReserve(userId);
    if (slot === null) {
      this.logger.warn(`shop.create_blocked user=${userId} reason=rate_limited`);
      throw new ApiException(
        429,
        'RATE_LIMITED',
        'Too many shops created. Try again later.',
        undefined,
        { reason: 'RATE', blockingShop: null },
      );
    }

    const shopId = createId();
    const db = this.prisma.forShop({ shopId, userId });

    let shop: ShopRow;
    try {
      shop = await db.tx(async (tx) => {
        // M1: one shop creation per user at a time; re-count owned ACTIVE shops under the lock. The tx has
        // app.user_id set, so RLS (memberships_self_read) lets it see all of this user's memberships.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`shop-create:${userId}`}))`;
        const [row] = await tx.$queryRaw<{ owned: number }[]>`
          SELECT count(*)::int AS owned FROM "memberships"
          WHERE "userId" = ${userId} AND "status" = 'ACTIVE' AND "role" = 'OWNER'`;
        const ownedNow = row?.owned ?? 0;
        if (ownedNow >= this.config.shopOwnedLimit)
          this.blocked(userId, ownedNow, { reason: 'CAP', blockingShop: null });
        // Another shop was created since the check: it is a new trial, so not paid for (F28). With billing off
        // (provider none) every shop counts as paid and only the cap applies.
        if (ownedNow > state.owned && this.config.billing.provider !== 'none')
          this.blocked(userId, ownedNow, { reason: 'UNPAID_SHOP', blockingShop: null });
        return this.insertShop(tx, shopId, userId, input, timezone);
      });
    } catch (err) {
      this.createLimiter.release(userId, slot);
      throw err;
    }

    await this.prisma.base.session.update({ where: { id: auth.sessionId }, data: { activeShopId: shop.id } });
    return toShopDto(shop);
  }

  private blocked(userId: string, owned: number, details: ShopLimitReachedDetails): never {
    // shop.create_blocked is not audited (no shop exists): app log only.
    this.logger.warn(
      `shop.create_blocked user=${userId} owned=${owned} limit=${this.config.shopOwnedLimit} reason=${details.reason}`,
    );
    if (details.reason === 'UNPAID_SHOP') {
      const name = details.blockingShop?.name;
      throw apiError(
        'SHOP_LIMIT_REACHED',
        undefined,
        name
          ? `Subscribe ${name} before creating another shop.`
          : 'Subscribe your other shop before creating another shop.',
        details,
      );
    }
    throw apiError(
      'SHOP_LIMIT_REACHED',
      undefined,
      `You can own up to ${this.config.shopOwnedLimit} shops. Contact support if you need more.`,
      details,
    );
  }

  private async insertShop(tx: ScopedTx, shopId: string, userId: string, input: CreateShopInput, timezone: string): Promise<ShopRow> {
    const market = MARKET_DEFAULTS[input.country];
    const created = await tx.shop.create({
      data: {
        id: shopId,
        name: input.name,
        country: input.country,
        currency: market.currency,
        locale: market.locale,
        timezone,
        pricesIncludeTax: market.pricesIncludeTax,
        phone: input.phone ?? null,
        addressLine1: input.addressLine1 ?? null,
        addressLine2: input.addressLine2 ?? null,
        city: input.city ?? null,
        region: input.region ?? null,
        postcode: input.postcode ?? null,
      },
    });
    await tx.location.create({ data: { shopId, name: 'Main', isPrimary: true } });
    await tx.membership.create({ data: { shopId, userId, role: 'OWNER' } });
    await tx.taxRate.createMany({
      data: market.taxRates.map((t) => ({
        shopId,
        name: t.name,
        rateMilliPct: t.rateMilliPct,
        appliesTo: t.appliesTo,
        isDefaultGoods: t.isDefaultGoods,
        isDefaultServices: t.isDefaultServices,
      })),
    });
    await tx.businessHours.createMany({
      data: DEFAULT_BUSINESS_HOURS.map((d) => ({ shopId, weekday: d.weekday, isOpen: d.isOpen, opensAt: d.opensAt, closesAt: d.closesAt })),
    });
    // Sprint 2: default ticket statuses (contracts DEFAULT_TICKET_STATUSES) and ticket settings (next number 1001).
    await ensureTicketDefaults(tx, shopId);
    // Sprint 3: quote status targets, print settings and sample terms v1 for the country.
    await ensureQuoteDefaults(tx, shopId);
    // Sprint 4: Settings → Inventory row (SKU/PO counters, digest markers).
    await ensureInventoryDefaults(tx, shopId);
    await ensurePrintDefaults(tx, { id: shopId, country: created.country, name: created.name });
    // Sprint 5: Settings → Sales row (market payment methods, INV-/CN- counters) and "Main register" at the primary
    // location (after print settings: "After checkout, print" starts as the receipt format).
    await ensureSalesDefaults(tx, shopId);
    // Sprint 6 (BL1.1): TRIALING, ending 14 shop-local days from now; SMS credits at 0.
    await ensureBillingDefaults(tx, shopId);
    // Sprint 3 B: messaging settings (per country) and default templates for every notifying status.
    await ensureMessagingDefaults(tx, shopId, created.country);
    await writeAudit(tx, { shopId, actorUserId: userId, action: 'shop.created', entityId: shopId, after: toShopDto(created) });
    return created;
  }
}
