/**
 * Database URLs on hosted Postgres (deploy/staging; docs/DEPLOY.md).
 *
 * The runtime role `repairos_app` (RLS applies to it) normally comes from APP_DATABASE_URL. On Vercel + Neon the
 * integration injects only the owner URLs (DATABASE_URL pooled, DATABASE_URL_UNPOOLED direct), so instead of
 * hand-editing a connection string the owner can set APP_DB_PASSWORD: the app URL is then DATABASE_URL with the user
 * and password replaced. A Neon pooler host (`-pooler.`) gets `pgbouncer=true` (Prisma: no prepared statements in
 * PgBouncer transaction mode). Request context uses set_config(..., true) and advisory xact locks only, both
 * transaction-scoped, so transaction pooling is safe.
 */
export const APP_ROLE_NAME = 'repairos_app';

export function isPoolerHost(url: URL): boolean {
  return url.hostname.includes('-pooler.');
}

/** APP_DATABASE_URL, else DATABASE_URL as `repairos_app` with APP_DB_PASSWORD; null when neither is configured. */
export function resolveAppDatabaseUrl(env: Record<string, string | undefined>): string | null {
  const explicit = env.APP_DATABASE_URL?.trim();
  const password = env.APP_DB_PASSWORD?.trim();
  const base = env.DATABASE_URL?.trim();
  let url: URL;
  if (explicit) url = new URL(explicit);
  else if (password && base) {
    url = new URL(base);
    url.username = APP_ROLE_NAME;
    url.password = encodeURIComponent(password);
  } else return null;
  if (isPoolerHost(url) && !url.searchParams.has('pgbouncer')) url.searchParams.set('pgbouncer', 'true');
  return url.toString();
}

/**
 * URL for migrations: DATABASE_URL_UNPOOLED (Neon's direct endpoint) when set, else DATABASE_URL. Migrations take
 * session-level advisory locks, so a pooler URL is refused.
 */
export function resolveMigrationUrl(env: Record<string, string | undefined>): string {
  const url = env.DATABASE_URL_UNPOOLED?.trim() || env.DATABASE_URL?.trim();
  if (!url) throw new Error('DATABASE_URL (or DATABASE_URL_UNPOOLED) is required to run migrations');
  if (isPoolerHost(new URL(url))) {
    throw new Error('Migrations need a direct (unpooled) connection: set DATABASE_URL_UNPOOLED (the Neon integration adds it)');
  }
  return url;
}

/**
 * PERF-06: Prisma's own pool default is `num_cpus * 2 + 1` connections per client, which on a big host (or many
 * instances) oversubscribes the pooler's server pool and stalls the whole stack (loadtest/RESULTS.md, Run 2). Every
 * runtime client gets an explicit `connection_limit` instead:
 *  1. `connection_limit` already in the URL wins (operator's explicit choice);
 *  2. else DATABASE_POOL_SIZE;
 *  3. else 10 for a long-running process, 3 on Vercel Functions (VERCEL=1: every function instance has its own pool).
 * Rule of thumb (docs/DEPLOY.md): instances × limit must stay ≤ the pooler's server pool (PgBouncer default_pool_size,
 * or Postgres max_connections minus headroom without a pooler).
 */
export const DEFAULT_POOL_SIZE = 10;
export const DEFAULT_POOL_SIZE_SERVERLESS = 3;
export const MAX_POOL_SIZE = 100;

export type PoolSizeSource = 'url' | 'env' | 'default' | 'default-serverless';

export interface PooledUrl {
  url: string;
  connectionLimit: number;
  source: PoolSizeSource;
}

/** DATABASE_POOL_SIZE: unset/blank → null; otherwise an integer 1..100, or startup fails. */
export function parsePoolSize(raw: string | undefined): number | null {
  const v = raw?.trim();
  if (!v) return null;
  if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > MAX_POOL_SIZE) {
    throw new Error(`DATABASE_POOL_SIZE must be a whole number from 1 to ${MAX_POOL_SIZE} (got "${v}")`);
  }
  return Number(v);
}

/** What the env says about the pool: DATABASE_POOL_SIZE (validated) and whether this is Vercel Functions. */
export interface PoolSettings {
  poolSize: number | null;
  serverless: boolean;
}

export function poolSettingsFromEnv(env: Record<string, string | undefined>): PoolSettings {
  return { poolSize: parsePoolSize(env.DATABASE_POOL_SIZE), serverless: env.VERCEL?.trim() === '1' };
}

/** Adds `connection_limit` to a runtime URL unless it already has one (see the rules above). */
export function applyPoolSize(rawUrl: string, settings: PoolSettings | Record<string, string | undefined>): PooledUrl {
  const s: PoolSettings = 'serverless' in settings && typeof settings.serverless === 'boolean' ? (settings as PoolSettings) : poolSettingsFromEnv(settings as Record<string, string | undefined>);
  const url = new URL(rawUrl);
  const explicit = url.searchParams.get('connection_limit');
  if (explicit !== null) {
    if (!/^\d+$/.test(explicit) || Number(explicit) < 1) throw new Error('connection_limit in the database URL must be a positive whole number');
    return { url: rawUrl, connectionLimit: Number(explicit), source: 'url' };
  }
  const connectionLimit = s.poolSize ?? (s.serverless ? DEFAULT_POOL_SIZE_SERVERLESS : DEFAULT_POOL_SIZE);
  url.searchParams.set('connection_limit', String(connectionLimit));
  return { url: url.toString(), connectionLimit, source: s.poolSize !== null ? 'env' : s.serverless ? 'default-serverless' : 'default' };
}

/** The startup log line (no host, user or password: only the number and where it came from). */
export function describePool(p: Pick<PooledUrl, 'connectionLimit' | 'source'>): string {
  const why =
    p.source === 'url'
      ? 'connection_limit in the database URL'
      : p.source === 'env'
        ? 'DATABASE_POOL_SIZE'
        : p.source === 'default-serverless'
          ? `default for Vercel Functions (VERCEL=1); set DATABASE_POOL_SIZE to change`
          : 'default; set DATABASE_POOL_SIZE to change';
  return `Database pool: connection_limit=${p.connectionLimit} (${why})`;
}
