import { Inject, Injectable, Logger } from '@nestjs/common';
import { createId } from '@paralleldrive/cuid2';
import {
  type CountryCode,
  type CreateShopInput,
  DEFAULT_BUSINESS_HOURS,
  endOfLocalDay,
  localDateInZone,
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
  ownedShopsBilling,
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
import { RateLimitStore } from '../common/rate-limit-store';
import { writePlatformAudit } from '../common/platform-audit';

const SHOP_CREATE_LIMIT = 'shop-create';

export interface PilotTerms {
  id: string;
  market: CountryCode | null;
  complimentaryDays: number | null;
}

/** "2027-01-01" + 3 → "2027-01-04" (calendar arithmetic on a local date). */
function addDaysToDate(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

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

@Injectable()
export class ShopsService {
  private readonly logger = new Logger('ShopsService');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(BillingAccessService) private readonly billing: BillingAccessService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
  ) {}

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
    // Review fix 11: one query for every owned shop's billing row (was a transaction per shop on each GET /api/me).
    const owned = await this.prisma.forUser(userId, (tx) => ownedShopsBilling(tx));
    return this.creationStateFrom(owned, userId, now);
  }

  /** PERF-01: the same decision from snapshots the caller already read (`ownedShopsBilling` in its own transaction). */
  async creationStateFrom(
    owned: Awaited<ReturnType<typeof ownedShopsBilling>>,
    userId: string,
    now = new Date(),
  ): Promise<ShopCreation & { owned: number }> {
    if (owned.length >= this.config.shopOwnedLimit)
      return { allowed: false, reason: 'CAP', blockingShop: null, owned: owned.length };
    for (const snap of owned) {
      if (!this.billing.fromSnapshot(snap, now).paid) {
        return {
          allowed: false,
          reason: 'UNPAID_SHOP',
          blockingShop: { id: snap.shopId, name: snap.shopName },
          owned: owned.length,
        };
      }
    }
    if ((await this.limits.peek(SHOP_CREATE_LIMIT, userId)) >= this.config.shopCreatePerHour)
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

    // Sprint 7 (PB1): the pilot code this user signed up with sets the market (locked) and the complimentary period.
    const pilot = await this.pendingPilot(userId);
    if (pilot?.market && pilot.market !== input.country) {
      throw validationFailed([{ path: ['country'], message: 'Your pilot code is for another country' }], 'Your pilot code is for another country');
    }

    // M1 / S11 (SEC-14): reserve the hourly slot before creating (Redis: shared by every API instance, atomic INCR),
    // so N parallel requests can't all pass the check; given back if the create fails.
    const slot = await this.limits.hit(SHOP_CREATE_LIMIT, userId, this.config.shopCreatePerHour, 3600);
    if (!slot.allowed) {
      await this.limits.refund(SHOP_CREATE_LIMIT, userId);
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
    let redeemed = false;
    try {
      shop = await db.tx(async (tx) => {
        redeemed = false; // a retried attempt starts again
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
        const created = await this.insertShop(tx, shopId, userId, input, timezone);
        // Review S4: claim the pilot code in this transaction (conditional update + row count). Of N parallel creates
        // only the one whose UPDATE matched gets its terms; the others become ordinary trials. A rolled-back create
        // gives the claim back with it.
        if (pilot && (await this.claimPendingPilot(tx, userId, pilot.id))) {
          await this.applyPilot(tx, created, userId, pilot);
          redeemed = true;
        }
        return created;
      });
    } catch (err) {
      await this.limits.refund(SHOP_CREATE_LIMIT, userId);
      throw err;
    }
    if (pilot && redeemed) await writePlatformAudit(this.prisma.base, { action: 'pilot_code.redeemed', userId, data: { codeId: pilot.id } }).catch(() => undefined);

    await this.prisma.base.session.update({ where: { id: auth.sessionId }, data: { activeShopId: shop.id } });
    return toShopDto(shop);
  }

  /** The not-yet-used pilot code of this user's sign-up (PB1), or null. */
  async pendingPilot(userId: string): Promise<PilotTerms | null> {
    const rows = await this.prisma.base.$queryRaw<PilotTerms[]>`
      SELECT pc."id", pc."market"::text AS "market", pc."complimentaryDays"
        FROM "users" u JOIN "pilot_codes" pc ON pc."id" = u."pendingPilotCodeId"
       WHERE u."id" = ${userId}`;
    return rows[0] ?? null;
  }

  /**
   * PB1.3: the shop records its pilot code; with `complimentaryDays` it starts COMPLIMENTARY until the end of that
   * many shop-local days (instead of the 14-day trial), audited like the support CLI's `billing.complimentary_set`.
   */
  private async applyPilot(tx: ScopedTx, shop: ShopRow, userId: string, pilot: PilotTerms): Promise<void> {
    await tx.shop.update({ where: { id: shop.id }, data: { pilotCodeId: pilot.id } });
    if (pilot.complimentaryDays) {
      const today = localDateInZone(new Date(), shop.timezone);
      const until = endOfLocalDay(addDaysToDate(today, pilot.complimentaryDays), shop.timezone);
      await tx.shopBilling.updateMany({ where: { shopId: shop.id }, data: { status: 'COMPLIMENTARY', complimentaryUntil: until, complimentaryNote: 'Pilot code' } });
      await writeAudit(tx, {
        shopId: shop.id,
        actorUserId: userId,
        action: 'billing.complimentary_set',
        entityId: shop.id,
        after: { status: 'COMPLIMENTARY', complimentaryUntil: until.toISOString(), note: 'Pilot code' },
      });
    }
  }

  /** True when this transaction took the user's pending pilot code (it was still pending: exactly one row updated). */
  private async claimPendingPilot(tx: ScopedTx, userId: string, pilotId: string): Promise<boolean> {
    const n = await tx.$executeRaw`
      UPDATE "users" SET "pendingPilotCodeId" = NULL, "updatedAt" = CURRENT_TIMESTAMP
       WHERE "id" = ${userId} AND "pendingPilotCodeId" = ${pilotId}`;
    return n === 1;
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
