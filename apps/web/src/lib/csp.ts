/**
 * Content Security Policy for the public pages /s/* and /u/* (review M6). A fresh nonce per request; Next adds it to
 * its own scripts (it reads the nonce from the request's CSP header), and 'strict-dynamic' lets those load the rest.
 *
 * style-src keeps 'unsafe-inline': Astryx's `Theme` injects its theme rules in a runtime <style> element (no nonce
 * support) and its components set inline `style` attributes (layout tokens), which a nonce can't cover. Scripts,
 * where XSS matters, stay nonce-only.
 */

const origin = (raw: string | undefined): string | null => {
  const v = raw?.trim();
  if (!v) return null;
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
};

/**
 * Where signed photo and logo URLs point (same variables as `@repairos/storage`): STORAGE_PUBLIC_BASE_URL; for S3/R2
 * the endpoint and its virtual-hosted bucket host; AWS S3 without an endpoint, the bucket's AWS hosts. Local-disk
 * files are served through this app's own `/api` (covered by 'self').
 */
export function storageImgSources(env: Record<string, string | undefined> = process.env): string[] {
  const out = new Set<string>();
  const base = origin(env.STORAGE_PUBLIC_BASE_URL);
  if (base) out.add(base);
  const bucket = env.S3_BUCKET?.trim();
  const account = env.R2_ACCOUNT_ID?.trim();
  const endpoint = origin(env.S3_ENDPOINT) ?? (account ? `https://${account}.r2.cloudflarestorage.com` : null);
  if (endpoint) {
    out.add(endpoint);
    if (bucket && /^[a-z0-9.-]+$/.test(bucket)) {
      const u = new URL(endpoint);
      out.add(`${u.protocol}//${bucket}.${u.host}`);
    }
  } else if (env.STORAGE_PROVIDER?.trim().toLowerCase() === 's3' && bucket && /^[a-z0-9.-]+$/.test(bucket)) {
    const region = env.S3_REGION?.trim();
    out.add(`https://${bucket}.s3.amazonaws.com`);
    if (region && region !== 'auto' && /^[a-z0-9-]+$/.test(region)) out.add(`https://${bucket}.s3.${region}.amazonaws.com`);
  }
  return [...out];
}

export function publicCsp(nonce: string, opts: { dev?: boolean; imgSources?: string[] } = {}): string {
  const img = ["'self'", 'data:', ...(opts.imgSources ?? storageImgSources())].join(' ');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${img}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

/** 128 random bits, base64. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/* ------------------------------------------------------------------------------------------------------------------
 * Sprint 7 S8 / review SEC-05: a CSP on every page.
 *
 *  - `public`  /s/*, /u/*: `publicCsp` above, always enforced (Sprint 3, unchanged).
 *  - `app`     the staff app, auth pages, onboarding, print documents: per-request nonce + 'strict-dynamic'. These
 *              routes are rendered per request ((main)/layout.tsx calls `connection()`), so Next can put the nonce on
 *              its scripts.
 *  - `static`  prebuilt pages (marketing site, /help, /legal; tech lead U4: the proxy rewrites `/` and site pages to
 *              prebuilt variants). A prebuilt page can't carry a per-request nonce, and Next inlines its RSC payload in
 *              <script> tags, so scripts are `'self' 'unsafe-inline'` there. These pages render only repo content (no
 *              user or customer data, no API calls), have no analytics or Sentry, and still get object-src/base-uri/
 *              frame-ancestors/connect-src lock-down.
 *
 * Rollout (story G6): CSP_MODE=report-only (default) sends `Content-Security-Policy-Report-Only` with reports to
 * Sentry's security endpoint (sampled, CSP_REPORT_SAMPLE_RATE, default 0.1); CSP_MODE=enforce sends the enforcing
 * header. Public pages are enforced in both modes.
 * ---------------------------------------------------------------------------------------------------------------- */

export type CspMode = 'report-only' | 'enforce';
export type PageKind = 'public' | 'app' | 'static';

type Env = Record<string, string | undefined>;

export function cspMode(env: Env = process.env): CspMode {
  return env.CSP_MODE?.trim().toLowerCase() === 'enforce' ? 'enforce' : 'report-only';
}

/**
 * Embedded video players (U10, story S8.2): allowed on `/help/*` only, and frames load only after the user clicks
 * play. App pages send `frame-src 'none'` (QA OBS-2); their in-app video slots open the help article in a new tab.
 * The app's own print and email previews are `srcdoc` frames, which frame-src doesn't govern.
 */
export const VIDEO_FRAME_SOURCES = ['https://www.youtube-nocookie.com', 'https://player.vimeo.com'] as const;

/**
 * Prebuilt page paths (after the proxy's U4 rewrite). The site's route-group pages are added here as they ship;
 * anything not listed is treated as an app page (nonce policy), which is the safe default.
 */
export const STATIC_PAGE_PREFIXES = ['/help', '/legal', '/pricing', '/features', '/site', '/early-access'] as const;

export function pageKind(pathname: string): PageKind {
  if (/^\/[su]\//.test(pathname)) return 'public';
  if (STATIC_PAGE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return 'static';
  return 'app';
}

/** Origin of an https URL from the env, else null. */
const httpsOrigin = (raw: string | undefined): string | null => {
  const o = origin(raw);
  return o && o.startsWith('https://') ? o : null;
};

/** Sentry DSN → ingest origin (browser SDK) and the CSP report URL. */
export function sentryBrowserTargets(env: Env = process.env): { ingest: string | null; reportUri: string | null } {
  const dsn = env.NEXT_PUBLIC_SENTRY_DSN?.trim();
  if (!dsn) return { ingest: null, reportUri: null };
  try {
    const u = new URL(dsn);
    const projectId = u.pathname.replace(/^\/+|\/+$/g, '').split('/').pop() ?? '';
    if (u.protocol !== 'https:' || !u.username || !/^\d+$/.test(projectId)) return { ingest: null, reportUri: null };
    const q = new URLSearchParams({ sentry_key: u.username });
    const environment = env.NEXT_PUBLIC_SENTRY_ENVIRONMENT?.trim();
    if (environment) q.set('sentry_environment', environment);
    return { ingest: u.origin, reportUri: `${u.origin}/api/${projectId}/security/?${q.toString()}` };
  } catch {
    return { ingest: null, reportUri: null };
  }
}

/** PostHog API host(s) for connect-src (EU host by default when a key is set). */
export function posthogConnectSources(env: Env = process.env): string[] {
  if (!env.NEXT_PUBLIC_POSTHOG_KEY?.trim()) return [];
  const host = httpsOrigin(env.NEXT_PUBLIC_POSTHOG_HOST) ?? 'https://eu.i.posthog.com';
  return [host];
}

export function reportSampleRate(env: Env = process.env): number {
  const n = Number(env.CSP_REPORT_SAMPLE_RATE ?? '0.1');
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.1;
}

export interface PageCspOptions {
  dev?: boolean;
  imgSources?: string[];
  /** Extra connect-src origins (Sentry ingest, PostHog), app pages only. */
  connectSources?: string[];
  /** Adds report-uri (only on the sampled share of responses). */
  reportUri?: string | null;
}

/** The staff app's nonce policy (story S8.2). */
export function appCsp(nonce: string, opts: PageCspOptions = {}): string {
  const img = ["'self'", 'blob:', 'data:', ...(opts.imgSources ?? storageImgSources())].join(' ');
  const connect = ["'self'", ...(opts.connectSources ?? []), ...(opts.dev ? ['ws:'] : [])].join(' ');
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src ${img}`,
    "font-src 'self' data:",
    `connect-src ${connect}`,
    "frame-src 'none'",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    ...(opts.reportUri ? [`report-uri ${opts.reportUri}`] : []),
  ].join('; ');
}

/** Prebuilt pages (site, help, legal): no nonce possible; see the block comment above. */
export function staticCsp(opts: PageCspOptions & { videos?: boolean } = {}): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${opts.dev ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src 'self'${opts.dev ? ' ws:' : ''}`,
    opts.videos ? `frame-src ${VIDEO_FRAME_SOURCES.join(' ')}` : "frame-src 'none'",
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    ...(opts.reportUri ? [`report-uri ${opts.reportUri}`] : []),
  ].join('; ');
}

export interface PageSecurity {
  kind: PageKind;
  /** Header name sent to the browser. */
  header: 'Content-Security-Policy' | 'Content-Security-Policy-Report-Only';
  policy: string;
  /** Set for nonce policies: the request header Next reads the nonce from. */
  nonce: string | null;
}

/**
 * The CSP for one page response. `pathname` is the path that will be rendered (after any U4 rewrite).
 * `random` is injectable for tests (report sampling).
 */
/**
 * The public path a prebuilt site variant stands for (U4): `/site/in-us/help/x` → `/help/x`, `/site/out-uk` → `/`.
 * Other paths are returned unchanged.
 */
export function sitePagePath(pathname: string): string {
  const m = /^\/site\/(?:in|out)-(?:us|uk|pk)(\/.*)?$/.exec(pathname);
  return m ? (m[1] ?? '/') : pathname;
}

export function pageSecurity(pathname: string, env: Env = process.env, random: () => number = Math.random): PageSecurity {
  const kind = pageKind(pathname);
  const dev = env.NODE_ENV === 'development';
  const mode = cspMode(env);
  const header = kind === 'public' || mode === 'enforce' ? 'Content-Security-Policy' : 'Content-Security-Policy-Report-Only';
  const sentry = sentryBrowserTargets(env);
  const reportUri = sentry.reportUri && random() < reportSampleRate(env) ? sentry.reportUri : null;
  if (kind === 'public') {
    const nonce = newNonce();
    return { kind, header, policy: publicCsp(nonce, { dev }), nonce };
  }
  if (kind === 'static') {
    const page = sitePagePath(pathname);
    return { kind, header, policy: staticCsp({ dev, reportUri, videos: page === '/help' || page.startsWith('/help/') }), nonce: null };
  }
  const nonce = newNonce();
  const connectSources = [...(sentry.ingest ? [sentry.ingest] : []), ...posthogConnectSources(env)];
  return { kind, header, policy: appCsp(nonce, { dev, connectSources, reportUri }), nonce };
}
