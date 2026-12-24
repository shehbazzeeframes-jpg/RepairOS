import { Prisma, type PrismaClient } from '@prisma/client';
import type { RawSqlTx } from './tickets';

/**
 * Sprint 6 billing helpers (docs/stories/sprint6-reports-billing-polish.md B11, F18–F31; README "Sprint 6"). The access
 * rule itself is the pure contracts `billingAccess(snapshot, now, opts)`; this file only reads and writes the rows.
 * Lock order: `shop_billing` is level 1a (right after the shop row), `shop_sms_credits` level 11 (after
 * `sms_usage_months`). No billing path locks a money or stock row.
 */

/** Same values as contracts BillingStatus (shop_billing_status_chk). */
export const BILLING_STATUSES_DB = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'UNPAID', 'CANCELED', 'COMPLIMENTARY'] as const;
export type BillingStatusDb = (typeof BILLING_STATUSES_DB)[number];

/**
 * The fields contracts `billingAccess` needs (structurally its `BillingSnapshot`), plus a few the API shows.
 * Always returned for an existing shop: a shop without a billing row (created before the row existed in a test, or
 * mid-migration) reads as TRIALING with the trial computed from the shop's creation (`app_trial_ends_at`).
 */
export interface BillingSnapshotRow {
  shopId: string;
  /** false when the row does not exist yet (`ensureBillingDefaults` creates it). */
  exists: boolean;
  status: BillingStatusDb;
  trialEndsAt: Date;
  hasSubscription: boolean;
  hasPaymentMethod: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd: Date | null;
  pastDueSince: Date | null;
  complimentaryUntil: Date | null;
  extraSeats: number;
  timezone: string;
  country: string;
  stripeCustomerId: string | null;
  stripeStatus: string | null;
  interval: string | null;
  priceRegion: string | null;
  version: number;
}

/** Creates the shop's billing row (TRIALING, 14 shop-local days from now) and SMS credit balance if missing. */
export async function ensureBillingDefaults(tx: RawSqlTx, shopId: string): Promise<void> {
  await tx.$executeRaw`SELECT app_ensure_billing_defaults(${shopId})`;
}

/**
 * Reads the billing snapshot of `shopId` (one statement). `lock`: `update` = FOR UPDATE (apply subscription, seats,
 * support scripts), `share` = FOR SHARE (invite / reactivate seat checks); omit for plain reads (every request).
 * Returns null only when the shop itself is not visible.
 */
export async function loadBillingSnapshot(tx: RawSqlTx, shopId: string, lock?: 'update' | 'share'): Promise<BillingSnapshotRow | null> {
  type Row = Omit<BillingSnapshotRow, 'status'> & { status: string };
  // A row lock needs the row (FOR UPDATE can't lock the null side of an outer join): create it first.
  if (lock) await ensureBillingDefaults(tx, shopId);
  const join = lock ? Prisma.sql`JOIN` : Prisma.sql`LEFT JOIN`;
  const lockClause = lock === 'update' ? Prisma.sql`FOR UPDATE OF b` : lock === 'share' ? Prisma.sql`FOR SHARE OF b` : Prisma.empty;
  const rows = await tx.$queryRaw<Row[]>`
    SELECT s."id" AS "shopId", (b."id" IS NOT NULL) AS "exists", COALESCE(b."status", 'TRIALING') AS "status",
           COALESCE(b."trialEndsAt", app_trial_ends_at(s."createdAt" AT TIME ZONE 'UTC', s."timezone", 14)) AS "trialEndsAt",
           (b."stripeSubscriptionId" IS NOT NULL) AS "hasSubscription", COALESCE(b."hasPaymentMethod", false) AS "hasPaymentMethod",
           COALESCE(b."cancelAtPeriodEnd", false) AS "cancelAtPeriodEnd", b."currentPeriodEnd", b."pastDueSince",
           b."complimentaryUntil", COALESCE(b."extraSeats", 0)::int AS "extraSeats", s."timezone", s."country"::text AS "country",
           b."stripeCustomerId", b."stripeStatus", b."interval", b."priceRegion", COALESCE(b."version", 0)::int AS "version"
    FROM "shops" s ${join} "shop_billing" b ON b."shopId" = s."id"
    WHERE s."id" = ${shopId}
    ${lockClause}`;
  const r = rows[0];
  if (!r) return null;
  const status = (BILLING_STATUSES_DB as readonly string[]).includes(r.status) ? (r.status as BillingStatusDb) : 'TRIALING';
  return { ...r, status };
}

/**
 * Review fix 11: the billing snapshots of every shop the transaction's user (`userTx`, app.user_id) owns as an ACTIVE
 * OWNER, oldest membership first, in one query (SECURITY DEFINER `app_owned_shops_billing`; same columns as
 * `loadBillingSnapshot`). For GET /api/me and the extra-shop rule (F28).
 */
export async function ownedShopsBilling(tx: RawSqlTx): Promise<(BillingSnapshotRow & { shopName: string })[]> {
  type Row = Omit<BillingSnapshotRow, 'status'> & { status: string; shopName: string };
  const rows = await tx.$queryRaw<Row[]>`SELECT * FROM app_owned_shops_billing()`;
  return rows.map((r) => ({
    ...r,
    status: (BILLING_STATUSES_DB as readonly string[]).includes(r.status) ? (r.status as BillingStatusDb) : 'TRIALING',
  }));
}

// ---------- SMS credits (F31, B7) ----------

export class SmsCreditsBelowZeroError extends Error {
  constructor(public readonly balance: number, public readonly delta: number) {
    super(`SMS credit balance ${balance} cannot go below zero by ${delta}`);
    this.name = 'SmsCreditsBelowZeroError';
  }
}

export interface SmsCreditGrantInput {
  shopId: string;
  /** Signed, ≠ 0. Bundles are positive. */
  segments: number;
  source: 'BUNDLE' | 'SUPPORT';
  /** Required for BUNDLE: one grant per Checkout Session (a repeated event can't credit twice). */
  stripeCheckoutSessionId?: string | null;
  amountMinor?: number | null;
  currency?: 'USD' | 'GBP' | 'PKR' | null;
  note?: string | null;
  createdByUserId?: string | null;
}

/**
 * Appends a grant to the ledger and moves the cached balance, in the caller's transaction (lock order: grant insert →
 * `shop_sms_credits` FOR UPDATE). Idempotent per Checkout Session: a second call with the same session id returns
 * `{ granted: false }` and changes nothing. A negative support adjustment below 0 throws `SmsCreditsBelowZeroError`.
 */
export async function grantSmsCredits(tx: RawSqlTx, g: SmsCreditGrantInput): Promise<{ granted: boolean; balance: number }> {
  if (!Number.isInteger(g.segments) || g.segments === 0) throw new RangeError('grantSmsCredits: segments must be a non-zero integer');
  const inserted = await tx.$queryRaw<{ id: string }[]>`
    INSERT INTO "sms_credit_grants" ("id", "shopId", "segments", "source", "stripeCheckoutSessionId", "amountMinor", "currency", "note", "createdByUserId")
    VALUES (gen_random_uuid()::text, ${g.shopId}, ${g.segments}, ${g.source}, ${g.stripeCheckoutSessionId ?? null}, ${g.amountMinor ?? null},
            ${g.currency ?? null}, ${g.note ?? null}, ${g.createdByUserId ?? null})
    ON CONFLICT ("stripeCheckoutSessionId") DO NOTHING
    RETURNING "id"`;
  const balance = await lockSmsCredits(tx, g.shopId);
  if (inserted.length === 0) return { granted: false, balance };
  if (balance + g.segments < 0) throw new SmsCreditsBelowZeroError(balance, g.segments);
  const [row] = await tx.$queryRaw<{ balance: number }[]>`
    UPDATE "shop_sms_credits" SET "balance" = "balance" + ${g.segments}, "updatedAt" = now() AT TIME ZONE 'UTC'
    WHERE "shopId" = ${g.shopId} RETURNING "balance"`;
  return { granted: true, balance: row?.balance ?? balance + g.segments };
}

/** Locks the shop's credit row (level 11, FOR UPDATE), creating it at 0 if missing, and returns the balance. */
export async function lockSmsCredits(tx: RawSqlTx, shopId: string): Promise<number> {
  await tx.$executeRaw`
    INSERT INTO "shop_sms_credits" ("shopId", "balance", "updatedAt") VALUES (${shopId}, 0, now() AT TIME ZONE 'UTC')
    ON CONFLICT ("shopId") DO NOTHING`;
  const [row] = await tx.$queryRaw<{ balance: number }[]>`SELECT "balance" FROM "shop_sms_credits" WHERE "shopId" = ${shopId} FOR UPDATE`;
  return row?.balance ?? 0;
}

/**
 * Takes up to `segments` credits (F31 order: call after the month's allowance is used up, with the usage month row
 * already locked). Returns the number actually taken (0..segments); the caller records it on the message
 * (`creditCharged`) and the month (`creditSegments`).
 */
export async function consumeSmsCredits(tx: RawSqlTx, shopId: string, segments: number): Promise<number> {
  if (segments <= 0) return 0;
  const balance = await lockSmsCredits(tx, shopId);
  const take = Math.min(balance, segments);
  if (take === 0) return 0;
  await tx.$executeRaw`
    UPDATE "shop_sms_credits" SET "balance" = "balance" - ${take}, "updatedAt" = now() AT TIME ZONE 'UTC' WHERE "shopId" = ${shopId}`;
  return take;
}

/** Gives credits back (a provider rejected a send that was charged to credits). */
export async function returnSmsCredits(tx: RawSqlTx, shopId: string, segments: number): Promise<void> {
  if (segments <= 0) return;
  await lockSmsCredits(tx, shopId);
  await tx.$executeRaw`
    UPDATE "shop_sms_credits" SET "balance" = "balance" + ${segments}, "updatedAt" = now() AT TIME ZONE 'UTC' WHERE "shopId" = ${shopId}`;
}

// ---------- Stripe webhook and daily job (SECURITY DEFINER, no shop session needed) ----------

/**
 * B5.3: records a webhook event; false = already recorded (answer 200, do nothing). Call inside the transaction that
 * processes it, so a failure rolls the record back and the provider retries.
 */
export async function recordBillingWebhookEvent(tx: RawSqlTx, eventId: string, type: string, shopId: string | null): Promise<boolean> {
  const [row] = await tx.$queryRaw<{ ok: boolean }[]>`SELECT app_record_billing_webhook_event(${eventId}, ${type}, ${shopId}) AS "ok"`;
  return row?.ok === true;
}

export async function markBillingWebhookEventProcessed(tx: RawSqlTx, eventId: string, shopId: string | null): Promise<void> {
  await tx.$executeRaw`SELECT app_mark_billing_webhook_event_processed(${eventId}, ${shopId})`;
}

/** The shop behind a Stripe customer / subscription id (null when unknown). */
export async function billingShopByStripeIds(db: RawSqlTx | PrismaClient, ids: { customerId?: string | null; subscriptionId?: string | null }): Promise<string | null> {
  const [row] = await db.$queryRaw<{ shopId: string | null }[]>`
    SELECT app_billing_shop_by_stripe_ids(${ids.customerId ?? null}, ${ids.subscriptionId ?? null}) AS "shopId"`;
  return row?.shopId ?? null;
}

/** `billing:clear-fake` (review fix 12): shops whose billing row still holds fake-provider ids (`fcus_` / `fsub_`). */
export async function billingFakeShops(db: RawSqlTx | PrismaClient): Promise<string[]> {
  const rows = await db.$queryRaw<{ shopId: string }[]>`SELECT "shopId" FROM app_billing_fake_shops()`;
  return rows.map((r) => r.shopId);
}

/** Daily job: shops with trial reminders, ended emails, a stale provider sync, or a grace / complimentary period that just ended. */
export async function billingDueShops(db: RawSqlTx | PrismaClient, now: Date): Promise<string[]> {
  const rows = await db.$queryRaw<{ shopId: string }[]>`SELECT "shopId" FROM app_billing_due_shops(${now}::timestamp)`;
  return rows.map((r) => r.shopId);
}

/** Daily job: deletes webhook events received before `before` (30-day retention). Returns the count. */
export async function purgeBillingWebhookEvents(db: RawSqlTx | PrismaClient, before: Date): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`SELECT app_purge_billing_webhook_events(${before}::timestamp) AS "n"`;
  return Number(row?.n ?? 0);
}

/** Backfills tickets.firstReadyAt from status history (seeds; the migration did it once). Returns rows set. */
export async function backfillFirstReady(db: RawSqlTx | PrismaClient, shopId: string | null): Promise<number> {
  const [row] = await db.$queryRaw<{ n: number }[]>`SELECT app_backfill_first_ready(${shopId}) AS "n"`;
  return Number(row?.n ?? 0);
}
