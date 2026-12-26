import { applyPoolSize, poolSettingsFromEnv, type PoolSizeSource, resolveAppDatabaseUrl } from '@repairos/db';
import { type EmailConfig, isDevNodeEnv, loadEmailConfig, requireNodeEnv } from '@repairos/email';

export interface WorkerConfig {
  nodeEnv: string;
  logLevel: string;
  redisUrl: string;
  /** RLS-bound app role, used to record invite email delivery. Optional only in development and test. */
  appDatabaseUrl: string | null;
  /**
   * PERF-06: the worker's pool (`connection_limit` already in appDatabaseUrl): from the URL, else DATABASE_POOL_SIZE,
   * else 10. Null without a database.
   */
  databasePool: { connectionLimit: number; source: PoolSizeSource } | null;
  email: EmailConfig;
  /** Sprint 7 (CS1) SUPPORT_EMAIL, the support inbox (same as the API's). Unset: the support-email retry does nothing. */
  supportEmail: string | null;
}

/**
 * Worker settings. Refuses to start (throws) when:
 *  - NODE_ENV is not set (M2: no silent "development" default);
 *  - NODE_ENV is not development/test and RESEND_API_KEY or EMAIL_FROM is missing (D6, M2);
 *  - NODE_ENV is not development/test and APP_DATABASE_URL is missing (L5: invite email status would never be
 *    recorded, so the staff list would show "Sending" forever).
 */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const nodeEnv = requireNodeEnv(env);
  const email = loadEmailConfig(env);
  const rawDatabaseUrl = resolveAppDatabaseUrl(env);
  if (!rawDatabaseUrl && !isDevNodeEnv(nodeEnv)) {
    throw new Error(`Missing required environment variable APP_DATABASE_URL: NODE_ENV=${nodeEnv} must record invite email status`);
  }
  // Validates DATABASE_POOL_SIZE even without a database URL (a typo should not wait for the URL to show up).
  const poolSettings = poolSettingsFromEnv(env);
  const pooled = rawDatabaseUrl ? applyPoolSize(rawDatabaseUrl, poolSettings) : null;
  const appDatabaseUrl = pooled?.url ?? null;
  return {
    nodeEnv,
    logLevel: env.LOG_LEVEL ?? 'info',
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    appDatabaseUrl,
    databasePool: pooled ? { connectionLimit: pooled.connectionLimit, source: pooled.source } : null,
    email,
    supportEmail: env.SUPPORT_EMAIL?.trim() || null,
  };
}
