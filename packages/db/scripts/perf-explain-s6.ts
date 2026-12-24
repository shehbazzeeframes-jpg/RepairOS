/**
 * EXPLAIN ANALYZE of the Sprint 6 polish queries (story §P4.1) on the perf dataset: `pnpm db:seed:perf`, then
 * `pnpm --filter @repairos/db seed:perf:s6`. Same method as perf-explain.ts: the APP role with RLS and app.shop_id set,
 * 1 warm-up + 7 runs, median and max execution time.
 *
 *   pnpm --filter @repairos/db perf:explain:s6 > plans-s6.md
 *
 * The SQL mirrors what the API runs (apps/api/src/dashboard-s6/*, inventory/products.service.ts list(),
 * stock-counts list, the ticket list `ready_asc` sort and the `hasAny` probes); dates are computed in SQL from now().
 */
import { PrismaClient } from '@prisma/client';

const SHOP = 'perf_shop_main';
const RUNS = 7;
const DAY = 86_400_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

interface Case {
  name: string;
  sql: string;
  params?: unknown[];
}

async function main() {
  const app = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL });
  const owner = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  try {
    const n = await owner.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM products WHERE "shopId" = $1`,
      SHOP,
    );
    if (!n[0]?.n)
      throw new Error(
        'No Sprint 6 perf data: run `pnpm db:seed:perf` and `pnpm --filter @repairos/db seed:perf:s6` first',
      );
    const mid = (
      await owner.$queryRawUnsafe<{ name: string; sku: string; id: string }[]>(
        `SELECT lower(name) AS name, sku, id FROM products WHERE "shopId" = $1 AND "archivedAt" IS NULL ORDER BY lower(name), sku, id OFFSET 2500 LIMIT 1`,
        SHOP,
      )
    )[0]!;
    const today = `(now() AT TIME ZONE 'America/New_York')::date`;
    const weekFrom = `date_trunc('week', ${today})::date`;
    const productsFrom = `products p
        LEFT JOIN locations loc ON loc."shopId" = p."shopId" AND loc."isPrimary"
        LEFT JOIN stock_levels sl ON sl."shopId" = p."shopId" AND sl."productId" = p.id AND sl."locationId" = loc.id`;
    const listCols = `t.id, t.number, t."statusId", t.priority, t."dueAt", t."assigneeUserId", t."customerId", t."deviceId", t."firstReadyAt"`;

    const cases: Case[] = [
      {
        name: 'Dashboard business block (one statement)',
        sql: `WITH inv AS (
                SELECT count(*) FILTER (WHERE i."businessDate" = ${today})::int AS "todayCount",
                       coalesce(sum(i."totalMinor") FILTER (WHERE i."businessDate" = ${today}), 0)::bigint AS today,
                       coalesce(sum(i."totalMinor") FILTER (WHERE i."businessDate" >= ${weekFrom}), 0)::bigint AS week,
                       coalesce(sum(i."totalMinor") FILTER (WHERE i."businessDate" <= ${today} - 7), 0)::bigint AS "lastWeek"
                  FROM invoices i
                 WHERE i."shopId" = $1 AND i.status <> 'VOID' AND i."businessDate" >= ${weekFrom} - 7 AND i."businessDate" <= ${today}
                   AND (i."businessDate" >= ${weekFrom} OR i."businessDate" <= ${today} - 7)),
              ref AS (
                SELECT coalesce(sum(f."totalMinor") FILTER (WHERE f."businessDate" = ${today}), 0)::bigint AS today,
                       coalesce(sum(f."totalMinor") FILTER (WHERE f."businessDate" >= ${weekFrom}), 0)::bigint AS week,
                       coalesce(sum(f."totalMinor") FILTER (WHERE f."businessDate" <= ${today} - 7), 0)::bigint AS "lastWeek"
                  FROM refunds f
                 WHERE f."shopId" = $1 AND f.kind = 'INVOICE' AND f."businessDate" >= ${weekFrom} - 7 AND f."businessDate" <= ${today}
                   AND (f."businessDate" >= ${weekFrom} OR f."businessDate" <= ${today} - 7)),
              tk AS (
                SELECT count(*) FILTER (WHERE t."firstReadyAt" >= $4::timestamp)::int AS completed,
                       percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM (t."firstReadyAt" - t."createdAt")) / 3600.0)
                         FILTER (WHERE s."systemRole" IS DISTINCT FROM 'CANCELLED') AS median
                  FROM tickets t JOIN ticket_statuses s ON s."shopId" = t."shopId" AND s.id = t."statusId"
                 WHERE t."shopId" = $1 AND t."firstReadyAt" >= $2::timestamp AND t."firstReadyAt" < $3::timestamp),
              owed AS (
                SELECT count(*)::int AS count, coalesce(sum(i."balanceDueMinor"), 0)::bigint AS total
                  FROM invoices i WHERE i."shopId" = $1 AND i."voidedAt" IS NULL AND i."balanceDueMinor" > 0),
              low AS (
                SELECT count(*)::int AS n FROM products pr
                  LEFT JOIN locations loc ON loc."shopId" = pr."shopId" AND loc."isPrimary"
                  LEFT JOIN stock_levels l ON l."shopId" = pr."shopId" AND l."productId" = pr.id AND l."locationId" = loc.id
                 WHERE pr."shopId" = $1 AND pr."archivedAt" IS NULL AND pr."trackStock"
                   AND (coalesce(l."onHand", 0) < 0 OR (pr."reorderPoint" IS NOT NULL AND coalesce(l."onHand", 0) <= pr."reorderPoint"))),
              thr AS (SELECT (SELECT ss."cashVarianceNoteThresholdMinor" FROM shop_sales_settings ss WHERE ss."shopId" = $1) AS threshold),
              cash AS (
                SELECT coalesce(sum(rs."overShortMinor"), 0)::bigint AS net, count(*)::int AS sessions,
                       count(*) FILTER (WHERE abs(coalesce(rs."overShortMinor", 0)) > coalesce(thr.threshold, 500))::int AS beyond
                  FROM register_sessions rs CROSS JOIN thr
                 WHERE rs."shopId" = $1 AND rs.status = 'CLOSED' AND rs."closedAt" >= $4::timestamp AND rs."closedAt" < $3::timestamp)
              SELECT * FROM inv, ref, tk, owed, low, thr, cash`,
        // Instants are bound as ISO text cast to timestamp, exactly as the API binds them (utcTs in business.ts): a JS Date
        // binds as timestamptz and turns the tickets / sessions range into a sequential scan (see PERF-S6.md).
        params: [SHOP, iso(-30 * DAY), iso(DAY), iso(-7 * DAY)],
      },
      {
        name: 'Dashboard waiting for pickup > 3 days (top 5 + total)',
        sql: `SELECT t.id, t.number, t."firstReadyAt", t."paymentState", c."displayName", d.brand, d.model, count(*) OVER () AS total
                FROM tickets t
                LEFT JOIN customers c ON c."shopId" = t."shopId" AND c.id = t."customerId"
                LEFT JOIN devices d ON d."shopId" = t."shopId" AND d.id = t."deviceId"
               WHERE t."shopId" = $1 AND t."statusCategory" = 'READY' AND t."firstReadyAt" < $2::timestamp
               ORDER BY t."firstReadyAt", t.id LIMIT 5`,
        params: [SHOP, iso(-3 * DAY)],
      },
      {
        name: 'Tickets: Ready, sort ready_asc (waiting longest), page 1',
        sql: `SELECT ${listCols} FROM tickets t WHERE t."shopId" = $1 AND t."statusCategory" = 'READY'
              ORDER BY t."firstReadyAt" ASC NULLS LAST, t.id LIMIT 26`,
        params: [SHOP],
      },
      {
        name: 'Products: name sort, page 1',
        sql: `SELECT p.*, lower(p.name) AS k_name, COALESCE(sl."onHand", 0)::int AS k_on_hand FROM ${productsFrom}
               WHERE p."shopId" = $1 AND p."archivedAt" IS NULL ORDER BY lower(p.name), p.sku, p.id LIMIT 51`,
        params: [SHOP],
      },
      {
        name: 'Products: name sort, keyset page ~50',
        sql: `SELECT p.*, lower(p.name) AS k_name FROM ${productsFrom}
               WHERE p."shopId" = $1 AND p."archivedAt" IS NULL AND (lower(p.name), p.sku, p.id) > ($2, $3, $4)
               ORDER BY lower(p.name), p.sku, p.id LIMIT 51`,
        params: [SHOP, mid.name, mid.sku, mid.id],
      },
      {
        name: '[before, Sprint 4] Products: name sort, OFFSET page ~50',
        sql: `SELECT p.* FROM ${productsFrom} WHERE p."shopId" = $1 AND p."archivedAt" IS NULL ORDER BY lower(p.name), p.id LIMIT 50 OFFSET 2500`,
        params: [SHOP],
      },
      {
        name: 'Products: on hand sort (lowest first), page 1',
        sql: `SELECT p.*, COALESCE(sl."onHand", 0)::int AS k_on_hand FROM ${productsFrom}
               WHERE p."shopId" = $1 AND p."archivedAt" IS NULL ORDER BY p."trackStock" DESC, COALESCE(sl."onHand", 0), lower(p.name), p.id LIMIT 51`,
        params: [SHOP],
      },
      {
        name: 'Products: last movement sort, page 1',
        sql: `SELECT p.*, mv.at AS k_last FROM ${productsFrom}
                LEFT JOIN LATERAL (SELECT max(m."createdAt") AS at FROM stock_movements m WHERE m."shopId" = p."shopId" AND m."productId" = p.id) mv ON true
               WHERE p."shopId" = $1 AND p."archivedAt" IS NULL ORDER BY mv.at DESC NULLS LAST, lower(p.name), p.id LIMIT 51`,
        params: [SHOP],
      },
      {
        name: 'Products: cost missing filter',
        sql: `SELECT p.* FROM ${productsFrom} WHERE p."shopId" = $1 AND p."archivedAt" IS NULL AND p."costMinor" IS NULL AND p.kind::text IN ('PART', 'ACCESSORY')
               ORDER BY lower(p.name), p.sku, p.id LIMIT 51`,
        params: [SHOP],
      },
      {
        name: 'Stock counts list, page 1 (keyset)',
        sql: `SELECT * FROM stock_counts WHERE "shopId" = $1 ORDER BY "createdAt" DESC, id DESC LIMIT 26`,
        params: [SHOP],
      },
      {
        name: 'Money owed (Sprint 5 tile and business block)',
        sql: `SELECT count(*), sum("balanceDueMinor") FROM invoices WHERE "shopId" = $1 AND "voidedAt" IS NULL AND "balanceDueMinor" > 0`,
        params: [SHOP],
      },
      {
        name: 'hasAny probe: invoices (empty filter result)',
        sql: `SELECT id FROM invoices WHERE "shopId" = $1 LIMIT 1`,
        params: [SHOP],
      },
      {
        name: 'hasAny probe: customers (not erased)',
        sql: `SELECT id FROM customers WHERE "shopId" = $1 AND "erasedAt" IS NULL LIMIT 1`,
        params: [SHOP],
      },
      {
        name: 'hasAny probe: tickets',
        sql: `SELECT id FROM tickets WHERE "shopId" = $1 LIMIT 1`,
        params: [SHOP],
      },
    ];

    const results: { name: string; median: number; max: number; plan: string }[] = [];
    for (const c of cases) {
      const times: number[] = [];
      let plan = '';
      for (let i = 0; i <= RUNS; i++) {
        const rows = await app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.shop_id', ${SHOP}, true)`;
          return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
            `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${c.sql}`,
            ...(c.params ?? []),
          );
        });
        plan = rows.map((r) => r['QUERY PLAN']).join('\n');
        const ms = Number(/Execution Time: ([\d.]+) ms/.exec(plan)?.[1] ?? NaN);
        if (i > 0) times.push(ms);
      }
      times.sort((x, y) => x - y);
      results.push({
        name: c.name,
        median: times[Math.floor(times.length / 2)]!,
        max: times[times.length - 1]!,
        plan,
      });
    }

    const counts = await owner.$queryRawUnsafe<Record<string, number>[]>(
      `SELECT (SELECT count(*)::int FROM customers WHERE "shopId" = $1) AS customers,
              (SELECT count(*)::int FROM tickets WHERE "shopId" = $1) AS tickets,
              (SELECT count(*)::int FROM tickets WHERE "shopId" = $1 AND "statusCategory" = 'READY') AS ready_tickets,
              (SELECT count(*)::int FROM invoices WHERE "shopId" = $1) AS invoices,
              (SELECT count(*)::int FROM refunds WHERE "shopId" = $1) AS refunds,
              (SELECT count(*)::int FROM register_sessions WHERE "shopId" = $1) AS sessions,
              (SELECT count(*)::int FROM products WHERE "shopId" = $1) AS products,
              (SELECT count(*)::int FROM stock_movements WHERE "shopId" = $1) AS movements,
              (SELECT count(*)::int FROM stock_counts WHERE "shopId" = $1) AS stock_counts`,
      SHOP,
    );
    console.log(`Dataset (shop ${SHOP}): ${JSON.stringify(counts[0])}\n`);
    console.log('| Query | Median ms | Max ms | Index / access path |');
    console.log('|---|---:|---:|---|');
    for (const r of results) {
      const paths = [
        ...new Set(
          [
            ...r.plan.matchAll(
              /(Index Only Scan|Index Scan|Bitmap Index Scan|Seq Scan)(?: Backward)?(?: using| on) ("?[\w]+"?)/g,
            ),
          ].map((m) => `${m[1]} ${m[2]}`),
        ),
      ];
      console.log(
        `| ${r.name} | ${r.median.toFixed(2)} | ${r.max.toFixed(2)} | ${paths.join('; ')} |`,
      );
    }
    for (const r of results) console.log(`\n### ${r.name}\n\n\`\`\`\n${r.plan}\n\`\`\``);
  } finally {
    await app.$disconnect();
    await owner.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
