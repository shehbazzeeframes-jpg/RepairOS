/** Sentry settings from the environment (story §6.3). Every field is optional: no DSN = every helper is a no-op. */
export interface SentryConfig {
  dsn: string | null;
  environment: string;
  release: string | undefined;
  tracesSampleRate: number;
}

type Env = Record<string, string | undefined>;

const clean = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

/** A DSN must be an https URL with a public key and a numeric project id; anything else counts as unset. */
export function parseDsn(raw: string | undefined | null): { origin: string; host: string; key: string; projectId: string } | null {
  const v = raw?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    const projectId = u.pathname.replace(/^\/+|\/+$/g, '').split('/').pop() ?? '';
    if (u.protocol !== 'https:' || !u.username || !/^\d+$/.test(projectId)) return null;
    return { origin: u.origin, host: u.host, key: u.username, projectId };
  } catch {
    return null;
  }
}

export function sentryEnvironment(env: Env): string {
  return clean(env.SENTRY_ENVIRONMENT) ?? clean(env.REPAIROS_ENV) ?? (env.NODE_ENV === 'production' ? 'production' : (clean(env.NODE_ENV) ?? 'development'));
}

export function sentryRelease(env: Env): string | undefined {
  return clean(env.SENTRY_RELEASE) ?? clean(env.VERCEL_GIT_COMMIT_SHA) ?? clean(env.RAILWAY_GIT_COMMIT_SHA) ?? clean(env.GITHUB_SHA);
}

/**
 * `SENTRY_DSN` (server) or the given key; traces 10 % in production, 0 elsewhere unless SENTRY_TRACES_SAMPLE_RATE
 * says otherwise (0–1).
 */
export function loadSentryConfig(env: Env = process.env, dsnKey = 'SENTRY_DSN'): SentryConfig {
  const environment = sentryEnvironment(env);
  const rawRate = clean(env.SENTRY_TRACES_SAMPLE_RATE);
  const parsed = rawRate === undefined ? NaN : Number(rawRate);
  const tracesSampleRate = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : environment === 'production' ? 0.1 : 0;
  return { dsn: parseDsn(env[dsnKey]) ? env[dsnKey]!.trim() : null, environment, release: sentryRelease(env), tracesSampleRate };
}

/**
 * CSP violation reports go to Sentry's security endpoint (story S8.3), derived from the browser DSN. Null without one.
 */
export function cspReportUri(dsn: string | undefined | null, opts: { environment?: string; release?: string } = {}): string | null {
  const d = parseDsn(dsn);
  if (!d) return null;
  const q = new URLSearchParams({ sentry_key: d.key });
  if (opts.environment) q.set('sentry_environment', opts.environment);
  if (opts.release) q.set('sentry_release', opts.release);
  return `${d.origin}/api/${d.projectId}/security/?${q.toString()}`;
}
