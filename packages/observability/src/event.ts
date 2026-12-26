import { REDACTED, scrubDeep, scrubStrings, scrubText, scrubUrl } from './scrub';

/**
 * Structural subset of a Sentry event (browser and Node SDKs share it). Kept local so this module has no SDK import
 * and works in the browser bundle.
 */
export interface ScrubbableEvent {
  message?: string;
  transaction?: string;
  request?: {
    url?: string;
    method?: string;
    query_string?: unknown;
    data?: unknown;
    cookies?: unknown;
    headers?: Record<string, string>;
    env?: unknown;
  };
  exception?: { values?: Array<{ value?: string; type?: string; stacktrace?: { frames?: Array<Record<string, unknown>> } }> };
  breadcrumbs?: Breadcrumbish[];
  user?: Record<string, unknown>;
  tags?: Record<string, unknown>;
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  logentry?: { message?: string; params?: unknown[] };
  [key: string]: unknown;
}

export interface Breadcrumbish {
  message?: string;
  category?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/** The only request headers sent (PB3.2): user agent and our request id. */
const HEADER_ALLOW = new Set(['user-agent', 'x-request-id']);

/** User context = ids only (PB3.2): user id here; shop id and role travel as tags. */
const USER_ALLOW = new Set(['id']);

export function scrubBreadcrumb<T extends object>(input: T): T | null {
  const crumb = input as Breadcrumbish;
  // Console breadcrumbs repeat whatever was logged (possibly raw objects): dropped entirely.
  if (crumb.category === 'console') return null;
  const out: Breadcrumbish = { ...crumb };
  if (typeof out.message === 'string') out.message = scrubText(out.message);
  if (out.data) {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.data)) {
      if (typeof v === 'string' && (k === 'url' || k === 'from' || k === 'to')) data[k] = scrubUrl(v);
      else data[k] = scrubDeep(v);
    }
    out.data = data;
  }
  return out as T;
}

/**
 * Sentry `beforeSend` / `beforeSendTransaction`: no request bodies, cookies or headers outside the allow-list; URLs,
 * messages, exception values, breadcrumbs, tags and extra data scrubbed; user reduced to its id.
 */
export function scrubEvent<T extends object>(event: T): T {
  const out: ScrubbableEvent = { ...(event as ScrubbableEvent) };
  if (typeof out.message === 'string') out.message = scrubText(out.message);
  if (typeof out.transaction === 'string') out.transaction = scrubUrl(out.transaction);
  if (out.logentry) {
    out.logentry = {
      message: typeof out.logentry.message === 'string' ? scrubText(out.logentry.message) : undefined,
      params: Array.isArray(out.logentry.params) ? out.logentry.params.map(() => REDACTED) : undefined,
    };
  }
  if (out.request) {
    const r = out.request;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.headers ?? {})) if (HEADER_ALLOW.has(k.toLowerCase())) headers[k] = scrubText(String(v));
    out.request = {
      method: r.method,
      url: typeof r.url === 'string' ? scrubUrl(r.url) : undefined,
      headers,
    };
  }
  if (out.exception?.values) {
    out.exception = {
      ...out.exception,
      values: out.exception.values.map((v) => ({
        ...v,
        value: typeof v.value === 'string' ? scrubText(v.value) : v.value,
        stacktrace: v.stacktrace
          ? {
              ...v.stacktrace,
              // Local variables could hold anything (request bodies, customers): never sent.
              frames: v.stacktrace.frames?.map(({ vars: _vars, ...frame }) => frame),
            }
          : undefined,
      })),
    };
  }
  if (out.breadcrumbs) out.breadcrumbs = out.breadcrumbs.map((b) => scrubBreadcrumb(b)).filter((b): b is Breadcrumbish => b !== null);
  if (out.user) {
    const user: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(out.user)) if (USER_ALLOW.has(k)) user[k] = v;
    out.user = user;
  }
  if (out.tags) out.tags = scrubDeep(out.tags) as Record<string, unknown>;
  if (out.extra) out.extra = scrubDeep(out.extra) as Record<string, unknown>;
  // Contexts are SDK-made (runtime, os, trace): strings scrubbed, keys like "name" kept.
  if (out.contexts) out.contexts = scrubStrings(out.contexts) as Record<string, unknown>;
  return out as T;
}

/**
 * Sentry `beforeSendSpan` (traces): span names/descriptions are URLs or SQL ("GET /api/customers?q=…"), attributes
 * may hold full URLs; strings are scrubbed, ids and timings kept.
 */
export function scrubSpan<T extends object>(span: T): T {
  const out: Record<string, unknown> = { ...(span as Record<string, unknown>) };
  for (const k of ['description', 'name']) if (typeof out[k] === 'string') out[k] = scrubUrl(scrubText(out[k] as string));
  for (const k of ['data', 'attributes']) {
    const v = out[k];
    if (v && typeof v === 'object') {
      const attrs: Record<string, unknown> = {};
      for (const [ak, av] of Object.entries(v as Record<string, unknown>)) attrs[ak] = typeof av === 'string' ? scrubUrl(scrubText(av)) : av;
      out[k] = attrs;
    }
  }
  return out as T;
}

/** Browser-extension and network noise that would only burn the quota (§6.8). */
export const SENTRY_IGNORE_ERRORS: (string | RegExp)[] = [
  'ResizeObserver loop limit exceeded',
  'ResizeObserver loop completed with undelivered notifications',
  /^Non-Error promise rejection captured/,
  /chrome-extension:\/\//,
  /moz-extension:\/\//,
  /safari-(web-)?extension:\/\//,
  'Failed to fetch',
  'Load failed',
  'NetworkError when attempting to fetch resource.',
];

/**
 * Sentry v11 `dataCollection` (replaces `sendDefaultPii`): nothing about the user, no cookies, bodies, query values,
 * DB parameters, queue payloads or local variables; request headers limited to the allow-list. `scrubEvent` still
 * runs on everything as the second line of defence.
 */
export const STRICT_DATA_COLLECTION: {
  userInfo: boolean;
  cookies: boolean;
  httpHeaders: { request: { allow: string[] }; response: boolean };
  httpBodies: never[];
  urlQueryParams: boolean;
  graphQL: { document: boolean; variables: boolean };
  genAI: { inputs: boolean; outputs: boolean };
  mcp: { inputs: boolean; outputs: boolean };
  databaseQueryData: boolean;
  queues: boolean;
  stackFrameVariables: boolean;
} = {
  userInfo: false,
  cookies: false,
  httpHeaders: { request: { allow: ['user-agent', 'x-request-id'] }, response: false },
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};
