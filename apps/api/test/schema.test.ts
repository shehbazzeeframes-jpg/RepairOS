/**
 * Guards the database schema itself (runs against the migrated test database):
 * every tenant table must have RLS enabled and at least one policy.
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type Prisma, PrismaClient, TENANT_MODELS, tenantDb } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toApiError } from '../src/common/api-error.filter';
import { ownerWithShop } from './fixtures';
import { createTestApp } from './helpers';

let admin: PrismaClient;
beforeAll(() => {
  admin = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
});
afterAll(async () => {
  await admin?.$disconnect();
});

interface TableRow {
  table: string;
  rls: boolean;
  policies: number;
}

describe('schema: row-level security', () => {
  it('every public table with a shopId / shop_id column (and shops) has RLS and a policy', async () => {
    const rows = await admin.$queryRaw<TableRow[]>`
      SELECT c.relname AS "table", c.relrowsecurity AS rls,
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND (c.relname = 'shops' OR EXISTS (
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attname IN ('shopId', 'shop_id') AND NOT a.attisdropped))
      ORDER BY 1`;
    const missing = rows.filter((r) => !r.rls || r.policies === 0).map((r) => r.table);
    expect(missing).toEqual([]);
    // Sanity: one table per tenant model, plus shops.
    expect(rows.length).toBe(TENANT_MODELS.length + 1);
  });

  it('SEC-11: every tenant table (and shops) also FORCES row-level security', async () => {
    const rows = await admin.$queryRaw<{ table: string; forced: boolean }[]>`
      SELECT c.relname AS "table", c.relforcerowsecurity AS forced
      FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND (c.relname = 'shops' OR EXISTS (
          SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'shopId' AND NOT a.attisdropped))
      ORDER BY 1`;
    expect(rows.filter((r) => !r.forced).map((r) => r.table)).toEqual([]);
  });

  it('SEC-11 (review S6): tenant tables are owned by repairos_owner, which cannot bypass RLS; DEFINER functions by repairos_definer', async () => {
    const roles = await admin.$queryRaw<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean; rolcanlogin: boolean }[]>`
      SELECT rolname, rolsuper, rolbypassrls, rolcanlogin FROM pg_roles WHERE rolname IN ('repairos_owner', 'repairos_definer') ORDER BY 1`;
    expect(roles).toEqual([
      { rolname: 'repairos_definer', rolsuper: false, rolbypassrls: true, rolcanlogin: false },
      { rolname: 'repairos_owner', rolsuper: false, rolbypassrls: false, rolcanlogin: false },
    ]);
    const owners = await admin.$queryRaw<{ table: string; owner: string }[]>`
      SELECT c.relname AS "table", pg_get_userbyid(c.relowner) AS owner FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
        AND (c.relname = 'shops' OR EXISTS (
          SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'shopId' AND NOT a.attisdropped))`;
    expect(owners.length).toBe(TENANT_MODELS.length + 1);
    expect(owners.filter((r) => r.owner !== 'repairos_owner')).toEqual([]);
    const definers = await admin.$queryRaw<{ name: string; owner: string }[]>`
      SELECT p.proname AS name, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef`;
    expect(definers.filter((r) => r.owner !== 'repairos_definer')).toEqual([]);
    // The app role is neither, and is a member of neither.
    const [app] = await admin.$queryRaw<{ owner: boolean; definer: boolean }[]>`
      SELECT pg_has_role('repairos_app', 'repairos_owner', 'MEMBER') AS owner, pg_has_role('repairos_app', 'repairos_definer', 'MEMBER') AS definer`;
    expect(app).toEqual({ owner: false, definer: false });
  });

  it('SEC-11: every table without shopId is on the platform allow-list', async () => {
    const rows = await admin.$queryRaw<{ table: string }[]>`
      SELECT c.relname AS "table" FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname <> 'shops'
        AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname IN ('shopId', 'shop_id') AND NOT a.attisdropped)
      ORDER BY 1`;
    expect(rows.map((r) => r.table)).toEqual(Object.keys(PLATFORM_TABLES).sort());
  });

  it('the app role is not privileged and cannot delete shops', async () => {
    const [role] = await admin.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean; can_delete: boolean }[]>`
      SELECT rolsuper, rolbypassrls, has_table_privilege('repairos_app', 'public.shops', 'DELETE') AS can_delete
      FROM pg_roles WHERE rolname = 'repairos_app'`;
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false, can_delete: false });
  });
});

/** Tables that belong to no shop, and why (SEC-11). Adding one needs a reason here. */
const PLATFORM_TABLES: Record<string, string> = {
  _prisma_migrations: 'migration history',
  users: 'Better Auth accounts (a user can belong to several shops)',
  sessions: 'Better Auth sessions (read by user id; tokens never leave the API)',
  accounts: 'Better Auth credentials',
  verifications: 'Better Auth reset / verify tokens',
  two_factors: 'Better Auth TOTP secrets and backup codes (encrypted), per user',
  whatsapp_template_library: 'read-only reference data',
  platform_audit_logs: 'account events (2FA, sessions, password, pilot codes); append-only',
  pilot_codes: 'beta codes before any shop exists (hash only)',
  early_access_requests: 'signed-out requests (no shop)',
  user_announcement_dismissals: "a user's dismissed announcements (any shop)",
};

/** Every SECURITY DEFINER function and why it bypasses RLS (SEC-11). */
const SECURITY_DEFINER_FUNCTIONS: Record<string, string> = {
  app_billing_due_shops: 'daily billing job: ids of shops to process',
  app_billing_fake_shops: 'billing:clear-fake support CLI: ids only',
  app_billing_shop_by_stripe_ids: 'Stripe webhook: shop id for a customer/subscription id',
  app_due_messages: 'notification worker: due message ids + shopId',
  app_due_storage_cleanup: 'storage cleanup job: keys to delete',
  app_erase_customer: 'GDPR erase across tables, scoped to the current shop',
  app_erase_customer_sales: 'GDPR erase of sales documents, scoped to the current shop',
  app_finish_storage_cleanup: 'storage cleanup job: marks done',
  app_invitation_by_token_hash: 'invite link: id + shopId for a token hash',
  app_low_stock_digest_shops: 'daily digest: shop ids',
  app_mark_billing_webhook_event_processed: 'Stripe webhook bookkeeping',
  app_mark_webhook_event_processed: 'provider webhook bookkeeping',
  app_message_by_provider_id: 'provider status webhook: message id + shopId',
  app_messaging_account_by_webhook_key: 'provider webhook: account by its URL key',
  app_next_notification_work_at: 'worker scheduling: a timestamp only',
  app_owned_shops_billing: "GET /api/me: the caller's owned shops' billing rows",
  app_pending_notification_outbox: 'worker: outbox ids + shopId',
  app_pilot_shop_ids: 'flags:set --all-pilots support CLI: ids only; refuses a tenant transaction',
  app_public_link_by_token_hash: 'public status page: link id + shopId for a token hash',
  app_purge_billing_webhook_events: 'retention purge',
  app_purge_import_batch_rows: 'retention purge of applied import rows (imports engineer)',
  app_purge_messaging: 'retention purge',
  app_purge_ticket_idempotency_keys: 'retention purge',
  app_record_billing_webhook_event: 'Stripe webhook dedupe',
  app_record_webhook_event: 'provider webhook dedupe',
  app_search_customers: 'search, scoped to app_current_shop_id()',
  app_search_devices: 'search, scoped to app_current_shop_id()',
  app_stale_import_batches: 'import sweeper (review S5): stuck batch ids + shopId across shops; refuses a tenant transaction',
  app_stock_integrity_check: 'stock check of ONE shop (SEC-12: NULL no longer means every shop)',
  app_stock_integrity_check_all: 'nightly all-shops stock check; refuses a tenant transaction (SEC-12)',
  app_support_emails_due: 'daily support-email retry: due request ids + shopId; refuses a tenant transaction',
  app_sweep_unused_passcodes: 'retention sweep',
  app_take_pending_webhook_events: 'webhook replay for one shop',
  app_ticket_prices_include_tax: 'migration helper',
};

describe('schema: SECURITY DEFINER allow-list (SEC-11, SEC-12)', () => {
  it('every SECURITY DEFINER function is listed with a reason', async () => {
    const rows = await admin.$queryRaw<{ name: string }[]>`
      SELECT DISTINCT p.proname AS name FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef ORDER BY 1`;
    expect(rows.map((r) => r.name)).toEqual(Object.keys(SECURITY_DEFINER_FUNCTIONS).sort());
  });

  it('SEC-12 / review S8: app_stock_integrity_check refuses the app role without a tenant context; the all-shops scan refuses a tenant tx', async () => {
    const app = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
    try {
      await expect(app.$queryRaw<unknown[]>`SELECT * FROM app_stock_integrity_check(NULL)`).rejects.toThrow(/needs a tenant transaction/);
      await expect(app.$queryRaw<unknown[]>`SELECT * FROM app_stock_integrity_check(${'shop_other'}::text)`).rejects.toThrow(/needs a tenant transaction/);
      await expect(
        app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.shop_id', 'shop_x', true)`;
          return tx.$queryRaw`SELECT * FROM app_stock_integrity_check_all()`;
        }),
      ).rejects.toThrow(/nightly job/);
      await expect(
        app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.shop_id', 'shop_x', true)`;
          return tx.$queryRaw`SELECT * FROM app_pilot_shop_ids()`;
        }),
      ).rejects.toThrow(/support scripts/);
    } finally {
      await app.$disconnect();
    }
  });
});

describe('schema: SECURITY DEFINER functions (L1)', () => {
  it('app_invitation_by_token_hash pins a safe search_path and schema-qualifies its table', async () => {
    const [fn] = await admin.$queryRaw<{ secdef: boolean; config: string[] | null; src: string }[]>`
      SELECT p.prosecdef AS secdef, p.proconfig AS config, p.prosrc AS src
      FROM pg_proc p WHERE p.proname = 'app_invitation_by_token_hash' AND p.pronamespace = 'public'::regnamespace`;
    expect(fn!.secdef).toBe(true);
    expect(fn!.config).toEqual(['search_path=pg_catalog, public, pg_temp']);
    expect(fn!.src).toContain('public."invitations"');
  });

  it('every SECURITY DEFINER function in public sets search_path with pg_temp last', async () => {
    const rows = await admin.$queryRaw<{ name: string; config: string[] | null }[]>`
      SELECT p.proname AS name, p.proconfig AS config FROM pg_proc p
      WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef`;
    for (const r of rows) expect(r.config?.find((c) => c.startsWith('search_path='))).toMatch(/pg_temp$/);
  });
});

describe('schema: indexes (review L7)', () => {
  it('messages has (shopId, sentAt) for the hourly/daily automatic-message limits', async () => {
    const rows = await admin.$queryRaw<{ indexdef: string }[]>`SELECT indexdef FROM pg_indexes WHERE tablename = 'messages' AND indexname = 'messages_shopId_sentAt_idx'`;
    expect(rows[0]?.indexdef).toContain('("shopId", "sentAt")');
  });
});

describe('error mapping', () => {
  it('maps a Postgres 42501 (RLS / privilege) error to 404 NOT_FOUND', () => {
    const modelErr = Object.assign(
      new Error('ConnectorError { kind: QueryError(PostgresError { code: "42501", message: "new row violates row-level security policy" }) }'),
      { name: 'PrismaClientUnknownRequestError' },
    );
    const rawErr = Object.assign(new Error('Raw query failed. Code: `42501`.'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: { code: '42501' },
    });
    for (const e of [modelErr, rawErr]) {
      expect(toApiError(e)).toEqual({ statusCode: 404, code: 'NOT_FOUND', message: 'Not found' });
    }
  });
});

describe('SEC-11 / SEC-12 behaviour (review S6, S8): FORCE binds a non-bypass owner', () => {
  let app: NestExpressApplication;
  beforeAll(async () => {
    app = await createTestApp();
  });
  afterAll(async () => {
    await app?.close();
  });

  const tenantTables = async () =>
    (
      await admin.$queryRaw<{ table: string }[]>`
        SELECT c.relname AS "table" FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND (c.relname = 'shops' OR EXISTS (
            SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'shopId' AND NOT a.attisdropped))
        ORDER BY 1`
    ).map((r) => r.table);

  /** Runs `fn` on the owner connection after SET LOCAL ROLE `role` (and app.shop_id when given). */
  const asRole = <T>(role: string, shopId: string | null, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    admin.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role.replace(/"/g, '')}"`);
      if (shopId) await tx.$executeRaw`SELECT set_config('app.shop_id', ${shopId}, true)`;
      return fn(tx);
    });

  const countAll = async (tx: Prisma.TransactionClient, tables: string[]) => {
    const out: Record<string, number> = {};
    for (const t of tables) {
      const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${t}"`);
      out[t] = row!.n;
    }
    return out;
  };

  it('the table owner (repairos_owner), and a migrating login that is a non-bypass member of it, read no rows of any tenant table without app.shop_id', async () => {
    const a = await ownerWithShop(app, { shopName: 'Force A' });
    const b = await ownerWithShop(app, { shopName: 'Force B' });
    await a.agent.post('/api/customers').send({ firstName: 'Force Alice', phones: [{ number: '+12025550171' }] }).expect(201);
    await b.agent.post('/api/customers').send({ firstName: 'Force Bob', phones: [{ number: '+12025550172' }] }).expect(201);
    const tables = await tenantTables();

    // Sanity: the data is there (the superuser test connection bypasses RLS).
    expect(await admin.customer.count({ where: { shopId: { in: [a.shopId, b.shopId] } } })).toBe(2);
    expect(await admin.shop.count({ where: { id: { in: [a.shopId, b.shopId] } } })).toBe(2);

    const zero = Object.fromEntries(tables.map((t) => [t, 0]));
    expect(await asRole('repairos_owner', null, (tx) => countAll(tx, tables))).toEqual(zero);

    // A hosted migrating login: not superuser, no BYPASSRLS, member of repairos_owner (as the migration grants it).
    const probe = `rls_probe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await admin.$executeRawUnsafe(`CREATE ROLE ${probe} NOLOGIN NOSUPERUSER NOBYPASSRLS INHERIT`);
    try {
      await admin.$executeRawUnsafe(`GRANT repairos_owner TO ${probe}`);
      expect(await asRole(probe, null, (tx) => countAll(tx, tables))).toEqual(zero);
    } finally {
      await admin.$executeRawUnsafe(`DROP ROLE ${probe}`);
    }
  });

  it('with app.shop_id the owner sees and changes only that shop', async () => {
    const a = await ownerWithShop(app, { shopName: 'Force C' });
    const b = await ownerWithShop(app, { shopName: 'Force D' });
    await a.agent.post('/api/customers').send({ firstName: 'Force Carol', phones: [{ number: '+12025550173' }] }).expect(201);
    await b.agent.post('/api/customers').send({ firstName: 'Force Dan', phones: [{ number: '+12025550174' }] }).expect(201);
    const seen = await asRole('repairos_owner', a.shopId, (tx) => tx.$queryRaw<{ shopId: string }[]>`SELECT DISTINCT "shopId" FROM "customers"`);
    expect(seen).toEqual([{ shopId: a.shopId }]);
    const shops = await asRole('repairos_owner', a.shopId, (tx) => tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "shops"`);
    expect(shops).toEqual([{ id: a.shopId }]);
    const changed = await asRole('repairos_owner', a.shopId, (tx) => tx.$executeRaw`UPDATE "customers" SET "notes" = 'x' WHERE "shopId" = ${b.shopId}`);
    expect(changed).toBe(0);
    await expect(
      asRole('repairos_owner', a.shopId, (tx) => tx.$executeRaw`UPDATE "customers" SET "shopId" = ${b.shopId} WHERE "shopId" = ${a.shopId}`),
    ).rejects.toThrow(/row-level security/);
  });

  it('S8: a tenant transaction with a foreign shop id gets nothing; the owner connection (maintenance) may name a shop', async () => {
    const a = await ownerWithShop(app, { shopName: 'Integrity S8 A' });
    const b = await ownerWithShop(app, { shopName: 'Integrity S8 B' });
    const appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
    const [loc] = await admin.$queryRaw<{ id: string }[]>`SELECT "id" FROM "locations" WHERE "shopId" = ${b.shopId} AND "isPrimary"`;
    const sku = `S8-${randomUUID().slice(0, 8)}`;
    const product = await admin.product.create({
      data: { shopId: b.shopId, name: 'S8 probe', sku, priceMinor: 100, createdByUserId: b.userId, searchText: 's8 probe', trackStock: true },
    });
    const level = await admin.stockLevel.create({ data: { shopId: b.shopId, productId: product.id, locationId: loc!.id, onHand: 7 } });
    try {
      const inA = await tenantDb(appDb, { shopId: a.shopId, userId: a.userId }).tx((tx) => tx.$queryRaw<unknown[]>`SELECT * FROM app_stock_integrity_check(${b.shopId}::text)`);
      expect(inA).toEqual([]);
      await expect(appDb.$queryRaw`SELECT * FROM app_stock_integrity_check(${b.shopId}::text)`).rejects.toThrow(/needs a tenant transaction/);
      const inB = await tenantDb(appDb, { shopId: b.shopId, userId: b.userId }).tx((tx) => tx.$queryRaw<{ productId: string }[]>`SELECT "productId" FROM app_stock_integrity_check(${b.shopId}::text)`);
      expect(inB).toEqual([{ productId: product.id }]);
      const maintenance = await admin.$queryRaw<{ productId: string }[]>`SELECT "productId" FROM app_stock_integrity_check(${b.shopId}::text)`;
      expect(maintenance).toEqual([{ productId: product.id }]);
    } finally {
      await admin.stockLevel.delete({ where: { id: level.id } });
      await appDb.$disconnect();
    }
  });
});
