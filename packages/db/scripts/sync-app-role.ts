/**
 * Runs after every `prisma migrate deploy` (db:migrate, the Vercel build, the test setup) with DATABASE_URL:
 *  1. `app_secure_schema()` (review S6 / SEC-11): tables added by later migrations get owner `repairos_owner`, new
 *     SECURITY DEFINER functions get owner `repairos_definer`, and FORCE ROW LEVEL SECURITY goes on every tenant
 *     table. Always runs, also without APP_DATABASE_URL.
 *  2. Sets the login password of the `repairos_app` role (created without one by the `rls_app_role` migration) from
 *     APP_DATABASE_URL (or APP_DB_PASSWORD), so the password lives only in the env. Needs a superuser or CREATEROLE.
 *     Skipped when APP_DATABASE_URL is unset.
 */
import { PrismaClient } from '@prisma/client';
import { resolveAppDatabaseUrl } from '../src/database-url';

export const APP_ROLE = 'repairos_app';

/** Re-applies the SEC-11 ownership and FORCE rules; returns how many objects changed (0 when already in place). */
export async function secureSchema(adminUrl: string): Promise<number> {
  const prisma = new PrismaClient({ datasourceUrl: adminUrl });
  try {
    const [exists] = await prisma.$queryRawUnsafe<{ ok: boolean }[]>(`SELECT to_regprocedure('public.app_secure_schema()') IS NOT NULL AS ok`);
    if (!exists?.ok) {
      console.warn('[sync-app-role] app_secure_schema() not found (migrations not applied?); skipping the SEC-11 step.');
      return 0;
    }
    const [row] = await prisma.$queryRawUnsafe<{ changed: number }[]>('SELECT app_secure_schema() AS changed');
    const changed = Number(row?.changed ?? 0);
    console.log(`[sync-app-role] SEC-11 owners and FORCE RLS in place (${changed} object(s) changed)`);
    return changed;
  } finally {
    await prisma.$disconnect();
  }
}

export async function syncAppRole(adminUrl: string, appUrl: string | undefined): Promise<void> {
  if (!appUrl) {
    console.warn('[sync-app-role] APP_DATABASE_URL is not set; skipping (the app role keeps its current password).');
    return;
  }
  const url = new URL(appUrl);
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  if (user !== APP_ROLE) {
    throw new Error(`[sync-app-role] APP_DATABASE_URL must connect as "${APP_ROLE}" (got "${user}")`);
  }
  if (!password) throw new Error('[sync-app-role] APP_DATABASE_URL has no password');

  const prisma = new PrismaClient({ datasourceUrl: adminUrl });
  try {
    const literal = `'${password.replace(/'/g, "''")}'`;
    await prisma.$executeRawUnsafe(`ALTER ROLE ${APP_ROLE} WITH LOGIN PASSWORD ${literal}`);
    console.log(`[sync-app-role] ${APP_ROLE} password set from APP_DATABASE_URL or APP_DB_PASSWORD`);
  } finally {
    await prisma.$disconnect();
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const admin = process.env.DATABASE_URL;
  if (!admin) throw new Error('DATABASE_URL is required');
  secureSchema(admin)
    .then(() => syncAppRole(admin, resolveAppDatabaseUrl(process.env) ?? undefined))
    .catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
