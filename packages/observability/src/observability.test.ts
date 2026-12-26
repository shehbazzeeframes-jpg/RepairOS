import { createTransport } from '@sentry/node';
import { afterEach, describe, expect, it } from 'vitest';
import { createAlertThrottle, cronHealth, cspReportUri, loadSentryConfig, parseDsn, scrubEvent, scrubText, scrubUrl } from './index';
import { initNodeSentry, observability, resetNodeSentryForTests } from './node';

const PHONE = '+1 (212) 555-0142';
const E164 = '+12125550142';
const EMAIL = 'jane.customer@example.com';
const TOKEN = 'Ab3_-xYz0123456789abcd';

describe('scrubText / scrubUrl', () => {
  it('masks emails, phone numbers, IMEIs and secret values; keeps dates, ids and short numbers', () => {
    const out = scrubText(`Customer ${EMAIL} phone ${PHONE} / ${E164} imei 356938035643809 passcode: 4821 password=hunter22 at 2026-12-26T10:00:00.000Z ticket 1042 id ck9x2abc`);
    for (const pii of [EMAIL, PHONE, E164, '356938035643809', '4821', 'hunter22']) expect(out).not.toContain(pii);
    expect(out).toContain('2026-12-26T10:00:00.000Z');
    expect(out).toContain('ticket 1042');
    expect(out).toContain('ck9x2abc');
  });

  it('masks bearer tokens, JSON secrets and public/invite tokens', () => {
    expect(scrubText('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi');
    expect(scrubText('{"pin":"7319","x":1}')).not.toContain('7319');
    expect(scrubText(`GET https://app.test/s/${TOKEN}`)).toBe('GET https://app.test/s/[REDACTED]');
    expect(scrubText('/invite/secretinvite123')).toBe('/invite/[REDACTED]');
  });

  it('scrubUrl masks every query value (keys kept) and drops the fragment', () => {
    expect(scrubUrl('/api/customers?q=Quartermain&limit=20#x')).toBe('/api/customers?q=[REDACTED]&limit=[REDACTED]');
    expect(scrubUrl(`/s/${TOKEN}?v=s`)).toBe('/s/[REDACTED]?v=[REDACTED]');
    expect(scrubUrl('/tickets/abc')).toBe('/tickets/abc');
  });
});

describe('scrubEvent', () => {
  it('drops bodies, cookies, non-allow-listed headers and user fields other than id', () => {
    const e = scrubEvent({
      message: `failed for ${EMAIL}`,
      request: {
        url: `https://app.test/api/customers?q=${encodeURIComponent(PHONE)}`,
        method: 'GET',
        data: { firstName: 'Jane' },
        cookies: { session: 'x' },
        query_string: 'q=jane',
        headers: { cookie: 'a=b', 'user-agent': 'UA', 'x-request-id': 'req-1', referer: 'https://app.test/invite/abc' },
      },
      user: { id: 'u1', email: EMAIL, username: 'Jane', ip_address: '1.2.3.4' },
      breadcrumbs: [
        { category: 'console', message: `log ${EMAIL}` },
        { category: 'fetch', data: { url: '/api/search?q=Jane', status_code: 200 } },
      ],
      exception: { values: [{ type: 'Error', value: `bad phone ${PHONE}`, stacktrace: { frames: [{ filename: 'a.js', vars: { customer: 'Jane' } }] } }] },
      extra: { body: { email: EMAIL, note: `call ${E164}` } },
    });
    const json = JSON.stringify(e);
    for (const pii of [EMAIL, PHONE, E164, 'Jane', 'jane', 'session', 'a=b', '1.2.3.4', 'invite/abc']) expect(json).not.toContain(pii);
    expect(e.request).toEqual({ method: 'GET', url: 'https://app.test/api/customers?q=[REDACTED]', headers: { 'user-agent': 'UA', 'x-request-id': 'req-1' } });
    expect(e.user).toEqual({ id: 'u1' });
    expect(e.breadcrumbs).toHaveLength(1);
  });
});

describe('config helpers', () => {
  it('parses DSNs, derives the CSP report URI and the defaults', () => {
    const dsn = 'https://pubkey123@o42.ingest.de.sentry.io/4507';
    expect(parseDsn(dsn)).toMatchObject({ origin: 'https://o42.ingest.de.sentry.io', key: 'pubkey123', projectId: '4507' });
    expect(parseDsn('not a dsn')).toBeNull();
    expect(parseDsn('http://k@x/1')).toBeNull();
    expect(cspReportUri(dsn, { environment: 'staging' })).toBe('https://o42.ingest.de.sentry.io/api/4507/security/?sentry_key=pubkey123&sentry_environment=staging');
    expect(cspReportUri(undefined)).toBeNull();
    expect(loadSentryConfig({ NODE_ENV: 'production' })).toMatchObject({ dsn: null, environment: 'production', tracesSampleRate: 0.1 });
    expect(loadSentryConfig({ NODE_ENV: 'production', REPAIROS_ENV: 'staging', SENTRY_DSN: dsn, VERCEL_GIT_COMMIT_SHA: 'abc' })).toEqual({
      dsn,
      environment: 'staging',
      release: 'abc',
      tracesSampleRate: 0,
    });
  });

  it('cron health: ok within 26 h, stale after, unknown without a heartbeat', () => {
    const now = new Date('2026-12-26T12:00:00Z');
    expect(cronHealth('2026-12-26T03:17:00Z', now)).toBe('ok');
    expect(cronHealth('2026-12-25T09:59:00Z', now)).toBe('stale');
    expect(cronHealth(null, now)).toBe('unknown');
    expect(cronHealth('garbage', now)).toBe('unknown');
  });
});

describe('Node SDK with a mock transport (PB3.2 scrub test)', () => {
  afterEach(async () => resetNodeSentryForTests());

  it('is a no-op without a DSN', () => {
    const o = initNodeSentry({ service: 'api', config: { dsn: null, environment: 'test', release: undefined, tracesSampleRate: 0 } });
    expect(o.enabled).toBe(false);
    expect(observability().enabled).toBe(false);
  });

  it("an error with a customer's phone, email and passcode reaches the transport without them", async () => {
    const bodies: string[] = [];
    const transport = (options: Parameters<typeof createTransport>[0]) =>
      createTransport(options, async (req) => {
        bodies.push(typeof req.body === 'string' ? req.body : new TextDecoder().decode(req.body));
        return { statusCode: 200 };
      });
    const o = initNodeSentry({
      service: 'api',
      config: { dsn: 'https://k@o1.ingest.sentry.io/1', environment: 'test', release: 'sha1', tracesSampleRate: 0 },
      transport,
      defaultIntegrations: false,
    });
    expect(o.enabled).toBe(true);
    o.captureException(new Error(`Could not notify ${EMAIL} at ${E164}, passcode 5826`), { requestId: 'req-9', userId: 'u1', shopId: 's1', role: 'OWNER' });
    o.captureMessage(`ALERT support-email-failed to=${EMAIL}`);
    await o.flush(2000);
    const all = bodies.join('\n');
    expect(all).toContain('Could not notify');
    expect(all).toContain('req-9');
    expect(all).toContain('"release":"sha1"');
    for (const pii of [EMAIL, E164, '5826']) expect(all).not.toContain(pii);
  });
});

describe('alert throttle (load test: one Sentry event per alert kind per minute)', () => {
  it('admits a kind once per window and reports the suppressed count afterwards', () => {
    const t = createAlertThrottle(60_000);
    expect(t.admit('ALERT slow-query ms=812 sql=BEGIN', 0)).toBe('ALERT slow-query ms=812 sql=BEGIN');
    expect(t.admit('ALERT slow-query ms=905 sql=BEGIN', 1_000)).toBeNull();
    expect(t.admit('ALERT slow-query ms=950 sql=BEGIN', 2_000)).toBeNull();
    expect(t.admit('ALERT rate-limit fail-open', 3_000)).toBe('ALERT rate-limit fail-open');
    expect(t.admit('ALERT slow-query ms=700 sql=BEGIN', 61_000)).toBe('ALERT slow-query ms=700 sql=BEGIN (+2 similar in the last window)');
  });

  it('keeps memory bounded', () => {
    const t = createAlertThrottle(60_000, 3);
    for (const k of ['a', 'b', 'c', 'd']) t.admit(`ALERT ${k}`, 0);
    expect(t.admit('ALERT a', 1)).toBe('ALERT a'); // evicted, so admitted again
    expect(t.admit('ALERT d', 1)).toBeNull();
  });
});
