/**
 * Sprint 7 §6.3: server-side errors of the web app (SSR, route handlers, the proxy) to Sentry, scrubbed by
 * `@repairos/observability`. A no-op without SENTRY_DSN on the web project. Only the route template
 * (`/tickets/[id]`) is attached, never the real URL.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { initNodeSentry } = await import('@repairos/observability/node');
  initNodeSentry({ service: 'web' });
}

export async function onRequestError(
  err: unknown,
  _request: unknown,
  context: { routePath?: string; routeType?: string; routerKind?: string },
) {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { observability } = await import('@repairos/observability/node');
  observability().captureException(err, { tags: { routePath: context.routePath ?? 'unknown', routeType: context.routeType ?? 'unknown' } });
}
