/**
 * PERF-01 (Sprint 7 load test): per-request connection round trips on the hot paths.
 *
 * Every statement sent to Postgres is one network round trip (BEGIN, set_config and COMMIT included), and every
 * transaction holds one pool connection (through PgBouncer in transaction mode, one server connection) from BEGIN to
 * COMMIT. Before PERF-01 each scoped `db.client` call outside `tx()` was its own BEGIN / set_config / query / COMMIT
 * queued for a connection of its own, and the auth guard used three checkouts. The budgets below are the measured
 * values: they fail on any regression (a new standalone scoped call, an extra transaction or statement).
 *
 *   statements    = "work" statements (PrismaService.statementCount: no BEGIN/COMMIT/set_config)
 *   roundTrips    = every statement (PrismaService.roundTrips)
 *   transactions  = BEGINs (PrismaService.transactions) = pool checkouts for transactions
 *   standalone    = scoped operations outside tx() (PrismaService.standaloneOps): must be 0 on these routes
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TicketDetail } from '@repairos/contracts';
import { SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS } from '@repairos/contracts';
import { Prisma, PrismaClient } from '@repairos/db';
import type { Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isDbOverloaded, toApiError } from '../src/common/api-error.filter';
import { PrismaService } from '../src/prisma/prisma.service';
import { createTestApp } from './helpers';
import { checkInNew, signInOn, statuses } from './s2';
import { type ShopTeam, shopTeam } from './s3a';
import { key, openSession, preview, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let prisma: PrismaService;
let A: ShopTeam;
let sessionId: string;
let ticket: TicketDetail;

interface Usage {
  statements: number;
  roundTrips: number;
  transactions: number;
  standalone: number;
  log: string[];
  standaloneLog: string[];
}

/** Runs one request (nothing else runs in this process meanwhile) and returns what it cost. */
async function measure(run: () => Promise<Response>, status: number): Promise<Usage> {
  const before = { s: prisma.statementCount, r: prisma.roundTrips, t: prisma.transactions, o: prisma.standaloneOps };
  prisma.statementLog = [];
  prisma.standaloneLog = [];
  const res = await run();
  const usage: Usage = {
    statements: prisma.statementCount - before.s,
    roundTrips: prisma.roundTrips - before.r,
    transactions: prisma.transactions - before.t,
    standalone: prisma.standaloneOps - before.o,
    log: prisma.statementLog,
    standaloneLog: prisma.standaloneLog,
  };
  prisma.statementLog = null;
  prisma.standaloneLog = null;
  expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(status);
  if (process.env.DEBUG_STATEMENTS) {
    console.log(`${usage.statements} statements, ${usage.roundTrips} round trips, ${usage.transactions} tx, ${usage.standalone} standalone ${usage.standaloneLog.join(',')}\n${usage.log.join('\n')}`);
  }
  return usage;
}

function expectWithin(u: Usage, budget: { statements: number; roundTrips: number; transactions: number }) {
  expect(u.standaloneLog, 'scoped operations outside tx()').toEqual([]);
  expect(u.standalone).toBe(0);
  expect(u.transactions, 'transactions').toBeLessThanOrEqual(budget.transactions);
  expect(u.roundTrips, 'round trips').toBeLessThanOrEqual(budget.roundTrips);
  expect(u.statements, 'statements').toBeLessThanOrEqual(budget.statements);
}

beforeAll(async () => {
  app = await createTestApp();
  prisma = app.get(PrismaService);
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  A = await shopTeam(app, adminDb, 'US', 'Perf round trips');
  sessionId = await openSession(adminDb, A.owner.agent, A.owner.shopId);
  ticket = await ticketWithLine(A.owner.agent, 5_000, { ready: false });
  // Something in every dashboard block: a ticket waiting for pickup and one in the owner's queue.
  await ticketWithLine(A.owner.agent, 2_000);
  await A.owner.agent.post(`/api/tickets/${ticket.id}/assign`).send({ assigneeUserId: A.owner.userId, version: ticket.version });
  ticket = (await A.owner.agent.get(`/api/tickets/${ticket.id}`).expect(200)).body as TicketDetail;
  // Warm-up: the first request of a process opens connections and loads Better Auth's context.
  await A.owner.agent.get('/api/me').expect(200);
});

afterAll(async () => {
  await app.close();
  await adminDb.$disconnect();
});

describe('PERF-01 round trips per request', () => {
  it('auth/session lookup: one batch transaction (BEGIN, session + user, memberships, COMMIT)', async () => {
    // GET /api/ticket-statuses = the auth guard + one scoped transaction (set_config + 2 reads).
    // Before PERF-01: 3 checkouts for the guard alone (session, user, then a memberships transaction).
    const u = await measure(() => A.owner.agent.get('/api/ticket-statuses'), 200);
    expectWithin(u, { statements: 4, roundTrips: 9, transactions: 2 });
    // The fast path ran (not Better Auth's getSession, whose session read is a Prisma "public"."sessions" select).
    expect(u.log[0]).toMatch(/^SELECT s\."id", s\."userId", s\."expiresAt"/);
  });

  it('GET /api/me', async () => {
    // Before: 7 transactions + 3 statements outside any (33 round trips).
    const u = await measure(() => A.owner.agent.get('/api/me'), 200);
    expectWithin(u, { statements: 11, roundTrips: 16, transactions: 2 });
  });

  it('GET /api/dashboard (Owner, every block)', async () => {
    // Before: 29 statements, 37 round trips (BF3 target: at most 20 statements).
    const u = await measure(() => A.owner.agent.get('/api/dashboard'), 200);
    expectWithin(u, { statements: 20, roundTrips: 27, transactions: 2 });
  });

  it('GET /api/tickets/:id', async () => {
    // Before: 29 statements, 35 round trips.
    const u = await measure(() => A.owner.agent.get(`/api/tickets/${ticket.id}`), 200);
    expectWithin(u, { statements: 20, roundTrips: 25, transactions: 2 });
  });

  it('GET /api/tickets', async () => {
    // Before: 15 statements, 21 round trips (the page's rows were hydrated with 8 statements, now 1).
    const u = await measure(() => A.owner.agent.get('/api/tickets?view=open'), 200);
    expectWithin(u, { statements: 6, roundTrips: 11, transactions: 2 });
  });

  it('POST /api/tickets/:id/status', async () => {
    const st = await statuses(A.owner.agent);
    // Writes: auth + the read-only guard's billing snapshot (its own transaction) + the write transaction.
    const u = await measure(() => A.owner.agent.post(`/api/tickets/${ticket.id}/status`).send({ statusId: st['In repair']!.id }), 200);
    expectWithin(u, { statements: 29, roundTrips: 37, transactions: 3 });
  });

  it('POST /api/tickets (check-in)', async () => {
    const u = await measure(async () => {
      const t = checkInNew(A.owner.agent);
      // checkInNew throws on a non-201: wrap it so measure() still sees a response.
      return { status: 201, body: await t } as unknown as Response;
    }, 201);
    expectWithin(u, { statements: 36, roundTrips: 44, transactions: 3 });
  });

  it('POST /api/sales/checkout', async () => {
    const t = await ticketWithLine(A.owner.agent, 3_000);
    const cart = { ticketIds: [t.id] };
    const p = await preview(A.owner.agent, cart);
    const body = {
      sessionId,
      ...cart,
      expectedTotalMinor: p.totals.totalMinor,
      ticketItemsVersions: p.ticketItemsVersions,
      tenders: [{ method: 'CASH', amountMinor: p.totals.amountToPayMinor, tenderedMinor: p.totals.amountToPayMinor }],
    };
    const u = await measure(() => A.owner.agent.post('/api/sales/checkout').set('Idempotency-Key', key()).send(body), 201);
    expectWithin(u, { statements: 55, roundTrips: 63, transactions: 3 });
  });
});

describe('PERF-02 pool / transaction-start timeouts answer 503 SERVICE_UNAVAILABLE with Retry-After', () => {
  const known = (code: string, message: string) => new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client });

  it('maps P2024 and P2028 (cannot start / expired) to 503; other errors keep their mapping', () => {
    const poolTimeout = known('P2024', 'Timed out fetching a new connection from the connection pool. (Current connection pool timeout: 10, connection limit: 5)');
    const txStart = known('P2028', 'Transaction API error: Unable to start a transaction in the given time.');
    const txExpired = known('P2028', 'Transaction API error: Transaction already closed: A query cannot be executed on an expired transaction.');
    for (const e of [poolTimeout, txStart]) {
      expect(isDbOverloaded(e)).toBe(true);
      expect(toApiError(e)).toEqual({ statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: 'RepairOS is busy right now, so this may not have finished. Check, then try again in a few seconds.' });
      // Review N4: a handler may have committed one transaction before the one that timed out.
      expect(toApiError(e).message).not.toMatch(/nothing (was|has been) (done|changed|saved)/i);
    }
    // PERF-08: a transaction that expired mid-flight is overload too (test/perf-run2-fixes.test.ts).
    expect(isDbOverloaded(txExpired)).toBe(true);
    expect(toApiError(txExpired).statusCode).toBe(503);
    expect(isDbOverloaded(new Error('Unable to start a transaction in the given time'))).toBe(false);
    expect(toApiError(known('P2002', 'Unique constraint failed')).statusCode).toBe(409);
  });

  it('a request that cannot start its transaction (pool of 1, held) gets 503 + Retry-After, not 500', async () => {
    const url = new URL(process.env.APP_DATABASE_URL_TEST!);
    url.searchParams.set('connection_limit', '1');
    url.searchParams.set('pool_timeout', '1');
    const small = await createTestApp({ databaseUrl: url.toString() });
    try {
      const db = small.get(PrismaService);
      const agent = await signInOn(small, A.owner.email);
      await agent.get('/api/ticket-statuses').expect(200);
      // Hold the only connection in a transaction for longer than Prisma's transaction maxWait (2 s).
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const holder = db.base.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1`;
        await held;
      }, { timeout: 15_000 });
      const res = await agent.get('/api/ticket-statuses');
      release();
      await holder;
      expect(res.status, JSON.stringify(res.body)).toBe(503);
      expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
      expect(res.headers['retry-after']).toBe(String(SERVICE_UNAVAILABLE_RETRY_AFTER_SECONDS));
      // Once the connection is free again the same request works.
      await agent.get('/api/ticket-statuses').expect(200);
    } finally {
      await small.close();
    }
  });
});
