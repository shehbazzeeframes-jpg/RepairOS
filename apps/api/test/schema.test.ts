/**
 * Guards the database schema itself (runs against the migrated test database):
 * every tenant table must have RLS enabled and at least one policy.
 */
import { PrismaClient, TENANT_MODELS } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toApiError } from '../src/common/api-error.filter';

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

  it('SEC-12: app_stock_integrity_check(NULL) without a shop returns nothing; the all-shops scan refuses a tenant tx', async () => {
    const app = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
    try {
      expect(await app.$queryRaw<unknown[]>`SELECT * FROM app_stock_integrity_check(NULL)`).toEqual([]);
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
