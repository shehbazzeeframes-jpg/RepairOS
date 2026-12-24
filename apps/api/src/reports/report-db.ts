/**
 * Sprint 6 reports: the SQL access every report uses (story §8.2–§8.3).
 * - Every statement goes through `ReportDb.rows`, which counts statements (budget: REPORT_MAX_STATEMENTS per report,
 *   tests assert it) and only accepts `Prisma.Sql` built from tagged templates (no SQL from strings).
 * - Every query ALSO filters `"shopId" = ${shop.id}` explicitly (index use, defence in depth); RLS is the backstop
 *   because the caller runs inside `reportTx` (the shop's RLS context).
 * - Money sums are bigint in SQL; `num()` turns them into JS numbers (minor units stay far below 2^53).
 */
import { type LocalRange, type ReportGroupBy, type WeekStart, weekStartsOn } from '@repairos/contracts';
import { Prisma, type ScopedTx } from '@repairos/db';

export interface ReportDb {
  /** Runs one statement (counted). */
  rows<T>(sql: Prisma.Sql): Promise<T[]>;
  /** Statements run so far. */
  readonly statements: number;
}

class CountingReportDb implements ReportDb {
  statements = 0;
  constructor(private readonly tx: ScopedTx) {}
  rows<T>(sql: Prisma.Sql): Promise<T[]> {
    this.statements += 1;
    return this.tx.$queryRaw<T[]>(sql);
  }
}

/** Wraps a scoped transaction (inside `reportTx`, or the dashboard's own transaction) for the report functions. */
export function reportDb(tx: ScopedTx | ReportDb): ReportDb {
  if (isReportDb(tx)) return tx;
  return new CountingReportDb(tx);
}

function isReportDb(x: ScopedTx | ReportDb): x is ReportDb {
  return typeof (x as ReportDb).rows === 'function' && typeof (x as ReportDb).statements === 'number';
}

/** bigint / numeric / string / null → number (null → 0). */
export function num(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return Number(v);
  if (typeof v === 'object' && v !== null && 'toNumber' in v && typeof (v as { toNumber: unknown }).toNumber === 'function') {
    return (v as { toNumber(): number }).toNumber();
  }
  return Number(v);
}

/** Nullable number (medians, percentiles). */
export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = num(v);
  return Number.isFinite(n) ? n : null;
}

/** The shop facts every report needs, loaded in ONE statement (`loadReportShop`). */
export interface ReportShop {
  id: string;
  name: string;
  country: 'US' | 'GB' | 'PK';
  currency: 'USD' | 'GBP' | 'PKR';
  locale: string;
  timezone: string;
  pricesIncludeTax: boolean;
  /** Ticket number prefix ("T-"). */
  ticketPrefix: string;
  weekStartsOn: WeekStart;
  /** Settings → Sales "Other" methods (current labels). */
  otherMethods: { id: string; label: string; active: boolean }[];
  /** Over/short beyond this is flagged (Sprint 5 `cashVarianceNoteThresholdMinor`). */
  varianceThresholdMinor: number;
}

export async function loadReportShop(db: ReportDb, shopId: string): Promise<ReportShop> {
  const [s] = await db.rows<{
    id: string;
    name: string;
    country: string;
    currency: string;
    locale: string;
    timezone: string;
    pricesIncludeTax: boolean;
    numberPrefix: string | null;
    otherPaymentMethods: unknown;
    threshold: number | null;
  }>(Prisma.sql`
    SELECT s."id", s."name", s."country"::text AS "country", s."currency"::text AS "currency", s."locale", s."timezone",
           s."pricesIncludeTax", st."numberPrefix", ss."otherPaymentMethods", ss."cashVarianceNoteThresholdMinor" AS "threshold"
      FROM "shops" s
      LEFT JOIN "shop_ticket_settings" st ON st."shopId" = s."id"
      LEFT JOIN "shop_sales_settings" ss ON ss."shopId" = s."id"
     WHERE s."id" = ${shopId}`);
  if (!s) throw new Error('report shop not found');
  const methods = Array.isArray(s.otherPaymentMethods) ? (s.otherPaymentMethods as { id: string; label: string; active?: boolean }[]) : [];
  return {
    id: s.id,
    name: s.name,
    country: s.country as ReportShop['country'],
    currency: s.currency as ReportShop['currency'],
    locale: s.locale,
    timezone: s.timezone,
    pricesIncludeTax: s.pricesIncludeTax,
    ticketPrefix: s.numberPrefix ?? 'T-',
    weekStartsOn: weekStartsOn(s.country),
    otherMethods: methods.map((m) => ({ id: m.id, label: m.label, active: m.active !== false })),
    varianceThresholdMinor: s.threshold ?? 500,
  };
}

// ---------- SQL fragments (constants composed with Prisma.sql; never strings from input) ----------

/** The bucket (first day) of a `date` expression: Postgres weeks start Monday, US weeks Sunday (F5). */
export function bucketOf(dateExpr: Prisma.Sql, groupBy: ReportGroupBy | null | undefined, ws: WeekStart): Prisma.Sql {
  if (!groupBy) return Prisma.sql`NULL::date`;
  if (groupBy === 'day') return dateExpr;
  if (groupBy === 'month') return Prisma.sql`date_trunc('month', ${dateExpr})::date`;
  return ws === 0 ? Prisma.sql`(${dateExpr} - extract(dow from ${dateExpr})::int)` : Prisma.sql`(${dateExpr} - ((extract(dow from ${dateExpr})::int + 6) % 7))`;
}

/**
 * Shop-local date of a stored timestamp (Prisma `DateTime` = `timestamp(3)` holding UTC). F6: ticket, stock and
 * register reports use the shop's CURRENT timezone.
 */
export function localDateOf(tsExpr: Prisma.Sql, timezone: string): Prisma.Sql {
  return Prisma.sql`((${tsExpr} AT TIME ZONE 'UTC') AT TIME ZONE ${timezone})::date`;
}

/** `AND <expr> = <value>` when the filter is set, else nothing. */
export function andEq(expr: Prisma.Sql, value: string | null | undefined): Prisma.Sql {
  return value === undefined || value === null ? Prisma.empty : Prisma.sql` AND ${expr} = ${value}`;
}

export const dateText = (expr: Prisma.Sql) => Prisma.sql`to_char(${expr}, 'YYYY-MM-DD')`;

/** Inclusive shop-local range → SQL `BETWEEN` on a `date` column. */
export function between(col: Prisma.Sql, r: LocalRange): Prisma.Sql {
  return Prisma.sql`${col} BETWEEN ${r.from}::date AND ${r.to}::date`;
}

/** Hours between two timestamp expressions (calendar time, F13). */
export function hoursSql(from: Prisma.Sql, to: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`(extract(epoch from (${to} - ${from})) / 3600.0)`;
}

/**
 * A JS Date as a UTC `timestamp` (Prisma sends Dates as timestamptz; comparing a `timestamp(3)` column with a
 * timestamptz casts the COLUMN, which defeats its index and the row estimates). Columns hold UTC (DB TimeZone UTC).
 */
export function utc(d: Date): Prisma.Sql {
  return Prisma.sql`(${d}::timestamptz AT TIME ZONE 'UTC')`;
}
