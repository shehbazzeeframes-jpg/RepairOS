/**
 * Shared k6 helpers for the RepairOS load test (story §2). Plain k6 JavaScript, no npm dependencies.
 *
 * Safety (G12): refuses to run unless LOADTEST_TARGET is localhost / a Docker host, or LOADTEST_I_KNOW=staging-smoke
 * is set (one low-rate staging smoke with the tech lead; never production).
 */
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { SharedArray } from 'k6/data';

export const TARGET = (__ENV.LOADTEST_TARGET || 'http://localhost:54080').replace(/\/$/, '');
export const WEB = (__ENV.LOADTEST_WEB || 'http://localhost:54081').replace(/\/$/, '');

const LOCAL = /^https?:\/\/(localhost|127\.0\.0\.1|lt-lb|lt-web|lt-api\d|host\.docker\.internal)(:\d+)?$/;
export function assertSafeTarget() {
  for (const t of [TARGET, WEB]) {
    if (!LOCAL.test(t) && __ENV.LOADTEST_I_KNOW !== 'staging-smoke') {
      fail(`Refusing to load-test ${t}: only the local Docker stack (story G12). See loadtest/README.md.`);
    }
  }
  if (__ENV.LOADTEST_I_KNOW === 'staging-smoke' && Number(__ENV.RATE || 0) > 5) fail('staging smoke is limited to 5 req/s');
}
assertSafeTarget();

const data = JSON.parse(open(__ENV.LOADTEST_FIXTURES || '/loadtest/.data/fixtures.json'));
export const ORIGIN = data.origin;
export const PASSWORD = data.password;
export const SHOPS = new SharedArray('shops', () => data.shops);

/** 5xx and transport errors (status 0 = timeout/refused): the story's error-rate measure. */
export const serverErrors = new Rate('server_errors');
/** 4xx that a scenario did not expect (a broken script or a real bug), reported, not part of the 0.1 % rule. */
export const unexpected4xx = new Counter('unexpected_4xx');
/** 409s (conflict after the API's own deadlock/serialisation retries gave up). */
export const conflicts = new Counter('conflicts_409');
export const writes = new Counter('writes');
/** The parts of server_errors: 503 (overload, with Retry-After since PERF-02), other 5xx, and status 0 (timeout/refused). */
export const http503 = new Counter('http_503');
export const http5xxOther = new Counter('http_5xx_other');
export const transportErrors = new Counter('transport_errors');

/** Adds one response to server_errors and to its part (http_503, http_5xx_other or transport_errors). */
export function countServerError(res, ep) {
  serverErrors.add(res.status === 0 || res.status >= 500);
  if (res.status === 503) http503.add(1, { ep });
  else if (res.status >= 500) http5xxOther.add(1, { ep, status: String(res.status) });
  else if (res.status === 0) transportErrors.add(1, { ep });
}

const extraTrend = new Trend('iteration_requests');

export function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

export function uuid() {
  // RFC 4122 v4 from Math.random (k6 has no crypto.randomUUID in all versions).
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Signs every shop owner in once (setup): returns cookies by shop index. */
export function signInAll() {
  const cookies = {};
  for (const s of SHOPS) {
    const res = http.post(`${TARGET}/api/auth/sign-in/email`, JSON.stringify({ email: s.email, password: PASSWORD }), {
      headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
      tags: { ep: 'signin' },
    });
    if (res.status !== 200) fail(`sign-in failed for ${s.email}: ${res.status} ${res.body}`);
    const jar = [];
    for (const [name, list] of Object.entries(res.cookies)) if (list.length) jar.push(`${name}=${list[0].value}`);
    cookies[s.index] = jar.join('; ');
  }
  return cookies;
}

/**
 * One API call. `ep` tags the endpoint class used by the thresholds (list, detail, search, dashboard, status,
 * checkin, checkout, report31, report366, export, print, write). `expect` = allowed statuses.
 */
export function api(ctx, method, path, body, ep, opts = {}) {
  const headers = { Origin: ORIGIN, Accept: 'application/json', Cookie: ctx.cookie, 'X-Shop-Id': ctx.shop.shopId };
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  const res = http.request(method, `${TARGET}${path}`, body === undefined || body === null ? null : JSON.stringify(body), {
    headers,
    tags: { ep, name: opts.name || `${method} ${ep}` },
    timeout: '20s',
  });
  ctx.requests += 1;
  const expected = opts.expect || [200, 201];
  countServerError(res, ep);
  // Only the API's "gave up after deadlock/serialisation retries" answer (code CONFLICT) counts; 409s like
  // ITEMS_VERSION_CHANGED or STALE_RECORD are optimistic-concurrency answers to two users editing the same thing.
  if (res.status === 409) {
    let code = '';
    try {
      code = res.json('code') || '';
    } catch {
      code = '';
    }
    if (code === 'CONFLICT') conflicts.add(1);
    if (__ENV.LOADTEST_DEBUG) console.warn(`409 ${code} on ${method} ${ep}`);
  }
  if (res.status >= 400 && res.status < 500 && !expected.includes(res.status)) {
    unexpected4xx.add(1, { ep, status: String(res.status) });
    if (__ENV.LOADTEST_DEBUG) console.warn(`${method} ${path} → ${res.status} ${String(res.body).slice(0, 200)}`);
  }
  if (method !== 'GET') writes.add(1);
  check(res, { [`${ep} ok`]: (r) => expected.includes(r.status) });
  return res;
}

export function json(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

export function done(ctx) {
  extraTrend.add(ctx.requests);
}

/** Shop-local "YYYY-MM-DD" n days ago (UTC is close enough for report ranges). */
export function dayOffset(n) {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

/** Pass criteria (story §2.3), as k6 thresholds: a failing measure makes `k6 run` exit non-zero. */
export function thresholds(profile) {
  const t = {
    server_errors: ['rate<0.001'],
    'http_req_duration{ep:list}': ['p(95)<300'],
    'http_req_duration{ep:detail}': ['p(95)<300'],
    'http_req_duration{ep:search}': ['p(95)<300'],
    'http_req_duration{ep:dashboard}': ['p(95)<300'],
    'http_req_duration{ep:status}': ['p(95)<300'],
    'http_req_duration{ep:checkin}': ['p(95)<400'],
    'http_req_duration{ep:checkout}': ['p(95)<400'],
    'http_req_duration{ep:report31}': ['p(95)<300'],
    'http_req_duration{ep:report366}': ['p(95)<1000'],
    // Retries giving up surface as 409 CONFLICT: the story allows none caused by retries.
    conflicts_409: ['count<1'],
  };
  if (profile === 'public-burst') t['http_req_duration{ep:public}'] = ['p(95)<200'];
  return t;
}

export function ctxFor(cookies) {
  const shop = pick(SHOPS);
  return { shop, cookie: cookies[shop.index], requests: 0 };
}

export function statusByName(shop, name) {
  return shop.statuses.find((s) => s.name === name);
}

export function openStatuses(shop) {
  return shop.statuses.filter((s) => s.category !== 'CLOSED');
}
