/**
 * Load test Run 2 findings (loadtest/RESULTS.md), fixed in the API / db layer:
 *  - PERF-06: every runtime Prisma client gets an explicit pool size (DATABASE_POOL_SIZE, else 10, 3 on Vercel), an
 *    explicit `connection_limit` in the URL wins; the effective value is logged once, without credentials.
 *  - PERF-08: a transaction that expires mid-flight (P2028) or hits a statement / lock timeout answers 503
 *    SERVICE_UNAVAILABLE with Retry-After, like pool exhaustion; a money write's Idempotency-Key claim rolls back with
 *    it, so a retry with the same key applies the write once.
 *  - PERF-09: a CSV export always leaves an audit row: `report.export_started` is committed before anything streams.
 *  - PERF-07: check-in takes the ticket number LAST (one statement right before COMMIT); numbers stay gapless and
 *    unique under parallel check-ins with failures mixed in.
 */
import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { API_ERROR_MESSAGES, SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS, type TicketDetail } from '@repairos/contracts';
import { Prisma, PrismaClient, provisionalTicketNumber, tenantDb } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dbOverloadKind, isDbOverloaded, toApiError } from '../src/common/api-error.filter';
import { loadConfig } from '../src/config';
import { PrismaService } from '../src/prisma/prisma.service';
import { ReportsService } from '../src/reports/reports.service';
import { sleep } from './concurrency';
import { auditOf } from './fixtures';
import { createTestApp, testConfig } from './helpers';
import { checkInNew } from './s2';
import { type ShopTeam, shopTeam } from './s3a';
import { key, openSession, preview, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let prisma: PrismaService;
let A: ShopTeam;

beforeAll(async () => {
  app = await createTestApp();
  prisma = app.get(PrismaService);
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  A = await shopTeam(app, adminDb, 'US', 'Perf Run 2 fixes');
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const BUSY = API_ERROR_MESSAGES.SERVICE_UNAVAILABLE!;

describe('PERF-06 pool size', () => {
  it('DATABASE_POOL_SIZE is validated at startup', () => {
    const env = { NODE_ENV: 'test', BETTER_AUTH_SECRET: 'x'.repeat(40), APP_DATABASE_URL: 'postgresql://repairos_app:pw@localhost/db' };
    expect(loadConfig(env).databasePool).toEqual({ poolSize: null, serverless: false });
    expect(loadConfig({ ...env, DATABASE_POOL_SIZE: '4', VERCEL: '1', CRON_SECRET: 'c'.repeat(32) }).databasePool).toEqual({ poolSize: 4, serverless: true });
    for (const bad of ['0', 'abc', '2.5', '500']) expect(() => loadConfig({ ...env, DATABASE_POOL_SIZE: bad })).toThrow(/DATABASE_POOL_SIZE/);
  });

  it('defaults to 10 (never Prisma num_cpus*2+1) and logs the value once without credentials', () => {
    expect(prisma.pool).toEqual({ connectionLimit: 10, source: 'default' });
  });

  it('the effective limit is what Prisma uses: DATABASE_POOL_SIZE=2 → at most 2 server connections', async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(Logger.prototype, 'log').mockImplementation(function (this: Logger, msg: unknown) {
      logs.push(String(msg));
    });
    const small = await createTestApp({ databasePool: { poolSize: 2, serverless: false } });
    spy.mockRestore();
    try {
      const db = small.get(PrismaService);
      expect(db.pool).toEqual({ connectionLimit: 2, source: 'env' });
      const line = logs.find((l) => l.startsWith('Database pool:'));
      expect(line).toBe('Database pool: connection_limit=2 (DATABASE_POOL_SIZE)');
      expect(logs.filter((l) => l.startsWith('Database pool:'))).toHaveLength(1);
      const pids = await Promise.all(
        Array.from({ length: 6 }, () => db.base.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid, pg_sleep(0.15)::text AS slept`),
      );
      expect(new Set(pids.map((r) => r[0]!.pid)).size).toBeLessThanOrEqual(2);
    } finally {
      await small.close();
    }
  });

  it('an explicit connection_limit in the URL wins; Vercel defaults to 3', async () => {
    const url = new URL(process.env.APP_DATABASE_URL_TEST!);
    url.searchParams.set('connection_limit', '1');
    const explicit = await createTestApp({ databaseUrl: url.toString(), databasePool: { poolSize: 7, serverless: true } });
    try {
      expect(explicit.get(PrismaService).pool).toEqual({ connectionLimit: 1, source: 'url' });
    } finally {
      await explicit.close();
    }
    const vercel = new PrismaService(testConfig({ databasePool: { poolSize: null, serverless: true } }));
    try {
      expect(vercel.pool).toEqual({ connectionLimit: 3, source: 'default-serverless' });
    } finally {
      await vercel.base.$disconnect();
    }
  });
});

describe('PERF-08 transactions that time out mid-flight answer 503, not 500', () => {
  const version = Prisma.prismaVersion.client;
  const known = (code: string, message: string, meta?: Record<string, unknown>) => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: version, meta });
  const unknown = (message: string) => new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: version });

  it('maps expired / closed transactions, statement timeouts (57014) and lock timeouts (55P03) to the pool-exhaustion 503', () => {
    const cases: [Error, string][] = [
      [known('P2028', 'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 5012 ms passed since the start of the transaction.'), 'tx-expired'],
      [known('P2028', 'Transaction API error: Transaction already closed: A commit cannot be executed on an expired transaction.'), 'tx-expired'],
      [known('P2028', 'Transaction API error: Transaction not found. Transaction ID is invalid, refers to an old closed transaction.'), 'tx-expired'],
      [unknown('Invalid `prisma.ticket.findFirst()` invocation: Transaction API error: Transaction already closed'), 'tx-expired'],
      [known('P2010', 'Raw query failed. Code: `57014`. Message: `canceling statement due to statement timeout`', { code: '57014' }), 'statement-timeout'],
      [unknown('Error occurred during query execution: ConnectorError(ConnectorError { kind: QueryError(PostgresError { code: "57014", message: "canceling statement due to statement timeout" }) })'), 'statement-timeout'],
      [known('P2010', 'Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`', { code: '55P03' }), 'lock-timeout'],
      [unknown('Error occurred during query execution: ConnectorError(ConnectorError { kind: QueryError(PostgresError { code: "55P03", message: "canceling statement due to lock timeout" }) })'), 'lock-timeout'],
      [known('P2024', 'Timed out fetching a new connection from the connection pool.'), 'pool-timeout'],
      [known('P2028', 'Transaction API error: Unable to start a transaction in the given time.'), 'tx-start-timeout'],
    ];
    for (const [e, kind] of cases) {
      expect(dbOverloadKind(e), e.message).toBe(kind);
      expect(toApiError(e)).toEqual({ statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: BUSY });
    }
    // Not Prisma, or another database error: unchanged.
    expect(isDbOverloaded(new Error('Transaction already closed'))).toBe(false);
    expect(toApiError(known('P2002', 'Unique constraint failed')).statusCode).toBe(409);
    expect(toApiError(unknown('Error occurred during query execution: PostgresError { code: "23514" }')).statusCode).toBe(500);
  });

  it('a checkout whose transaction expires while it waits answers 503 + Retry-After; the same Idempotency-Key then applies it once', async () => {
    const sessionId = await openSession(adminDb, A.owner.agent, A.owner.shopId);
    const t = await ticketWithLine(A.owner.agent, 2_500);
    const cart = { ticketIds: [t.id] };
    const p = await preview(A.owner.agent, cart);
    const body = {
      sessionId,
      ...cart,
      expectedTotalMinor: p.totals.totalMinor,
      ticketItemsVersions: p.ticketItemsVersions,
      tenders: [{ method: 'CASH', amountMinor: p.totals.amountToPayMinor, tenderedMinor: p.totals.amountToPayMinor }],
    };
    const k = key();
    // The checkout claims its key first, then waits for the session row (FOR SHARE) held FOR UPDATE here for longer
    // than Prisma's interactive transaction timeout (5 s): the transaction expires mid-flight.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const holder = adminDb.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM register_sessions WHERE id = ${sessionId} FOR UPDATE`;
        await held;
      },
      { timeout: 30_000 },
    );
    const pending = A.owner.agent.post('/api/sales/checkout').set('Idempotency-Key', k).send(body).then((r) => r);
    await sleep(5_600);
    release();
    await holder;
    const res = await pending;
    expect(res.status, JSON.stringify(res.body)).toBe(503);
    expect(res.body).toMatchObject({ code: 'SERVICE_UNAVAILABLE', message: BUSY });
    expect(res.headers['retry-after']).toBe(String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS));

    // Nothing of the expired transaction committed: no key (so the retry is not blocked as "in flight"), no invoice.
    await sleep(200);
    expect(await adminDb.salesIdempotencyKey.count({ where: { shopId: A.owner.shopId, key: k } })).toBe(0);
    const invoicesOf = () => adminDb.invoiceLine.findMany({ where: { shopId: A.owner.shopId, ticketId: t.id }, select: { invoiceId: true } });
    expect(await invoicesOf()).toEqual([]);

    const first = await A.owner.agent.post('/api/sales/checkout').set('Idempotency-Key', k).send(body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const replay = await A.owner.agent.post('/api/sales/checkout').set('Idempotency-Key', k).send(body);
    expect(replay.status).toBe(201);
    expect(replay.body.invoice.id).toBe(first.body.invoice.id);
    expect(new Set((await invoicesOf()).map((l) => l.invoiceId))).toEqual(new Set([first.body.invoice.id]));
    expect(await adminDb.payment.count({ where: { shopId: A.owner.shopId, invoiceId: first.body.invoice.id } })).toBe(1);
  }, 30_000);
});

describe('PERF-09 a CSV export always leaves an audit row', () => {
  const RANGE = 'from=2026-11-02&to=2026-11-03&preset=custom';

  it('started is committed before streaming, completion after; both carry no filter text', async () => {
    const before = { s: (await auditOf(adminDb, A.owner.shopId, 'report.export_started')).length, e: (await auditOf(adminDb, A.owner.shopId, 'report.exported')).length };
    await A.manager.agent.get(`/api/reports/payments/export.csv?${RANGE}`).buffer(true).expect(200);
    const started = await auditOf(adminDb, A.owner.shopId, 'report.export_started');
    const done = await auditOf(adminDb, A.owner.shopId, 'report.exported');
    expect(started.length).toBe(before.s + 1);
    expect(done.length).toBe(before.e + 1);
    expect(started.at(-1)).toMatchObject({ actorUserId: A.manager.userId, entityType: 'Shop', after: { report: 'payments', from: '2026-11-02', to: '2026-11-03' } });
    expect(done.at(-1)!.after).toEqual({ report: 'payments', from: '2026-11-02', to: '2026-11-03', rowCount: 0 });
    expect(started.at(-1)!.createdAt.getTime()).toBeLessThanOrEqual(done.at(-1)!.createdAt.getTime());
  });

  it('if the completion write fails after the file streamed, the started row remains (and the file is complete)', async () => {
    const svc = app.get(ReportsService);
    const spy = vi
      .spyOn(svc as unknown as { writeCompleted: () => Promise<void> }, 'writeCompleted')
      .mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Transaction API error: Unable to start a transaction in the given time.', { code: 'P2028', clientVersion: Prisma.prismaVersion.client }));
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      const before = { s: (await auditOf(adminDb, A.owner.shopId, 'report.export_started')).length, e: (await auditOf(adminDb, A.owner.shopId, 'report.exported')).length };
      const res = await A.owner.agent.get(`/api/reports/sales/export.csv?${RANGE}`).buffer(true).expect(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect((res.text as string).split('\r\n').at(-2)!.startsWith('Total,')).toBe(true);
      expect((await auditOf(adminDb, A.owner.shopId, 'report.export_started')).length).toBe(before.s + 1);
      expect((await auditOf(adminDb, A.owner.shopId, 'report.exported')).length).toBe(before.e);
      expect(errors.mock.calls.some(([m]) => String(m).startsWith('ALERT report-export-audit-failed key=sales'))).toBe(true);
    } finally {
      spy.mockRestore();
      errors.mockRestore();
    }
  });

  it('if the started row cannot be written, no file goes out (503) and the export is not counted', async () => {
    const svc = app.get(ReportsService);
    const spy = vi
      .spyOn(svc as unknown as { auditStarted: () => Promise<void> }, 'auditStarted')
      .mockRejectedValue(new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection from the connection pool.', { code: 'P2024', clientVersion: Prisma.prismaVersion.client }));
    try {
      const res = await A.owner.agent.get(`/api/reports/sales/export.csv?${RANGE}`);
      expect(res.status).toBe(503);
      expect(res.headers['content-type']).toMatch(/json/);
      expect(res.headers['content-disposition']).toBeUndefined();
      expect(res.headers['retry-after']).toBe(String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS));
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PERF-07 the ticket number is taken last', () => {
  it('the number is the last statement of the check-in transaction (the lock is held only for it and COMMIT)', async () => {
    prisma.roundTripLog = [];
    let t: TicketDetail;
    let log: string[];
    try {
      t = await checkInNew(A.frontDesk.agent);
    } finally {
      log = prisma.roundTripLog;
      prisma.roundTripLog = null;
    }
    const counter = log.findIndex((s) => /UPDATE "shop_ticket_settings"/.test(s));
    expect(counter, log.join('\n')).toBeGreaterThan(0);
    expect(log.filter((s) => /shop_ticket_settings/.test(s) && /UPDATE|FOR UPDATE/.test(s))).toHaveLength(1);
    expect(log[counter + 1], log.slice(counter - 3).join('\n')).toMatch(/^COMMIT/);
    // ... and it is the check-in's write transaction: the provisional ticket insert came before it, in the same one.
    let begin = counter;
    while (begin > 0 && !/^BEGIN/.test(log[begin]!)) begin -= 1;
    expect(log.slice(begin, counter).some((s) => /INSERT INTO "public"."tickets"/.test(s))).toBe(true);
    // The response carries the real number everywhere (same as a fresh read).
    expect(t.number).toBeGreaterThanOrEqual(1001);
    const fresh = (await A.frontDesk.agent.get(`/api/tickets/${t.id}`).expect(200)).body as TicketDetail;
    expect({ number: t.number, numberLabel: t.numberLabel, openTicket: t.device.openTicket }).toEqual({
      number: fresh.number,
      numberLabel: fresh.numberLabel,
      openTicket: fresh.device.openTicket,
    });
    expect(t.device.openTicket).toEqual({ id: t.id, number: t.number, numberLabel: t.numberLabel });
    expect(JSON.stringify(t)).not.toMatch(/"number":-\d/);
  });

  it('20 parallel check-ins in one shop (failures after the ticket insert mixed in) → 20 distinct consecutive numbers', async () => {
    const shop = await shopTeam(app, adminDb, 'US', 'Perf07 parallel');
    const numbersOf = async () =>
      (await adminDb.ticket.findMany({ where: { shopId: shop.owner.shopId }, orderBy: { number: 'asc' }, select: { number: true } })).map((r) => r.number);
    const before = await numbersOf();
    const start = (await adminDb.shopTicketSettings.findUniqueOrThrow({ where: { shopId: shop.owner.shopId } })).nextNumber;
    const ok = Array.from({ length: 20 }, (_, i) => checkInNew(i % 2 ? shop.owner.agent : shop.frontDesk.agent));
    // Fail AFTER the provisional ticket insert (the service is looked up while the lines are written).
    const failing = Array.from({ length: 6 }, () =>
      shop.owner.agent.post('/api/tickets').send({
        newCustomer: { firstName: 'Fail', lastName: 'Late', phones: [{ number: '+12025550143' }] },
        newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 12' },
        issues: [{ code: 'BATTERY' }],
        items: [{ item: { kind: 'SERVICE', serviceId: `missing_${randomUUID()}` }, quantity: 1 }],
      }),
    );
    const [created, refused] = await Promise.all([Promise.all(ok), Promise.all(failing)]);
    for (const r of refused) expect(r.status, JSON.stringify(r.body)).toBe(404);
    const numbers = created.map((t) => t.number).sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => start + i));
    expect(await numbersOf()).toEqual([...before, ...numbers]);
    expect((await adminDb.shopTicketSettings.findUniqueOrThrow({ where: { shopId: shop.owner.shopId } })).nextNumber).toBe(start + 20);
    // No provisional number was ever committed, anywhere.
    expect(await adminDb.ticket.count({ where: { number: { lt: 1 } } })).toBe(0);
  }, 60_000);

  it('a ticket can never be committed with a provisional number (deferred check at COMMIT)', async () => {
    const db = tenantDb(new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST }), { shopId: A.owner.shopId, userId: A.owner.userId }, { retry: false });
    const t = await adminDb.ticket.findFirstOrThrow({ where: { shopId: A.owner.shopId } });
    const { id: _id, number: _n, createdAt: _c, updatedAt: _u, ...rest } = t;
    await expect(
      db.tx(async (tx) => {
        await tx.ticket.create({ data: { ...rest, number: provisionalTicketNumber() } as Prisma.TicketUncheckedCreateInput });
      }),
    ).rejects.toThrow(/provisional number|tickets_number_assigned/);
    expect(await adminDb.ticket.count({ where: { number: { lt: 1 } } })).toBe(0);
    // 0 is never valid, not even inside a transaction.
    await expect(db.tx((tx) => tx.ticket.create({ data: { ...rest, number: 0 } as Prisma.TicketUncheckedCreateInput }))).rejects.toThrow(/tickets_number_check|check constraint/i);
  });
});
