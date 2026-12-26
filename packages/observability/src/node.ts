/**
 * Sentry for Node processes (API on Vercel Functions or `node dist/main.js`, the BullMQ worker, the web app's server).
 * `initNodeSentry` is idempotent per process and a no-op without a DSN, so development and tests need no account.
 * Everything that leaves goes through `scrubEvent` / `scrubBreadcrumb` (story §6.3 PB3.2).
 */
import * as Sentry from '@sentry/node';
import { loadSentryConfig, type SentryConfig } from './config';
import { SENTRY_IGNORE_ERRORS, STRICT_DATA_COLLECTION, scrubBreadcrumb, scrubEvent, scrubSpan } from './event';
import { scrubText } from './scrub';

export type Service = 'api' | 'worker' | 'web';

/** Request context attached to an event: ids only (no names or emails). */
export interface CaptureContext {
  requestId?: string;
  userId?: string;
  shopId?: string;
  role?: string;
  /** Extra low-cardinality tags (queue name, cron step…). */
  tags?: Record<string, string>;
}

export interface Observability {
  readonly enabled: boolean;
  captureException(err: unknown, ctx?: CaptureContext): void;
  /** `ALERT …` log lines and other operator messages. */
  captureMessage(message: string, level?: 'info' | 'warning' | 'error', ctx?: CaptureContext): void;
  flush(timeoutMs?: number): Promise<boolean>;
}

const NOOP: Observability = {
  enabled: false,
  captureException: () => undefined,
  captureMessage: () => undefined,
  flush: async () => true,
};

let current: Observability = NOOP;

/** The process-wide handle (a no-op until `initNodeSentry` ran with a DSN). */
export function observability(): Observability {
  return current;
}

export interface InitOptions {
  service: Service;
  config?: SentryConfig;
  /** Tests: a custom transport (Sentry `transport` option). */
  transport?: Sentry.NodeOptions['transport'];
  /** Tests: skip the OpenTelemetry/auto-instrumentation set-up. */
  defaultIntegrations?: false;
}

function apply(scope: Sentry.Scope, ctx: CaptureContext | undefined): void {
  if (!ctx) return;
  if (ctx.userId) scope.setUser({ id: ctx.userId });
  if (ctx.requestId) scope.setTag('requestId', ctx.requestId);
  if (ctx.shopId) scope.setTag('shopId', ctx.shopId);
  if (ctx.role) scope.setTag('role', ctx.role);
  for (const [k, v] of Object.entries(ctx.tags ?? {})) scope.setTag(k, v);
}

export function initNodeSentry(opts: InitOptions): Observability {
  if (current.enabled) return current;
  const config = opts.config ?? loadSentryConfig(process.env);
  if (!config.dsn) return NOOP;
  Sentry.init({
    dsn: config.dsn,
    environment: config.environment,
    release: config.release,
    dataCollection: STRICT_DATA_COLLECTION,
    tracesSampleRate: config.tracesSampleRate,
    maxBreadcrumbs: 30,
    ignoreErrors: SENTRY_IGNORE_ERRORS,
    initialScope: { tags: { service: opts.service } },
    beforeSend: (event) => scrubEvent(event),
    beforeSendSpan: (span) => scrubSpan(span),
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
    ...(opts.transport ? { transport: opts.transport } : {}),
    ...(opts.defaultIntegrations === false ? { defaultIntegrations: false } : {}),
  });
  current = {
    enabled: true,
    captureException(err, ctx) {
      try {
        Sentry.withScope((scope) => {
          apply(scope, ctx);
          Sentry.captureException(err);
        });
      } catch {
        // Never let reporting break the request.
      }
    },
    captureMessage(message, level = 'warning', ctx) {
      try {
        Sentry.withScope((scope) => {
          apply(scope, ctx);
          Sentry.captureMessage(scrubText(message), level);
        });
      } catch {
        // ignore
      }
    },
    flush: (timeoutMs = 2000) => Sentry.flush(timeoutMs),
  };
  return current;
}

/** Tests only: forget the handle and close the client. */
export async function resetNodeSentryForTests(): Promise<void> {
  current = NOOP;
  await Sentry.close(100).catch(() => undefined);
}
