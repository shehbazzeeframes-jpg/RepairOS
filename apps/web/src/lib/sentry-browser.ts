/**
 * Browser error reporting (story §6.3 PB3), signed-in app pages only (never /s, /u, print-only public or marketing
 * pages: `<Telemetry>` is mounted by the (app) layout). Off unless NEXT_PUBLIC_SENTRY_DSN was set at build time; the
 * SDK is loaded lazily. No session replay, no default PII, strict data collection, every event scrubbed
 * (`@repairos/observability`), user = id only, shop and role as tags.
 */
import { SENTRY_IGNORE_ERRORS, STRICT_DATA_COLLECTION, scrubBreadcrumb, scrubEvent, scrubSpan } from '@repairos/observability';

const DSN = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim() || '';

interface SentryLike {
  setUser(u: { id: string } | null): void;
  setTag(k: string, v: string): void;
}

let loading: Promise<SentryLike | null> | null = null;

export function browserSentryOptions(dsn: string) {
  return {
    dsn,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT?.trim() || 'production',
    release: process.env.NEXT_PUBLIC_SENTRY_RELEASE?.trim() || undefined,
    dataCollection: STRICT_DATA_COLLECTION,
    // Traces from browsers stay off (quota, and URLs in spans); server traces cover latency.
    tracesSampleRate: 0,
    maxBreadcrumbs: 30,
    ignoreErrors: SENTRY_IGNORE_ERRORS,
    denyUrls: [/^chrome-extension:\/\//, /^moz-extension:\/\//, /^safari-(web-)?extension:\/\//],
    beforeSend: <T extends object>(e: T) => scrubEvent(e),
    beforeSendSpan: <T extends object>(s: T) => scrubSpan(s),
    beforeBreadcrumb: <T extends object>(b: T) => scrubBreadcrumb(b),
  };
}

export async function startBrowserSentry(ctx: { userId: string; shopId: string; role: string | null }): Promise<void> {
  if (!DSN || typeof window === 'undefined') return;
  loading ??= import('@sentry/browser')
    .then((Sentry) => {
      Sentry.init({
        ...(browserSentryOptions(DSN) as unknown as Parameters<typeof Sentry.init>[0]),
        // Default integrations minus anything that records the page (no Replay is ever added).
        integrations: (defaults) => defaults.filter((i) => !/Replay|Feedback/i.test(i.name)),
      });
      return Sentry as unknown as SentryLike;
    })
    .catch(() => null);
  const s = await loading;
  if (!s) return;
  s.setUser({ id: ctx.userId });
  s.setTag('shopId', ctx.shopId);
  if (ctx.role) s.setTag('role', ctx.role);
}
