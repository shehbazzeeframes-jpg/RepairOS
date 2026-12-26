/**
 * Sprint 6 Part A: the twelve reports (story §1–§8) behind one service.
 * - JSON: `reports.view`; one READ ONLY REPEATABLE READ snapshot (`reportTx`, 10 s statement timeout, F12).
 * - CSV (§7, F14, F16, F17): `reports.export` (+ `reports.view`); 30 per user per hour (429 + Retry-After, G5); the
 *   row count is checked before streaming (422 EXPORT_TOO_LARGE above 100,000); streamed in a 30 s-per-statement
 *   snapshot; the file ALWAYS ends with the "Total" row, or with `CSV_TRUNCATION_MARKER` when it stops after the
 *   headers were sent (G4); one `report.exported` audit row per export (report, from, to, row count; no filter text),
 *   preceded by `report.export_started`, committed before anything streams (PERF-09).
 * - Cost columns (cost, COGS, gross profit, margin, value at cost) only with `inventory.view_cost`: the keys are left
 *   out of the JSON and the columns out of the CSV (not blank).
 * - A timeout answers 503 REPORT_TIMEOUT and logs `ALERT report-timeout key=…`.
 * Read-only shops (F20): every route here is a GET, so the read-only guard lets them through.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  checkReportRange,
  CSV_TOTAL_LABEL,
  CSV_TRUNCATION_MARKER,
  csvHeaderLine,
  csvRecordLine,
  EXPORT_MAX_ROWS,
  EXPORT_RATE_LIMIT,
  EXPORT_STATEMENT_TIMEOUT_MS,
  hasPermission,
  REPORT_DEFINITION_VERSION,
  REPORT_DEFINITIONS,
  type ReportKey,
  REPORT_KEYS,
  REPORT_QUERY_SCHEMAS,
  REPORT_STATEMENT_TIMEOUT_MS,
  type ReportMeta,
  reportCsvFileName,
  type SalesReportQuery,
  visibleCsvColumns,
} from '@repairos/contracts';
import { ReportTimeoutError, reportTx } from '@repairos/db';
import type { Response } from 'express';
import type { Actor } from '../auth/auth-context';
import { writeAudit } from '../common/audit';
import { apiError, ApiException, forbidden, validationFailed } from '../common/errors';
import { RateLimitStore, tooMany } from '../common/rate-limit-store';
import { PrismaService } from '../prisma/prisma.service';
import { loadReportShop, type ReportDb, reportDb, type ReportShop } from './report-db';
import { type CsvPlan, type CsvRow, invoiceLinesPlan, REPORT_RUNNERS, type RunMeta } from './report-runners';

export const EXPORT_RATE_LIMIT_NAME = 'report-export';

export function isReportKey(k: string): k is ReportKey {
  return (REPORT_KEYS as readonly string[]).includes(k);
}

function parseQuery(key: ReportKey, raw: unknown): unknown {
  const schema = REPORT_QUERY_SCHEMAS[key] as { safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: { issues: { path: (string | number)[]; message: string }[] } } };
  const r = schema.safeParse(raw ?? {});
  if (!r.success) throw validationFailed(r.error.issues.map((i) => ({ path: i.path, message: i.message })));
  const q = r.data as { from?: string; to?: string };
  if (q.from && q.to) {
    const bad = checkReportRange(q.from, q.to);
    if (bad) throw apiError(bad);
  }
  return r.data;
}

@Injectable()
export class ReportsService {
  private readonly logger = new Logger('Reports');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId }, { maxRetries: 0 });
  }

  private requireKey(key: string): ReportKey {
    if (!isReportKey(key)) throw apiError('REPORT_NOT_FOUND');
    return key;
  }

  private meta(key: ReportKey, shop: ReportShop, actor: Actor, m: RunMeta, viewCost: boolean, now: Date): ReportMeta {
    return {
      key,
      from: m.range?.from ?? null,
      to: m.range?.to ?? null,
      preset: (m.preset as ReportMeta['preset']) ?? null,
      asOf: m.asOf,
      timezone: shop.timezone,
      currency: shop.currency,
      country: shop.country,
      generatedAt: now.toISOString(),
      generatedBy: actor.name,
      filters: m.filters,
      definitionVersion: REPORT_DEFINITION_VERSION,
      includesCost: viewCost,
      weekStartsOn: shop.weekStartsOn,
      definition: REPORT_DEFINITIONS[key][shop.country],
      rowCount: m.rowCount,
      truncated: m.truncated,
    };
  }

  private async timed<T>(key: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ReportTimeoutError) {
        this.logger.warn(`ALERT report-timeout key=${key} timeoutMs=${err.statementTimeoutMs}`);
        throw apiError('REPORT_TIMEOUT');
      }
      throw err;
    }
  }

  /** GET /api/reports/:key (`reports.view`). Returns the response and the statements used (tests assert ≤ 5). */
  async report(actor: Actor, rawKey: string, rawQuery: unknown, now = new Date()): Promise<Record<string, unknown>> {
    return (await this.reportWithStats(actor, rawKey, rawQuery, now)).body;
  }

  async reportWithStats(actor: Actor, rawKey: string, rawQuery: unknown, now = new Date()): Promise<{ body: Record<string, unknown>; statements: number }> {
    const key = this.requireKey(rawKey);
    const query = parseQuery(key, rawQuery);
    const viewCost = hasPermission(actor.role, 'inventory.view_cost');
    return this.timed(key, () =>
      reportTx(
        this.db(actor),
        async (tx) => {
          const db = reportDb(tx);
          const shop = await loadReportShop(db, actor.shopId);
          const { body, meta } = await REPORT_RUNNERS[key].json(db, shop, query, { viewCost, now });
          return { body: { meta: this.meta(key, shop, actor, meta, viewCost, now), ...body }, statements: db.statements };
        },
        { statementTimeoutMs: REPORT_STATEMENT_TIMEOUT_MS },
      ),
    );
  }

  /** GET /api/reports/:key/export.csv (`reports.export`). */
  async exportCsv(actor: Actor, rawKey: string, rawQuery: unknown, res: Response, now = new Date()): Promise<void> {
    const key = this.requireKey(rawKey);
    const query = parseQuery(key, rawQuery);
    await this.stream(actor, key, null, requestedRange(query), res, now, (db, shop, viewCost) => REPORT_RUNNERS[key].csv(db, shop, query, { viewCost, now }));
  }

  /** GET /api/reports/sales/invoice-lines.csv (cut item 4). */
  async invoiceLinesCsv(actor: Actor, rawQuery: unknown, res: Response, now = new Date()): Promise<void> {
    const query = parseQuery('sales', rawQuery) as SalesReportQuery;
    await this.stream(actor, 'sales', 'invoice_lines', requestedRange(query), res, now, (db, shop) => invoiceLinesPlan(db, shop, query));
  }

  /**
   * PERF-09: (1) `report.export_started` is committed in its own transaction before anything is read or sent: if it
   * cannot be written (e.g. the pool is exhausted: 503), no file goes out. (2) The rows stream from one snapshot.
   * (3) `report.exported` (resolved range, rows written) is the completion row; if it fails, the started row remains
   * and the failure is logged (`ALERT report-export-audit-failed`). Never two connections at once (no nested pool
   * checkout under load).
   */
  private async stream(
    actor: Actor,
    key: ReportKey,
    detail: 'invoice_lines' | null,
    requested: RequestedRange,
    res: Response,
    now: Date,
    plan: (db: ReportDb, shop: ReportShop, viewCost: boolean) => Promise<CsvPlan>,
  ): Promise<void> {
    if (!hasPermission(actor.role, 'reports.view')) throw forbidden();
    const viewCost = hasPermission(actor.role, 'inventory.view_cost');
    const limit = await this.limits.hit(EXPORT_RATE_LIMIT_NAME, actor.userId, EXPORT_RATE_LIMIT.max, EXPORT_RATE_LIMIT.windowSeconds);
    if (!limit.allowed) throw tooMany(res, limit.retryAfter, `You can export ${EXPORT_RATE_LIMIT.max} reports an hour. Try again later.`);

    try {
      await this.auditStarted(actor, key, detail, requested);
    } catch (err) {
      // Nothing was read or sent: the attempt doesn't count against the hourly limit.
      await this.limits.refund(EXPORT_RATE_LIMIT_NAME, actor.userId);
      throw err;
    }

    let written = 0;
    let file: { from: string; to: string } | null = null;
    try {
      await this.timed(key, () =>
        reportTx(
          this.db(actor),
          async (tx) => {
            const db = reportDb(tx);
            const shop = await loadReportShop(db, actor.shopId);
            const p = await plan(db, shop, viewCost);
            if (p.rowCount > EXPORT_MAX_ROWS) {
              throw apiError('EXPORT_TOO_LARGE', { limit: EXPORT_MAX_ROWS.toLocaleString('en-US') }, 'This export has more than {limit} rows. Pick a shorter period.', { limit: EXPORT_MAX_ROWS });
            }
            const columns = visibleCsvColumns(p.columns, viewCost);
            const ctx = { currency: shop.currency, timezone: shop.timezone };
            file = { from: p.from, to: p.to };
            const name = reportCsvFileName(detail ? `${key}-invoice-lines` : key, p.from, p.to);
            res.status(200);
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            await write(res, csvHeaderLine(columns, { bom: true }));
            await p.rows(async (rows: CsvRow[]) => {
              if (rows.length === 0) return;
              if (written + rows.length > EXPORT_MAX_ROWS) throw new Error('export row cap exceeded while streaming');
              let chunk = '';
              for (const r of rows) chunk += csvRecordLine(columns, r, ctx);
              written += rows.length;
              await write(res, chunk);
            });
            await write(res, csvRecordLine(columns, p.totals, ctx, CSV_TOTAL_LABEL));
          },
          { statementTimeoutMs: EXPORT_STATEMENT_TIMEOUT_MS, transactionTimeoutMs: 120_000 },
        ),
      );
      // The completion row is written before the response ends (the started row is already committed).
      if (file) await this.auditCompleted(actor, key, detail, file, written);
      res.end();
    } catch (err) {
      // Review fix 9: an export refused as too large produced no file, so it doesn't count against the hourly limit.
      if (err instanceof ApiException && err.code === 'EXPORT_TOO_LARGE') await this.limits.refund(EXPORT_RATE_LIMIT_NAME, actor.userId);
      if (!res.headersSent) throw err;
      // G4: headers are gone, so the status can't change: end the file with the marker line the web checks for.
      this.logger.warn(`ALERT report-export-aborted key=${key} rows=${written} (${err instanceof Error ? err.message : String(err)})`);
      if (file) await this.auditCompleted(actor, key, detail, file, written);
      try {
        res.end(`${CSV_TRUNCATION_MARKER}\r\n`);
      } catch {
        // client already gone
      }
    }
  }

  /** PERF-09 step 1: its own committed transaction; throws (the export is refused) when it cannot be written. */
  private async auditStarted(actor: Actor, key: ReportKey, detail: string | null, requested: RequestedRange): Promise<void> {
    await this.db(actor).tx((tx) =>
      writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'report.export_started',
        entityId: actor.shopId,
        after: { report: key, ...(detail ? { detail } : {}), ...requested },
      }),
    );
  }

  /** PERF-09 step 3: the completion row; a failure is logged and the started row stays. */
  private async auditCompleted(actor: Actor, key: ReportKey, detail: string | null, file: { from: string; to: string }, rowCount: number): Promise<void> {
    try {
      await this.writeCompleted(actor, key, detail, file, rowCount);
    } catch (err) {
      this.logger.error(`ALERT report-export-audit-failed key=${key} rows=${rowCount} (report.export_started is kept): ${err instanceof Error ? err.message.split('\n').pop() : String(err)}`);
    }
  }

  /** Separate so tests can make the completion write fail. */
  protected async writeCompleted(actor: Actor, key: ReportKey, detail: string | null, file: { from: string; to: string }, rowCount: number): Promise<void> {
    await this.db(actor).tx((tx) =>
      writeAudit(tx, {
        shopId: actor.shopId,
        actorUserId: actor.userId,
        action: 'report.exported',
        entityId: actor.shopId,
        after: { report: key, ...(detail ? { detail } : {}), from: file.from, to: file.to, rowCount },
      }),
    );
  }
}

/** The range the export asked for (validated LocalDates only; never filter text), for `report.export_started`. */
type RequestedRange = { from?: string; to?: string; asOf?: string };

function requestedRange(query: unknown): RequestedRange {
  const q = (query ?? {}) as Record<string, unknown>;
  const out: RequestedRange = {};
  for (const k of ['from', 'to', 'asOf'] as const) if (typeof q[k] === 'string') out[k] = q[k] as string;
  return out;
}

/** res.write with backpressure (a slow client must not make the API buffer the whole file). */
function write(res: Response, chunk: string): Promise<void> {
  if (res.destroyed) return Promise.reject(new Error('client disconnected'));
  if (res.write(chunk)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      res.off('drain', ok);
      res.off('close', closed);
      if (err) reject(err);
      else resolve();
    };
    const ok = () => done();
    const closed = () => done(new Error('client disconnected'));
    res.once('drain', ok);
    res.once('close', closed);
  });
}
