import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  applyPoolSize,
  assertAppRole,
  createPrismaClient,
  describePool,
  type PooledUrl,
  tenantDb,
  userTx,
  type MembershipStatus,
  type Prisma,
  type PrismaClient,
  type Role,
  type TenantContext,
  type TenantDb,
  type TxRetryInfo,
} from '@repairos/db';
import { CONFIG, type AppConfig } from '../config';

export interface MembershipRef {
  shopId: string;
  role: Role;
  status: MembershipStatus;
  createdAt: Date;
  deactivatedAt: Date | null;
}

/** A transaction start as Prisma logs it (interactive and batch transactions). */
const IS_BEGIN = /^\s*BEGIN\b/i;

/** BEGIN / COMMIT / ROLLBACK / SAVEPOINT and the per-transaction RLS context (`set_config`) are not "work" statements. */
const NOT_COUNTED = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|DEALLOCATE|SET\s|SELECT\s+set_config\()/i;

/** One line, at most 500 characters: what the slow-query alert logs. */
export function normaliseSql(sql: string): string {
  const one = sql.replace(/\s+/g, ' ').trim();
  return one.length > 500 ? `${one.slice(0, 500)}…` : one;
}

/**
 * Owns the Prisma connection (as repairos_app) and hands out scoped access.
 * Tenant data must be read/written through `forShop()`; `base` is only for auth tables
 * (users/sessions/...) and health checks.
 */
@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  readonly base: PrismaClient;
  private readonly logger = new Logger('Transactions');
  private readonly slowLogger = new Logger('SlowQuery');
  /**
   * Sprint 6 (P4.6): statements run by this process (transaction control and the RLS `set_config` excluded). Tests read
   * it before and after a request to enforce per-route statement budgets (requests in one test run one after another).
   */
  statementCount = 0;
  /** Tests: when set, the normalised text of every counted statement is appended (to see what a budget is made of). */
  statementLog: string[] | null = null;
  /**
   * PERF-01: every statement sent to Postgres, transaction control and `set_config` included (each is one network round
   * trip), and the transactions started (`BEGIN`: each holds one pool connection, through PgBouncer one server
   * connection). Tests use them for per-route budgets, like `statementCount`.
   */
  roundTrips = 0;
  transactions = 0;
  /** Tests: when set, every statement (transaction control included, first 160 characters) is appended (PERF-07). */
  roundTripLog: string[] | null = null;
  /**
   * PERF-01: scoped `db.client` operations that ran outside `tx()` (each one is its own BEGIN / set_config / query /
   * COMMIT with its own pool checkout). The hot paths must have none (`apps/api/test/perf-round-trips.test.ts`).
   */
  standaloneOps = 0;
  /** Tests: when set, `model.operation` of every standalone scoped operation is appended. */
  standaloneLog: string[] | null = null;

  /** PERF-06: the effective pool size of `base` and where it came from (logged once at startup). */
  readonly pool: Omit<PooledUrl, 'url'>;

  constructor(@Inject(CONFIG) config: AppConfig) {
    const slowMs = config.slowQueryMs;
    const pooled = applyPoolSize(config.databaseUrl, config.databasePool ?? { poolSize: null, serverless: false });
    this.pool = { connectionLimit: pooled.connectionLimit, source: pooled.source };
    this.base = createPrismaClient(pooled.url, {
      onQuery: (e) => {
        this.roundTrips += 1;
        this.roundTripLog?.push(normaliseSql(e.query).slice(0, 160));
        if (IS_BEGIN.test(e.query)) this.transactions += 1;
        if (!NOT_COUNTED.test(e.query)) {
          this.statementCount += 1;
          this.statementLog?.push(normaliseSql(e.query).slice(0, 160));
        }
        // P4.3: the normalised text only (Prisma sends parameters separately; they are never logged).
        if (slowMs > 0 && e.durationMs >= slowMs) this.slowLogger.warn(`ALERT slow-query ms=${e.durationMs} sql=${normaliseSql(e.query)}`);
      },
    });
  }

  /** Fails startup if the connection would bypass RLS (superuser, BYPASSRLS or table owner). */
  async onModuleInit(): Promise<void> {
    new Logger('Database').log(describePool(this.pool));
    await assertAppRole(this.base);
  }

  /**
   * Scoped access for one shop. Its `tx()` is retried (at most twice, with jitter) when Postgres aborts it with a
   * deadlock (40P01) or serialization failure (40001): every attempt is a fresh transaction, so the Idempotency-Key
   * row, ticket number and audit rows of a failed attempt roll back with it. Side effects outside the database go
   * after `tx()` returns or in `afterCommit` (@repairos/db), never inside `fn`.
   */
  /** `maxRetries`: fewer reruns for long transactions (the product CSV import: one retry, review S4-3). */
  forShop(ctx: TenantContext, opts: { maxRetries?: number } = {}): TenantDb {
    return tenantDb(this.base, ctx, {
      retry: { maxRetries: opts.maxRetries, onRetry: (info) => this.logTxRetry(ctx, info) },
      onStandalone: (op) => {
        this.standaloneOps += 1;
        this.standaloneLog?.push(`${op.model}.${op.operation}`);
      },
    });
  }

  private logTxRetry(ctx: TenantContext, info: TxRetryInfo): void {
    const what = info.sqlState === '40P01' ? 'deadlock' : info.sqlState === '40001' ? 'serialization failure' : 'rows changed before they were locked';
    this.logger.warn(
      `Transaction retry ${info.attempt}/${info.maxRetries} after ${what} (${info.sqlState}) shop=${ctx.shopId} user=${ctx.userId ?? '-'} in ${info.delayMs}ms`,
    );
  }

  forUser<T>(userId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return userTx(this.base, userId, fn);
  }

  /** All of a user's memberships (any status), oldest first. Callers decide what DEACTIVATED means. */
  async membershipsOf(userId: string): Promise<MembershipRef[]> {
    return this.forUser(userId, (tx) =>
      tx.membership.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { shopId: true, role: true, status: true, createdAt: true, deactivatedAt: true },
      }),
    );
  }

  /** The user's ACTIVE membership in a shop, or null (deactivated memberships never count: Risk #1). */
  async findActiveMembership(userId: string, shopId: string): Promise<{ shopId: string; role: Role } | null> {
    return this.forUser(userId, (tx) =>
      tx.membership.findFirst({
        where: { userId, shopId, status: 'ACTIVE' },
        select: { shopId: true, role: true },
      }),
    );
  }

  async onModuleDestroy(): Promise<void> {
    await this.base.$disconnect();
  }
}
