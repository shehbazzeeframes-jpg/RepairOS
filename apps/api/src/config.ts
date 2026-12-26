import { createRequire } from 'node:module';
import {
  type FieldKeyring,
  FieldKeyError,
  isFieldKeyUnset,
  parseFieldKeyring,
  type PoolSettings,
  poolSettingsFromEnv,
  resolveAppDatabaseUrl,
} from '@repairos/db';
import {
  assertStripeEnv,
  type BillingProviderName,
  type FeatureFlagKey,
  parseBillingEnv,
  parseFlagList,
  type SignupMode,
  UPLOAD_RATE_LIMIT,
} from '@repairos/contracts';
import {
  type EmailConfig,
  isDevNodeEnv,
  isStagingEnv,
  loadEmailConfig,
  requireNodeEnv,
} from '@repairos/email';
import { loadMessagingConfig, type MessagingConfig } from '@repairos/messaging';
import { loadNotifyConfig, type NotifyConfig } from '@repairos/notifications';
import { loadStorageConfig, type StorageConfig } from '@repairos/storage';

export interface AppConfig {
  nodeEnv: string;
  /**
   * REPAIROS_ENV=staging: a tester deployment. Only relaxes what staging needs (EMAIL_PROVIDER=disabled, the demo
   * seed); GET /api/me reports it so the web app shows the staging banner.
   */
  staging: boolean;
  port: number;
  /** Public web app URL; the only CORS / Better Auth trusted origin. */
  appUrl: string;
  /** Runtime DB URL (role repairos_app, so RLS applies). */
  databaseUrl: string;
  /**
   * PERF-06: DATABASE_POOL_SIZE (1..100) and VERCEL=1. PrismaService adds `connection_limit` to databaseUrl unless the
   * URL already has one: DATABASE_POOL_SIZE, else 10 (3 on Vercel Functions). Prisma's own default (num_cpus*2+1) is
   * never used.
   */
  databasePool: PoolSettings;
  authSecret: string;
  /** Sign-in / sign-up / password-reset requests per IP per minute. */
  authRateLimitMax: number;
  /**
   * SEC-01: failed sign-ins per account (any IP) before 429, in a sliding window. SIGN_IN_ACCOUNT_MAX (20) /
   * SIGN_IN_ACCOUNT_WINDOW_SECONDS (900).
   */
  signInPerAccount: { max: number; windowSeconds: number };
  /** express "trust proxy" setting (TRUST_PROXY), used for client IPs in logs and rate limits. */
  trustProxy: boolean | number | string;
  logLevel: string;
  /** Sprint 6 (P4.3): statements slower than this log `ALERT slow-query` (normalised SQL, no parameters). SLOW_QUERY_MS, default 200; 0 = off. */
  slowQueryMs: number;
  version: string;
  /** Email provider settings (D6: production requires RESEND_API_KEY and EMAIL_FROM). */
  email: EmailConfig;
  /**
   * How emails leave the API: "queue" (BullMQ `email` queue, processed by apps/worker with retries) or
   * "sync" (sent in-process right after the transaction; default in tests). EMAIL_DELIVERY overrides.
   */
  emailDelivery: 'queue' | 'sync';
  redisUrl: string;
  /** §7 / F28: max shops a user may own (ACTIVE OWNER memberships). SHOP_OWNED_LIMIT, default 10. */
  shopOwnedLimit: number;
  /** §7: max shops a user may create per hour (Redis, shared by every instance; S11). SHOP_CREATE_PER_HOUR, default 5. */
  shopCreatePerHour: number;
  /** §3: public invite preview requests per IP per minute. INVITE_PREVIEW_RATE_LIMIT, default 30. */
  invitePreviewRateLimit: number;
  /** L4: password-reset requests per email per hour, across all IPs. PASSWORD_RESET_PER_EMAIL_HOUR, default 5. */
  passwordResetPerEmailHour: number;
  /**
   * M2: GET /api/dev/outbox is served only when DEV_OUTBOX=1 AND the email provider is the file outbox AND
   * NODE_ENV is development or test (see DevOutboxController).
   */
  devOutbox: boolean;
  /**
   * Device passcode encryption keys (A15) from FIELD_ENCRYPTION_KEY (one base64 32-byte key, or "v2:<key>,v1:<key>"
   * for rotation). Production refuses to start when it is missing, short, malformed or a placeholder. In development
   * and test an unset/placeholder key gives null (setting or revealing a passcode then fails),
   * but a malformed key still refuses to start.
   */
  fieldEncryption: FieldKeyring | null;
  /** Sprint 3 B: customer notifications (links, webhooks, SMS allowances; @repairos/notifications). */
  notify: NotifyConfig;
  /**
   * Sprint 6 BILLING_PROVIDER (F23, B9.2): `stripe` | `fake` (default in development/test and on staging) | `none`
   * (billing off: every shop complimentary; also what the removed BILLING_ASSUME_PAID=1 means). STRIPE_AUTOMATIC_TAX=1
   * turns on Stripe Tax (off, R3). Production requires BILLING_PROVIDER=stripe with STRIPE_SECRET_KEY and
   * STRIPE_WEBHOOK_SECRET (startup fails naming the missing one); staging defaults to `fake` and refuses live keys.
   */
  billing: {
    provider: BillingProviderName;
    automaticTax: boolean;
    warnings: string[];
    /** Set when provider = stripe (never logged). */
    stripe: { secretKey: string; webhookSecret: string } | null;
  };
  /** SMS / WhatsApp providers (MESSAGING_SMS_PROVIDER / MESSAGING_WHATSAPP_PROVIDER; outbox in dev/test). */
  messaging: MessagingConfig;
  /**
   * How messages queued by the API (manual sends, retries, HELP replies, webhook fallbacks) reach the provider:
   * "queue" (BullMQ `messages`, apps/worker; default), "sync" (sent in-process after commit; default in tests) or
   * "none" (left QUEUED for the worker's scheduler). MESSAGE_DISPATCH overrides.
   */
  messageDispatch: 'queue' | 'sync' | 'none';
  /** Key prefix of the Redis rate-limit counters (RATE_LIMIT_PREFIX, default "rl"; tests use one per app). */
  rateLimitPrefix: string;
  /**
   * Sprint 3: object storage (`@repairos/storage` `loadStorageConfig`; production requires S3/R2). For the local-disk
   * adapter the signed URLs point at `${appUrl}/api/files/local` (the web app proxies /api, so images are same-origin)
   * unless STORAGE_PUBLIC_BASE_URL is set.
   */
  storage: StorageConfig;
  /** Sprint 3 (SEC2.3): photo/signature/logo uploads per user per window. Default 60 per 10 minutes. */
  uploadRateLimit: { max: number; windowSeconds: number };
  /**
   * Review H1: shared secret of the web app's server-side loader (INTERNAL_SSR_SECRET). Only a request carrying it in
   * `X-RepairOS-Internal` may name the client IP in `X-RepairOS-Client-IP`. Required outside development/test.
   */
  internalSsrSecret: string;
  /** Review L10: provider webhook requests per IP per minute (WEBHOOK_RATE_LIMIT_MAX, default 600). */
  webhookRateLimitPerMinute: number;
  /**
   * Where queued work goes (QUEUE_TRANSPORT): "bullmq" (Redis + apps/worker; default), "vercel" (Vercel Queues + Cron,
   * default when running on Vercel) or "inline" (tests only). See jobs/transport.ts.
   */
  queueTransport: 'bullmq' | 'vercel' | 'inline';
  /** CRON_SECRET: Vercel Cron sends `Authorization: Bearer <it>`; required outside development/test with QUEUE_TRANSPORT=vercel. */
  cronSecret: string | null;
  /**
   * Sprint 7 (G28) SIGNUP_MODE: `code` (sign-up needs a pilot code or an invite) or `open`. Default `code` in
   * production, `open` in development/test and on staging.
   */
  signupMode: SignupMode;
  /** Sprint 7 (CS1, PB1.6, P16) SUPPORT_EMAIL: the support inbox. Unset → requests are stored, not emailed (warning). */
  supportEmail: string | null;
  /** Sprint 7 (PB6.2) FLAGS_FORCE_OFF / FLAGS_FORCE_ON: comma-separated feature flag kill switches. */
  flags: { forceOff: FeatureFlagKey[]; forceOn: FeatureFlagKey[] };
  /** Git commit of this build (VERCEL_GIT_COMMIT_SHA or GIT_SHA), for support context; null when unknown. */
  gitSha: string | null;
  /** Startup warnings logged by createApp (besides billing's). */
  warnings: string[];
  /**
   * Sprint 7 §3.2: IMPORT_OPEN_TICKETS=1|0, a development/test override for the open-ticket import (default on in
   * development/test; always off in production builds, staging included, where setting it only logs a warning). The real gate is the per-shop `import.openTickets` feature flag
   * (`pnpm flags:set`); ImportsService ORs the two, and FLAGS_FORCE_OFF=import.openTickets wins over both.
   */
  importOpenTickets: boolean;
  /** Sprint 7 §3.3: run the BullMQ `import` worker inside the API process (QUEUE_TRANSPORT=bullmq; IMPORT_WORKER=0 turns it off). */
  importWorker: boolean;
}

export const CONFIG = Symbol('CONFIG');

/** `1`/`true`/`on` → true, `0`/`false`/`off` → false, anything else → `fallback`. */
export function parseFlag(raw: string | undefined, fallback: boolean): boolean {
  const v = raw?.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'off') return false;
  return fallback;
}

export { isDevNodeEnv };

function required(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`Missing required environment variable ${name} (see .env.example)`);
  return v;
}

export function readVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    return (require('../package.json') as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}

/** express `trust proxy`: true/false, a hop count, or addresses/presets ("loopback", "10.0.0.0/8"). */
export function parseTrustProxy(raw: string | undefined): boolean | number | string {
  const v = (raw ?? 'loopback').trim();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isInteger(n) && n > 0 ? n : fallback;
}

export function parseEmailDelivery(raw: string | undefined, nodeEnv: string): 'queue' | 'sync' {
  const v = raw?.trim().toLowerCase();
  if (v === 'queue' || v === 'sync') return v;
  if (v) throw new Error('EMAIL_DELIVERY must be "queue" or "sync"');
  return nodeEnv === 'test' ? 'sync' : 'queue';
}

export function parseMessageDispatch(raw: string | undefined, nodeEnv: string): 'queue' | 'sync' | 'none' {
  const v = raw?.trim().toLowerCase();
  if (v === 'queue' || v === 'sync' || v === 'none') return v;
  if (v) throw new Error('MESSAGE_DISPATCH must be "queue", "sync" or "none"');
  return nodeEnv === 'test' ? 'sync' : 'queue';
}

/** FIELD_ENCRYPTION_KEY → keyring; see AppConfig.fieldEncryption. */
export function loadFieldEncryption(raw: string | undefined, nodeEnv: string): FieldKeyring | null {
  if (isDevNodeEnv(nodeEnv) && isFieldKeyUnset(raw)) return null;
  try {
    return parseFieldKeyring(raw);
  } catch (err) {
    if (err instanceof FieldKeyError) {
      throw new Error(`Refusing to start: ${err.message}. Set FIELD_ENCRYPTION_KEY to \`openssl rand -base64 32\` (see .env.example)`);
    }
    throw err;
  }
}

export function parseQueueTransport(env: NodeJS.ProcessEnv, nodeEnv: string): AppConfig['queueTransport'] {
  const raw = env.QUEUE_TRANSPORT?.trim().toLowerCase();
  if (!raw) return env.VERCEL === '1' ? 'vercel' : 'bullmq';
  if (raw !== 'bullmq' && raw !== 'vercel' && raw !== 'inline') throw new Error('QUEUE_TRANSPORT must be "bullmq" or "vercel"');
  if (raw === 'inline' && nodeEnv !== 'test') throw new Error('QUEUE_TRANSPORT=inline is only allowed in tests');
  return raw;
}

export function loadCronSecret(raw: string | undefined, nodeEnv: string, transport: AppConfig['queueTransport']): string | null {
  const v = raw?.trim() || null;
  if (v && (v.length < 16 || WEAK_SECRETS.has(v))) throw new Error('CRON_SECRET must be at least 16 random characters (openssl rand -hex 32)');
  if (!v && transport === 'vercel' && !isDevNodeEnv(nodeEnv)) {
    throw new Error('Missing required environment variable CRON_SECRET: QUEUE_TRANSPORT=vercel runs the daily jobs from Vercel Cron (openssl rand -hex 32)');
  }
  return v;
}

const WEAK_SECRETS = new Set(['change-me', 'changeme', 'secret', 'password']);

/** Development/test default of INTERNAL_SSR_SECRET (the web app uses the same default). Refused in production. */
export const DEV_INTERNAL_SSR_SECRET = 'dev-internal-ssr-secret-not-for-production';

export function loadInternalSsrSecret(raw: string | undefined, nodeEnv: string): string {
  const v = raw?.trim();
  if (isDevNodeEnv(nodeEnv)) return v || DEV_INTERNAL_SSR_SECRET;
  if (!v || v === DEV_INTERNAL_SSR_SECRET || WEAK_SECRETS.has(v) || v.length < 32) {
    throw new Error('INTERNAL_SSR_SECRET must be set to at least 32 random characters in production (openssl rand -base64 32; the web app needs the same value)');
  }
  return v;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  // M2: no default. A missing NODE_ENV used to mean "development" (dev outbox on, file outbox allowed).
  const nodeEnv = requireNodeEnv(env);
  // Required: the owner/superuser URL would silently switch Row-Level Security off. APP_DATABASE_URL, or (Vercel +
  // Neon) DATABASE_URL with the repairos_app role and APP_DB_PASSWORD (resolveAppDatabaseUrl).
  const databaseUrl = resolveAppDatabaseUrl(env);
  if (!databaseUrl) throw new Error('Missing required environment variable APP_DATABASE_URL (or APP_DB_PASSWORD with DATABASE_URL; see .env.example)');
  const secret = required(env, 'BETTER_AUTH_SECRET');
  const queueTransport = parseQueueTransport(env, nodeEnv);
  if (nodeEnv !== 'test' && (WEAK_SECRETS.has(secret) || secret.length < 32)) {
    throw new Error('BETTER_AUTH_SECRET must be at least 32 characters and not a placeholder (openssl rand -base64 32)');
  }
  const appUrl = loadAppUrl(env.APP_URL, nodeEnv);
  const supportEmail = env.SUPPORT_EMAIL?.trim() || null;
  if (supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(supportEmail)) throw new Error('SUPPORT_EMAIL must be an email address');
  const warnings: string[] = [];
  if (!supportEmail && !isDevNodeEnv(nodeEnv)) {
    warnings.push('SUPPORT_EMAIL is not set: support and early-access requests are stored but not emailed');
  }
  if (env.IMPORT_OPEN_TICKETS?.trim() && !isDevNodeEnv(nodeEnv)) {
    warnings.push('IMPORT_OPEN_TICKETS is ignored outside development/test: use the import.openTickets flag (pnpm flags:set)');
  }
  const config: AppConfig = {
    nodeEnv,
    staging: isStagingEnv(env),
    port: Number(env.PORT ?? 4000),
    appUrl,
    databaseUrl,
    databasePool: poolSettingsFromEnv(env),
    authSecret: secret,
    authRateLimitMax: Number(env.AUTH_RATE_LIMIT_MAX ?? 10),
    signInPerAccount: {
      max: positiveInt(env.SIGN_IN_ACCOUNT_MAX, 20),
      windowSeconds: positiveInt(env.SIGN_IN_ACCOUNT_WINDOW_SECONDS, 900),
    },
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    logLevel: env.LOG_LEVEL ?? 'info',
    slowQueryMs: Math.max(0, Number(env.SLOW_QUERY_MS ?? 200) || 0),
    version: readVersion(),
    email: loadEmailConfig(env),
    emailDelivery: parseEmailDelivery(env.EMAIL_DELIVERY, nodeEnv),
    redisUrl: env.REDIS_URL ?? 'redis://localhost:6379',
    shopOwnedLimit: positiveInt(env.SHOP_OWNED_LIMIT, 10),
    shopCreatePerHour: positiveInt(env.SHOP_CREATE_PER_HOUR, 5),
    invitePreviewRateLimit: positiveInt(env.INVITE_PREVIEW_RATE_LIMIT, 30),
    passwordResetPerEmailHour: positiveInt(env.PASSWORD_RESET_PER_EMAIL_HOUR, 5),
    devOutbox: env.DEV_OUTBOX?.trim() === '1',
    fieldEncryption: loadFieldEncryption(env.FIELD_ENCRYPTION_KEY, nodeEnv),
    notify: loadNotifyConfig({ ...env, NODE_ENV: nodeEnv }),
    billing: loadBillingConfig({ ...env, NODE_ENV: nodeEnv }),
    messaging: loadMessagingConfig({ ...env, NODE_ENV: nodeEnv }),
    messageDispatch: parseMessageDispatch(env.MESSAGE_DISPATCH, nodeEnv),
    rateLimitPrefix: env.RATE_LIMIT_PREFIX?.trim() || 'rl',
    storage: loadApiStorageConfig(env, appUrl),
    uploadRateLimit: { max: positiveInt(env.UPLOAD_RATE_LIMIT_MAX, UPLOAD_RATE_LIMIT.max), windowSeconds: UPLOAD_RATE_LIMIT.windowSeconds },
    internalSsrSecret: loadInternalSsrSecret(env.INTERNAL_SSR_SECRET, nodeEnv),
    webhookRateLimitPerMinute: positiveInt(env.WEBHOOK_RATE_LIMIT_MAX, 600),
    queueTransport,
    cronSecret: loadCronSecret(env.CRON_SECRET, nodeEnv, queueTransport),
    signupMode: parseSignupMode(env.SIGNUP_MODE, nodeEnv, isStagingEnv(env)),
    supportEmail,
    flags: { forceOff: parseFlagList(env.FLAGS_FORCE_OFF), forceOn: parseFlagList(env.FLAGS_FORCE_ON) },
    gitSha: (env.VERCEL_GIT_COMMIT_SHA ?? env.GIT_SHA)?.trim().slice(0, 40) || null,
    warnings,
    importOpenTickets: isDevNodeEnv(nodeEnv) && parseFlag(env.IMPORT_OPEN_TICKETS, true),
    importWorker: queueTransport === 'bullmq' && parseFlag(env.IMPORT_WORKER, nodeEnv !== 'test'),
  };
  // Review fix 1: one source of truth for the billing provider (the notification engine reads notify.billingProvider).
  config.notify.billingProvider = config.billing.provider;
  return config;
}

/**
 * SEC-16: production needs an explicit https APP_URL (cookie `Secure` flag, links in emails, the trusted origin).
 * Development/test default to http://localhost:3000.
 */
export function loadAppUrl(raw: string | undefined, nodeEnv: string): string {
  const v = raw?.trim().replace(/\/$/, '');
  if (isDevNodeEnv(nodeEnv)) return v || 'http://localhost:3000';
  if (!v) throw new Error('Missing required environment variable APP_URL (the https URL of the web app)');
  if (!/^https:\/\/[^/]+$/.test(v)) throw new Error('APP_URL must be an https:// origin in production (e.g. https://app.example.com)');
  return v;
}

/** G28: SIGNUP_MODE `code` | `open`; default `code` in production, `open` in development/test and on staging. */
export function parseSignupMode(raw: string | undefined, nodeEnv: string, staging: boolean): SignupMode {
  const v = raw?.trim().toLowerCase();
  if (v === 'code' || v === 'open') return v;
  if (v) throw new Error('SIGNUP_MODE must be "code" or "open"');
  return isDevNodeEnv(nodeEnv) || staging ? 'open' : 'code';
}

/** F23 / B9.2: strict BILLING_PROVIDER (required in production) and, for `stripe`, both Stripe keys. */
export function loadBillingConfig(env: Record<string, string | undefined>): AppConfig['billing'] {
  const parsed = parseBillingEnv(env, { requireExplicitInProduction: true });
  return { ...parsed, stripe: parsed.provider === 'stripe' ? assertStripeEnv(env) : null };
}

/** Path of the local-disk file route (contracts `STORAGE_PATHS.localFile`). */
export const LOCAL_FILES_ROUTE = '/api/files/local';

export function loadApiStorageConfig(env: NodeJS.ProcessEnv, appUrl: string): StorageConfig {
  const config = loadStorageConfig(env);
  if (config.local && !env.STORAGE_PUBLIC_BASE_URL?.trim()) config.local.publicBaseUrl = `${appUrl}${LOCAL_FILES_ROUTE}`;
  return config;
}
