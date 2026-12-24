/**
 * EXPLAIN ANALYZE of the Sprint 6 polish queries (story §P4.1) on the perf dataset: `pnpm db:seed:perf`, then
 * `pnpm --filter @repairos/db seed:perf:s6`. Same method as perf-explain.ts: the APP role with RLS and app.shop_id set,
 * 1 warm-up + 7 runs, median and max execution time.
 *
 *   pnpm --filter @repairos/db perf:explain:s6 > plans-s6.md
 *
 * The SQL mirrors what the API runs (apps/api/src/dashboard-s6/waiting-for-pickup.ts, inventory/products.service.ts list(),
 * stock-counts list, the ticket list `ready_asc` sort and the `hasAny` probes). The dashboard `business` block runs the
 * report functions (apps/api/src/reports), measured end to end in PERF-S6.md.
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
    const productsFrom = `products p
        LEFT JOIN locations loc ON loc."shopId" = p."shopId" AND loc."isPrimary"
        LEFT JOIN stock_levels sl ON sl."shopId" = p."shopId" AND sl."productId" = p.id AND sl."locationId" = loc.id`;
    const listCols = `t.id, t.number, t."statusId", t.priority, t."dueAt", t."assigneeUserId", t."customerId", t."deviceId", t."firstReadyAt"`;

    const cases: Case[] = [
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
