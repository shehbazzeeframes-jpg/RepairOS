import { request as httpRequest } from 'node:http';
import { expect, test } from '@playwright/test';
import { BASE } from './support/stack';
import { newShop, newUser } from './support/sprint7qa';

/**
 * Sprint 7 QA (real stack): SEC-04 origin check with odd path spellings (review S2). Raw node:http so the client never
 * normalises the path. Every request carries a valid session cookie and a foreign Origin, against the API directly
 * (API_URL) and through the web app's /api proxy.
 */

const API = process.env.REAL_API_URL ?? 'http://localhost:3740';
const EVIL = 'https://evil.example';

function raw(base: string, method: string, path: string, headers: Record<string, string>, body = '{}') {
  const u = new URL(base);
  return new Promise<{ status: number; body: string; location?: string }>((resolve, reject) => {
    const req = httpRequest(
      { host: u.hostname, port: u.port, method, path, headers: { 'content-length': Buffer.byteLength(body), ...headers } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, location: res.headers.location }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

const SPELLINGS = [
  '/api/customers',
  '/API/customers',
  '/Api/Customers',
  '//api/customers',
  '/api//customers',
  '/api/customers/',
  '/api/customers//',
  '/api/%63ustomers',
  '/api/%2563ustomers',
  '/%61pi/customers',
  '/api/customers?x=1',
  '/api/public/../customers',
  '/api/auth/../customers',
  '/api/public/%2e%2e/customers',
  '/api/public%2f..%2fcustomers',
  '/api/cron/../customers',
  '/api/webhooks/..%2fcustomers',
  '/api/me/sessions/revoke-others',
  '/API/ME/SESSIONS/REVOKE-OTHERS',
  '/api/support/requests',
  '/api/imports/customers/preview',
  '/api/me/2fa-prompt-dismiss',
];

test.describe('S7 origin check (SEC-04, review S2)', () => {
  let cookie = '';
  test.beforeAll(async () => {
    const { ctx } = await newUser('origin');
    await newShop(ctx, 'US');
    const state = await ctx.storageState();
    cookie = state.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  });

  for (const [label, base] of [
    ['API direct', API],
    ['web proxy', BASE],
  ] as const) {
    test(`ORG-01 foreign Origin POST with a session cookie is refused for every spelling (${label})`, async () => {
      const results: string[] = [];
      for (const p of SPELLINGS) {
        const r = await raw(base, 'POST', p, { origin: EVIL, cookie, 'content-type': 'application/json' });
        results.push(`${r.status} ${p}`);
        // 403 from the guard; a 404 from the proxy (path never reaches the API) is also safe. Never 2xx/4xx-from-handler.
        // Next answers `//api/…` with a 308 to the normalised path: the browser repeats the POST there with the same
        // foreign Origin, so the repeated request must be refused too.
        if (r.status === 308) {
          let next = r;
          for (let hop = 0; hop < 5 && next.status === 308; hop++) {
            next = await raw(base, 'POST', new URL(next.location!, base).pathname, { origin: EVIL, cookie, 'content-type': 'application/json' });
          }
          expect([403, 404], `${label} ${p} after redirects: ${next.status}`).toContain(next.status);
          continue;
        }
        expect([403, 404], `${label} ${p}: ${r.status} ${r.body.slice(0, 160)}`).toContain(r.status);
      }
      test.info().annotations.push({ type: 'results', description: results.join(' | ') });
    });

    test(`ORG-02 no Origin: cross-site Sec-Fetch-Site → 403; neither header but a cookie → 403 (${label})`, async () => {
      for (const p of ['/api/customers', '/API/customers', '/api/%63ustomers']) {
        const a = await raw(base, 'POST', p, { 'sec-fetch-site': 'cross-site', cookie, 'content-type': 'application/json' });
        expect([403, 404], `${label} ${p} cross-site`).toContain(a.status);
        const b = await raw(base, 'POST', p, { cookie, 'content-type': 'application/json' });
        expect([403, 404], `${label} ${p} no headers`).toContain(b.status);
      }
    });

    test(`ORG-03 Better Auth routes with a foreign Origin are refused (${label})`, async () => {
      for (const p of ['/api/auth/sign-out', '/API/AUTH/sign-out', '/api/auth/change-password', '/api/auth/two-factor/enable', '/api/auth/two-factor/disable', '/api/auth/%73ign-out']) {
        const r = await raw(base, 'POST', p, { origin: EVIL, cookie, 'content-type': 'application/json' }, JSON.stringify({ password: 'x', code: '123456', currentPassword: 'x', newPassword: 'Qa7-Another-Pass-99' }));
        expect([403, 404], `${label} ${p}: ${r.status} ${r.body.slice(0, 160)}`).toContain(r.status);
      }
    });
  }

  test('ORG-04 same-origin text/plain body → 415 (a cross-site form cannot send JSON)', async () => {
    const r = await raw(API, 'POST', '/api/me/2fa-prompt-dismiss', { origin: BASE, cookie, 'content-type': 'text/plain' }, 'hello');
    expect(r.status).toBe(415);
    const f = await raw(API, 'POST', '/api/customers', { origin: BASE, cookie, 'content-type': 'application/x-www-form-urlencoded' }, 'firstName=x');
    expect(f.status).toBe(415);
  });

  test('ORG-05 the session survives every refused request (sanity: the cookie works with the right Origin)', async () => {
    const r = await raw(API, 'POST', '/api/me/2fa-prompt-dismiss', { origin: BASE, cookie, 'content-type': 'application/json' });
    expect(r.status, r.body).toBe(204);
  });

  test('ORG-06 a foreign-Origin 2FA disable with wrong codes must not count towards the owner\'s lockout', async () => {
    test.fail(true, 'BUG-S7QA-01: the auth-front code check runs before Better Auth\'s origin check');
    const { ctx, email } = await newUser('org06');
    const { enrol2fa, newCtx, signIn, totp, wrongCode, json } = await import('./support/sprint7qa');
    const { secret } = await enrol2fa(ctx);
    const c = (await ctx.storageState()).cookies.map((k) => `${k.name}=${k.value}`).join('; ');
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await raw(API, 'POST', '/api/auth/two-factor/disable', { origin: EVIL, cookie: c, 'content-type': 'application/json' }, JSON.stringify({ password: 'x', code: wrongCode(secret) }));
      statuses.push(r.status);
    }
    test.info().annotations.push({ type: 'statuses', description: statuses.join(',') });
    const c2 = await newCtx();
    await signIn(c2, email);
    const v = await c2.post('/api/auth/two-factor/verify-totp', { headers: json, data: { code: totp(secret) } });
    expect(v.status(), 'owner locked out by cross-origin requests').toBe(200);
    expect(statuses.every((s) => s === 403), `foreign-origin disable answered ${statuses.join(',')}`).toBe(true);
  });
});
