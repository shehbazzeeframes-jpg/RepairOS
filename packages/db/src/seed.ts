/**
 * Dev seed (idempotent). Runs as the table owner (DATABASE_URL), so RLS does not apply here.
 *  - "Demo Phone Repair" (US), owner owner@demo.test, plus staff:
 *      manager@demo.test (Manager), frontdesk@demo.test (Front desk), tech@demo.test (Technician),
 *      former@demo.test (Technician, DEACTIVATED), and a pending invite for new.hire@demo.test (Front desk).
 *    Time entries over the last two weeks (one > 14h "Long shift"), and the audit events these actions write.
 *  - "Lahore Mobile Clinic" (PK), owner owner.pk@demo.test (second tenant for isolation testing)
 *  - Sprint 3: "Camden Phone Fix" (GB), owner owner.uk@demo.test; every shop gets a price list, parts, quote/print
 *    settings, sample terms v1 and lines on some open tickets (see seed-pricing.ts).
 *  - Sprint 4: every shop gets three suppliers (one archived), tracked parts with reorder points, and PO-0001..0004
 *    (received, partly received, ordered + overdue, draft) with real RECEIVE_PO movements (see seed-purchasing.ts).
 *  - Sprint 5: every shop gets Settings → Sales, "Main register", a closed session with a Z-report (cash sale, split
 *    tender, a balance due, a refund with a credit note) and an open session with a deposit (see seed-sales.ts).
 *  - Sprint 2: default ticket statuses + settings for both shops, and demo customers, devices and tickets across
 *    every status (about three dozen customers for the US shop, eight for the PK shop). See seed-tickets.ts.
 * Every password is Password123! in development/test. On staging (a production build) the seed runs only with
 * REPAIROS_ENV=staging, DEMO_SEED=1 and DEMO_PASSWORD, which every demo account then uses (see seed-guard.ts and
 * docs/DEPLOY.md); customer emails then use the reserved demo.test domain and the seeded ticket events are marked as
 * already notified, so staging never emails anyone about demo data.
 */
import { createHash, randomBytes } from 'node:crypto';
import { type CountryCode, type Prisma, PrismaClient, type Role } from '@prisma/client';
import { hashPassword } from 'better-auth/crypto';
import { DEFAULT_BUSINESS_HOURS, MARKET_DEFAULTS } from '@repairos/contracts';
import { backfillFirstReady, ensureBillingDefaults } from './billing';
import { resolveSeedMode } from './seed-guard';
import { seedPricing } from './seed-pricing';
import { seedPurchasing } from './seed-purchasing';
import { clearSalesSeed, seedSales } from './seed-sales';
import { seedCustomersAndTickets } from './seed-tickets';

interface SeedUser {
  id: string;
  name: string;
  email: string;
}

interface SeedShop {
  id: string;
  name: string;
  country: CountryCode;
  phone: string;
  addressLine1: string;
  city: string;
  postcode: string;
  owner: SeedUser;
}

const SHOPS: SeedShop[] = [
  {
    id: 'seed_shop_us_demo',
    name: 'Demo Phone Repair',
    country: 'US',
    phone: '+12125550123',
    addressLine1: '123 Broadway',
    city: 'New York',
    postcode: '10001',
    owner: { id: 'seed_user_us_owner', name: 'Demo Owner', email: 'owner@demo.test' },
  },
  {
    id: 'seed_shop_gb_demo',
    name: 'Camden Phone Fix',
    country: 'GB',
    phone: '+442079460000',
    addressLine1: '12 Camden High St',
    city: 'London',
    postcode: 'NW1 0JH',
    owner: { id: 'seed_user_gb_owner', name: 'UK Owner', email: 'owner.uk@demo.test' },
  },
  {
    id: 'seed_shop_pk_demo',
    name: 'Lahore Mobile Clinic',
    country: 'PK',
    phone: '+923001234567',
    addressLine1: 'Hall Road',
    city: 'Lahore',
    postcode: '54000',
    owner: { id: 'seed_user_pk_owner', name: 'PK Owner', email: 'owner.pk@demo.test' },
  },
];

/** Staging only: seeded customers get addresses on this reserved (RFC 6761) domain instead of real-looking ones. */
const STAGING_CUSTOMER_EMAIL_DOMAIN = 'demo.test';

/** Staff of the US demo shop. */
const US_STAFF: (SeedUser & { role: Role; deactivated?: boolean })[] = [
  { id: 'seed_user_us_manager', name: 'Maria Manager', email: 'manager@demo.test', role: 'MANAGER' },
  { id: 'seed_user_us_frontdesk', name: 'Frank Desk', email: 'frontdesk@demo.test', role: 'FRONT_DESK' },
  { id: 'seed_user_us_tech', name: 'Tina Tech', email: 'tech@demo.test', role: 'TECHNICIAN' },
  { id: 'seed_user_us_former', name: 'Fred Former', email: 'former@demo.test', role: 'TECHNICIAN', deactivated: true },
];

const PENDING_INVITE_EMAIL = 'new.hire@demo.test';

async function upsertUser(prisma: PrismaClient, u: SeedUser, passwordHash: string) {
  const user = await prisma.user.upsert({
    where: { email: u.email },
    update: { name: u.name },
    create: { id: u.id, name: u.name, email: u.email, emailVerified: true },
  });
  const account = await prisma.account.findFirst({ where: { userId: user.id, providerId: 'credential' } });
  if (account) {
    await prisma.account.update({ where: { id: account.id }, data: { password: passwordHash } });
  } else {
    await prisma.account.create({
      data: { id: `${user.id}_credential`, accountId: user.id, providerId: 'credential', userId: user.id, password: passwordHash },
    });
  }
  return user;
}

async function seedShop(prisma: PrismaClient, s: SeedShop, passwordHash: string) {
  const d = MARKET_DEFAULTS[s.country];
  const owner = await upsertUser(prisma, s.owner, passwordHash);
  await prisma.$transaction(async (tx) => {
    const shopData = {
      name: s.name,
      country: s.country,
      currency: d.currency,
      locale: d.locale,
      timezone: d.timezone,
      pricesIncludeTax: d.pricesIncludeTax,
      phone: s.phone,
      addressLine1: s.addressLine1,
      city: s.city,
      postcode: s.postcode,
    };
    await tx.shop.upsert({ where: { id: s.id }, update: shopData, create: { id: s.id, ...shopData } });
    await tx.location.upsert({
      where: { id: `${s.id}_main` },
      update: {},
      create: { id: `${s.id}_main`, shopId: s.id, name: 'Main', isPrimary: true },
    });
    await tx.membership.upsert({
      where: { userId_shopId: { userId: owner.id, shopId: s.id } },
      update: { role: 'OWNER', status: 'ACTIVE', deactivatedAt: null, deactivatedByUserId: null },
      create: { userId: owner.id, shopId: s.id, role: 'OWNER' },
    });
    // Sprint 5 money rows reference tickets, customers and products: removed first (recreated by seedSales).
    await clearSalesSeed(tx, s.id);
    // Sprint 3 A rows that reference tax rates go first (recreated by seedPricing).
    await tx.quoteDecision.deleteMany({ where: { shopId: s.id } });
    await tx.quoteRevision.deleteMany({ where: { shopId: s.id } });
    await tx.ticketItem.deleteMany({ where: { shopId: s.id } });
    await tx.servicePart.deleteMany({ where: { shopId: s.id } });
    await tx.service.deleteMany({ where: { shopId: s.id } });
    await tx.taxRate.deleteMany({ where: { shopId: s.id } });
    await tx.taxRate.createMany({
      data: d.taxRates.map((t) => ({
        shopId: s.id,
        name: t.name,
        rateMilliPct: t.rateMilliPct,
        appliesTo: t.appliesTo,
        isDefaultGoods: t.isDefaultGoods,
        isDefaultServices: t.isDefaultServices,
      })),
    });
    for (const day of DEFAULT_BUSINESS_HOURS) {
      const data = { isOpen: day.isOpen, opensAt: day.opensAt, closesAt: day.closesAt };
      await tx.businessHours.upsert({
        where: { shopId_weekday: { shopId: s.id, weekday: day.weekday } },
        update: data,
        create: { shopId: s.id, weekday: day.weekday, ...data },
      });
    }
  });
  console.log(`[seed] ${s.name} (${s.country}) owner ${s.owner.email}`);
  return owner;
}

// ---------- US demo shop: staff, invite, time entries, audit ----------

/** UTC instant of `hh:mm` shop-local time on the shop-local date `daysAgo` days before today. */
function localInstant(timeZone: string, daysAgo: number, hh: number, mm: number): Date {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const date = new Date(`${fmt.format(new Date())}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - daysAgo);
  const guess = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), hh, mm);
  const offset = (at: number) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })
        .formatToParts(new Date(at))
        .filter((x) => x.type !== 'literal')
        .map((x) => [x.type, Number(x.value)]),
    ) as Record<string, number>;
    return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!) - Math.floor(at / 60_000) * 60_000;
  };
  return new Date(guess - offset(guess - offset(guess)));
}

const weekdayOf = (instant: Date, timeZone: string) =>
  ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(instant));

async function seedUsStaff(prisma: PrismaClient, shop: SeedShop, ownerId: string, passwordHash: string) {
  const tz = MARKET_DEFAULTS[shop.country].timezone;
  const users = new Map<string, string>();
  for (const s of US_STAFF) users.set(s.email, (await upsertUser(prisma, s, passwordHash)).id);

  await prisma.$transaction(async (tx) => {
    // Seed-owned rows are recreated on every run (ids start with "seed_").
    await tx.auditLog.deleteMany({ where: { shopId: shop.id, id: { startsWith: 'seed_' } } });
    await tx.timeEntry.deleteMany({ where: { shopId: shop.id } });
    await tx.invitation.deleteMany({ where: { shopId: shop.id, id: { startsWith: 'seed_' } } });

    const memberships = new Map<string, string>();
    for (const s of US_STAFF) {
      const userId = users.get(s.email)!;
      const deactivatedAt = s.deactivated ? localInstant(tz, 2, 17, 0) : null;
      const m = await tx.membership.upsert({
        where: { userId_shopId: { userId, shopId: shop.id } },
        update: { role: s.role, status: s.deactivated ? 'DEACTIVATED' : 'ACTIVE', deactivatedAt, deactivatedByUserId: s.deactivated ? ownerId : null },
        create: {
          userId,
          shopId: shop.id,
          role: s.role,
          status: s.deactivated ? 'DEACTIVATED' : 'ACTIVE',
          deactivatedAt,
          deactivatedByUserId: s.deactivated ? ownerId : null,
        },
      });
      memberships.set(s.email, m.id);
    }

    const audits: Prisma.AuditLogCreateManyInput[] = [];
    let n = 0;
    const audit = (a: Omit<Prisma.AuditLogCreateManyInput, 'id' | 'shopId'>) =>
      audits.push({ id: `seed_audit_${String(++n).padStart(3, '0')}`, shopId: shop.id, ...a });

    // Pending invite (its token is random and not stored anywhere: use "Copy link" or "Resend" to get one).
    const inviteCreatedAt = localInstant(tz, 1, 11, 15);
    const inviteExpiresAt = new Date(inviteCreatedAt.getTime() + 7 * 24 * 3600 * 1000);
    await tx.invitation.create({
      data: {
        id: 'seed_invite_new_hire',
        shopId: shop.id,
        email: PENDING_INVITE_EMAIL,
        role: 'FRONT_DESK',
        tokenHash: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('hex'),
        expiresAt: inviteExpiresAt,
        invitedByUserId: ownerId,
        lastSentAt: inviteCreatedAt,
        sendCount: 1,
        emailStatus: 'SENT',
        createdAt: inviteCreatedAt,
      },
    });
    audit({
      actorUserId: ownerId,
      action: 'invite.created',
      entityType: 'Invitation',
      entityId: 'seed_invite_new_hire',
      after: { email: PENDING_INVITE_EMAIL, role: 'FRONT_DESK', expiresAt: inviteExpiresAt.toISOString() },
      createdAt: inviteCreatedAt,
    });

    // Two weeks of shifts, Mon–Sat, 09:00–17:30 shop time (with a little variety).
    const entries: Prisma.TimeEntryCreateManyInput[] = [];
    const shift = (email: string, daysAgo: number, inH: number, inM: number, outH: number, outM: number, extra: Partial<Prisma.TimeEntryCreateManyInput> = {}) => {
      const userId = users.get(email)!;
      const clockInAt = localInstant(tz, daysAgo, inH, inM);
      let clockOutAt = localInstant(tz, daysAgo, outH, outM);
      if (clockOutAt <= clockInAt) clockOutAt = new Date(clockOutAt.getTime() + 24 * 3600 * 1000);
      const e = { id: `seed_te_${entries.length + 1}`, shopId: shop.id, userId, clockInAt, clockOutAt, source: 'SELF' as const, createdByUserId: userId, ...extra };
      entries.push(e);
      return e;
    };
    for (let daysAgo = 1; daysAgo <= 14; daysAgo++) {
      if (weekdayOf(localInstant(tz, daysAgo, 12, 0), tz) === 0) continue; // closed Sundays
      shift('manager@demo.test', daysAgo, 9, 0, 17, 30);
      shift('frontdesk@demo.test', daysAgo, 9, 55 + (daysAgo % 3), 18, 5);
      if (daysAgo === 6) shift('tech@demo.test', daysAgo, 8, 30, 23, 15); // 14h45: "Long shift"
      else shift('tech@demo.test', daysAgo, 10, 0, 18, 30 + (daysAgo % 4) * 5);
      if (daysAgo > 2) shift('former@demo.test', daysAgo, 10, 0, 16, 0);
    }
    // The former technician was clocked in when deactivated: closed automatically (D8).
    const autoClosed = shift('former@demo.test', 2, 10, 0, 17, 0, { closedReason: 'DEACTIVATED' });
    // A manual correction by the owner.
    const manual = shift('frontdesk@demo.test', 13, 13, 0, 17, 0, {
      id: 'seed_te_manual',
      source: 'MANUAL',
      createdByUserId: ownerId,
      editedAt: localInstant(tz, 12, 9, 30),
      editedByUserId: ownerId,
      editReason: 'Forgot to clock in after lunch',
    });
    // Remove the regular shift that the manual one replaces (same day) to avoid an overlap.
    const sameDay = entries.findIndex((e) => e !== manual && e.userId === manual.userId && (e.clockInAt as Date).getTime() === localInstant(tz, 13, 9, 55 + (13 % 3)).getTime());
    if (sameDay >= 0) entries.splice(sameDay, 1);
    await tx.timeEntry.createMany({ data: entries });

    audit({
      actorUserId: ownerId,
      action: 'time_entry.created',
      entityType: 'TimeEntry',
      entityId: 'seed_te_manual',
      after: {
        userId: manual.userId,
        clockInAt: (manual.clockInAt as Date).toISOString(),
        clockOutAt: (manual.clockOutAt as Date).toISOString(),
        source: 'MANUAL',
        reason: 'Forgot to clock in after lunch',
      },
      createdAt: manual.editedAt as Date,
    });
    const deactivatedAt = localInstant(tz, 2, 17, 0);
    audit({
      actorUserId: ownerId,
      action: 'member.deactivated',
      entityType: 'Membership',
      entityId: memberships.get('former@demo.test')!,
      before: { status: 'ACTIVE' },
      after: { status: 'DEACTIVATED' },
      createdAt: deactivatedAt,
    });
    audit({
      actorUserId: ownerId,
      action: 'time_entry.auto_closed',
      entityType: 'TimeEntry',
      entityId: autoClosed.id!,
      before: { userId: autoClosed.userId, clockInAt: (autoClosed.clockInAt as Date).toISOString(), clockOutAt: null, closedReason: null },
      after: { clockOutAt: deactivatedAt.toISOString(), closedReason: 'DEACTIVATED' },
      createdAt: deactivatedAt,
    });
    await tx.auditLog.createMany({ data: audits });
    console.log(`[seed]   staff: ${US_STAFF.map((s) => `${s.email}${s.deactivated ? ' (deactivated)' : ''}`).join(', ')}`);
    console.log(`[seed]   pending invite: ${PENDING_INVITE_EMAIL}; ${entries.length} time entries; ${audits.length} audit events`);
  });
}

async function main() {
  // Throws (exit 1) on a production build unless REPAIROS_ENV=staging, DEMO_SEED=1 and DEMO_PASSWORD are set.
  const { mode, password } = resolveSeedMode(process.env);
  const staging = mode === 'staging';
  const prisma = new PrismaClient();
  try {
    const passwordHash = await hashPassword(password);
    for (const s of SHOPS) {
      const owner = await seedShop(prisma, s, passwordHash);
      if (s.country === 'US') {
        await seedUsStaff(prisma, s, owner.id, passwordHash);
        const idOf = async (email: string) => (await prisma.user.findUniqueOrThrow({ where: { email } })).id;
        await seedCustomersAndTickets(prisma, {
          id: s.id,
          country: s.country,
          currency: MARKET_DEFAULTS[s.country].currency,
          staff: [await idOf('frontdesk@demo.test'), await idOf('tech@demo.test'), await idOf('manager@demo.test'), owner.id],
          formerStaff: await idOf('former@demo.test'),
          customerCount: 36,

          customerEmailDomain: staging ? STAGING_CUSTOMER_EMAIL_DOMAIN : undefined,
        });
      } else {
        await seedCustomersAndTickets(prisma, {
          id: s.id,
          country: s.country,
          currency: MARKET_DEFAULTS[s.country].currency,
          staff: [owner.id],
          customerCount: 8,

          customerEmailDomain: staging ? STAGING_CUSTOMER_EMAIL_DOMAIN : undefined,
        });
      }
      // Sprint 3 A: price list, parts, quote/print settings, sample terms, lines on open tickets.
      await seedPricing(prisma, { id: s.id, name: s.name, country: s.country, currency: MARKET_DEFAULTS[s.country].currency, ownerId: owner.id });
      // Sprint 4: suppliers, purchase orders (one received, one partly received, one overdue, one draft), low stock.
      const receiverId = s.country === 'US' ? (await prisma.user.findUnique({ where: { email: 'frontdesk@demo.test' } }))?.id : undefined;
      await seedPurchasing(prisma, { id: s.id, country: s.country, ownerId: owner.id, receiverId });
      const d = MARKET_DEFAULTS[s.country];
      await seedSales(prisma, { id: s.id, country: s.country, currency: d.currency, pricesIncludeTax: d.pricesIncludeTax, ownerId: owner.id, cashierId: receiverId });
      // Sprint 6: demo shops are COMPLIMENTARY (never read-only, no billing banner); first-Ready times from history.
      await ensureBillingDefaults(prisma, s.id);
      await prisma.shopBilling.update({
        where: { shopId: s.id },
        data: { status: 'COMPLIMENTARY', complimentaryUntil: null, complimentaryNote: 'Demo shop (seed)' },
      });
      const ready = await backfillFirstReady(prisma, s.id);
      console.log(`[seed]   billing COMPLIMENTARY; first-Ready backfilled on ${ready} tickets`);
    }
    if (staging) {
      // Defence in depth: the outbox trigger already skips writes without a shop context (B33), so this normally
      // finds nothing; if it ever does, demo history must never notify a customer.
      const n = await prisma.notificationOutbox.updateMany({
        where: { shopId: { in: SHOPS.map((s) => s.id) }, processedAt: null },
        data: { processedAt: new Date() },
      });
      console.log(`[seed] staging: ${n.count} seeded ticket events marked as already notified`);
      console.log('[seed] done. Every demo user signs in with DEMO_PASSWORD.');
    } else {
      console.log(`[seed] done. Password for every demo user: ${password}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
