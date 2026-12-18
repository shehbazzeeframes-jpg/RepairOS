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
