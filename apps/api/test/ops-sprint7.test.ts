/**
 * Sprint 7 devops: API security headers (S8, SEC-05), query values out of the request log (SEC-08), health additions
 * (PB5.1, SEC-18), cron secret compare (SEC-20) and the hourly cron route (BF5), Sentry capture with scrubbing (PB3).
 */
import { Writable } from 'node:stream';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { HealthResponse } from '@repairos/contracts';
import { CRON_HEARTBEAT_KEY } from '@repairos/observability';
import { initNodeSentry, resetNodeSentryForTests } from '@repairos/observability/node';
import { createTransport } from '@sentry/node';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../src/app.factory';
import { ApiErrorFilter } from '../src/common/api-error.filter';
import { isCronAuthorized } from '../src/jobs/cron.controller';
import { ownerWithShop } from './fixtures';
import { createTestApp, testConfig } from './helpers';

const CRON_SECRET = 'c'.repeat(64);
const INTERNAL = 'ops-test-internal-secret-0123456789abcdef';

let app: NestExpressApplication;
let redis: Redis;
const logLines: string[] = [];

beforeAll(async () => {
  const sink = new Writable({
    write(chunk: Buffer, _enc, done) {
      logLines.push(chunk.toString('utf8'));
      done();
    },
  });
  app = await createTestApp({ cronSecret: CRON_SECRET, internalSsrSecret: INTERNAL, logLevel: 'info' }, { logDestination: sink });
  redis = new Redis(testConfig().redisUrl);
});
afterAll(async () => {
  await redis?.quit();
  await app?.close();
});

describe('API security headers (S8, SEC-05)', () => {
  it('JSON responses: sandboxed CSP, DENY framing, nosniff, no-referrer, Permissions-Policy; no HSTS outside production', async () => {
    const res = await request(app.getHttpServer()).get('/api/health');
    expect(res.headers['content-security-policy']).toBe("default-src 'none';frame-ancestors 'none';base-uri 'none';form-action 'none';sandbox");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['permissions-policy']).toBe('camera=(self), microphone=(), geolocation=(), payment=()');
    expect(res.headers['strict-transport-security']).toBeUndefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('CORS: only APP_URL with credentials; another origin gets no allow-origin', async () => {
    const ok = await request(app.getHttpServer()).options('/api/me').set('Origin', 'http://localhost:3000').set('Access-Control-Request-Method', 'POST');
    expect(ok.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(ok.headers['access-control-allow-credentials']).toBe('true');
    const evil = await request(app.getHttpServer()).options('/api/me').set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).not.toBe('https://evil.example');
  });
});

describe('SEC-08: query-string values never reach the request log', () => {
  it('customer search terms and phone lookups are logged as [REDACTED] (keys kept)', async () => {
    const owner = await ownerWithShop(app);
    logLines.length = 0;
    await owner.agent.get('/api/customers?q=Quartermain').expect(200);
    await owner.agent.get(`/api/search?q=${encodeURIComponent('+12125550199')}`);
    const log = logLines.join('');
    expect(log).toContain('/api/customers?q=[REDACTED]');
    expect(log).not.toContain('Quartermain');
    expect(log).not.toContain('2125550199');
  });
});

describe('GET /api/health (PB5.1, SEC-18)', () => {
  it('public: status, db, redis, cron; no version; no-store', async () => {
    await redis.del(CRON_HEARTBEAT_KEY);
    const res = await request(app.getHttpServer()).get('/api/health').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(HealthResponse.parse(res.body)).toEqual({ status: 'ok', db: 'up', redis: 'up', cron: 'unknown' });
  });

  it('version only for internal callers (SSR secret or cron bearer)', async () => {
    const a = await request(app.getHttpServer()).get('/api/health').set('X-RepairOS-Internal', INTERNAL).expect(200);
    expect(a.body.version).toEqual(expect.any(String));
    const b = await request(app.getHttpServer()).get('/api/health').set('Authorization', `Bearer ${CRON_SECRET}`).expect(200);
    expect(b.body.version).toEqual(expect.any(String));
    const c = await request(app.getHttpServer()).get('/api/health').set('X-RepairOS-Internal', 'wrong').expect(200);
    expect(c.body.version).toBeUndefined();
  });

  it('cron: ok after a recent heartbeat, stale after 26 h', async () => {
    await redis.set(CRON_HEARTBEAT_KEY, new Date(Date.now() - 60_000).toISOString(), 'EX', 600);
    expect((await request(app.getHttpServer()).get('/api/health')).body.cron).toBe('ok');
    await redis.set(CRON_HEARTBEAT_KEY, new Date(Date.now() - 27 * 3600_000).toISOString(), 'EX', 600);
    const stale = await request(app.getHttpServer()).get('/api/health');
    expect(stale.status).toBe(200); // a missed nightly run is reported, not an outage
    expect(stale.body).toMatchObject({ status: 'ok', cron: 'stale' });
    await redis.del(CRON_HEARTBEAT_KEY);
  });

  it('Redis down → 503 degraded', async () => {
    const down = await createTestApp({ redisUrl: 'redis://127.0.0.1:1/0' });
    try {
      const res = await request(down.getHttpServer()).get('/api/health');
      expect(res.status).toBe(503);
      expect(res.body).toMatchObject({ status: 'degraded', db: 'up', redis: 'down', cron: 'unknown' });
    } finally {
      await down.close();
    }
  });
});

describe('cron routes (SEC-20, BF5)', () => {
  it('isCronAuthorized: hash-compare, any length', () => {
    expect(isCronAuthorized(`Bearer ${CRON_SECRET}`, CRON_SECRET)).toBe(true);
    expect(isCronAuthorized('Bearer short', CRON_SECRET)).toBe(false);
    expect(isCronAuthorized(`Bearer ${CRON_SECRET}x`, CRON_SECRET)).toBe(false);
    expect(isCronAuthorized(CRON_SECRET, CRON_SECRET)).toBe(false);
    expect(isCronAuthorized(`Bearer ${CRON_SECRET}`, null)).toBe(false);
  });

  it('GET /api/cron/hourly: 401 without the bearer, runs the hourly digest + tick with it', async () => {
    await request(app.getHttpServer()).get('/api/cron/hourly').expect(401);
    await request(app.getHttpServer()).get('/api/cron/hourly').set('Authorization', 'Bearer nope').expect(401);
    const res = await request(app.getHttpServer()).get('/api/cron/hourly').set('Authorization', `Bearer ${CRON_SECRET}`).expect(200);
    expect(res.body).toMatchObject({ ok: true, results: { lowStockDigest: expect.any(Number), notifyTick: expect.any(Number) } });
  });

  it('without CRON_SECRET the cron routes are a 404', async () => {
    const plain = await createTestApp({ cronSecret: null });
    try {
      await request(plain.getHttpServer()).get('/api/cron/hourly').set('Authorization', `Bearer ${CRON_SECRET}`).expect(404);
    } finally {
      await plain.close();
    }
  });
});

describe('Sentry capture (PB3, mock transport)', () => {
  it('5xx from the error filter and ALERT log lines reach Sentry scrubbed, with request id and ids only', async () => {
    const bodies: string[] = [];
    const transport = (options: Parameters<typeof createTransport>[0]) =>
      createTransport(options, async (req) => {
        bodies.push(typeof req.body === 'string' ? req.body : new TextDecoder().decode(req.body));
        return { statusCode: 200 };
      });
    const obs = initNodeSentry({
      service: 'api',
      config: { dsn: 'https://k@o1.ingest.sentry.io/1', environment: 'test', release: 'abc123', tracesSampleRate: 0 },
      transport,
      defaultIntegrations: false,
    });
    try {
      const sent: { status?: number; body?: unknown } = {};
      const res = {
        headersSent: false,
        getHeader: (h: string) => (h === 'x-request-id' ? 'req-sentry-1' : undefined),
        status(code: number) {
          sent.status = code;
          return this;
        },
        json(body: unknown) {
          sent.body = body;
          return this;
        },
      };
      const req = { method: 'POST', url: '/api/tickets', auth: { user: { id: 'user_1', email: 'owner@shop.test' }, activeShop: { shopId: 'shop_1', role: 'OWNER' } } };
      const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) };
      new ApiErrorFilter().catch(new Error('SMS to +447700900123 for jane@example.com failed, passcode: 2468'), host as never);
      expect(sent).toMatchObject({ status: 500, body: { code: 'INTERNAL', requestId: 'req-sentry-1' } });

      const logger = createLogger(testConfig({ logLevel: 'info' }), new Writable({ write: (_c, _e, d) => d() }));
      logger.warn('ALERT rate-limit-fail-open name=auth-sign-in email=jane@example.com');
      await obs.flush(2000);

      const all = bodies.join('\n');
      expect(all).toContain('req-sentry-1');
      expect(all).toContain('shop_1');
      expect(all).toContain('ALERT rate-limit-fail-open');
      for (const pii of ['+447700900123', '7700900123', 'jane@example.com', '2468', 'owner@shop.test']) expect(all).not.toContain(pii);
    } finally {
      await resetNodeSentryForTests();
    }
  });
});
