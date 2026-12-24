/**
 * Sprint 6 performance data (story §P4.1) on top of `pnpm db:seed:perf` (which must run first): for shop
 * perf_shop_main, `firstReadyAt` on every ticket that reached Ready, 5,000 parts with stock levels on the primary
 * location (10% without a cost, 8% at or under their reorder point), 100,000 stock movements, 300 stock counts,
 * 1,100 closed register sessions (one a day), 52,000 invoices (95% paid, 1% void) and 1,500 credit notes.
 * NOT part of `pnpm db:seed`; scratch / dev databases only:
 *
 *   pnpm db:seed:perf && pnpm --filter @repairos/db seed:perf:s6
 *   pnpm --filter @repairos/db perf:explain:s6 > /tmp/plans-s6.md
 *
 * Generated in SQL as the table owner. Paid invoices carry their amount as `depositsAppliedMinor` so the cached
 * balance computed by the invoices trigger is 0 without a payment row per invoice (the queries measured here read
 * invoices, refunds and sessions, never payments).
 */
import { PrismaClient } from '@prisma/client';

const SHOP = 'perf_shop_main';
const USER = 'perf_user_desk';
const PRODUCTS = 5_000;
const MOVEMENTS = 100_000;
const INVOICES = 52_000;
const SESSIONS = 1_100;

async function main() {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Refusing to create perf data with NODE_ENV=production');
  const url = process.env.DATABASE_URL ?? '';
  if (/prod/i.test(new URL(url).pathname))
    throw new Error('Refusing to create perf data in a database whose name contains "prod"');
  const prisma = new PrismaClient({ datasourceUrl: url });
  const t0 = Date.now();
  const step = async (label: string, sql: string) => {
    const t = Date.now();
    const n = await prisma.$executeRawUnsafe(sql);
    console.log(`[seed:perf:s6] ${label}: ${n} rows (${((Date.now() - t) / 1000).toFixed(1)} s)`);
  };
  try {
    const shop = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM tickets WHERE "shopId" = $1`,
      SHOP,
    );
    if (!shop[0]?.n) throw new Error('No perf data: run `pnpm db:seed:perf` first');
    // Re-runnable: remove this script's rows (children first). FK triggers are skipped for this bulk delete (dev /
    // scratch only): nothing indexes tickets."invoiceId", so each invoice delete would scan every ticket.
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        for (const sql of [
          `DELETE FROM refunds WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM invoices WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM register_sessions WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM registers WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM stock_movements WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM stock_levels WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM stock_counts WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
          `DELETE FROM products WHERE "shopId" = $1 AND id LIKE 'perf6_%'`,
        ]) {
          await tx.$executeRawUnsafe(sql, SHOP);
        }
      },
      { timeout: 120_000 },
    );
    await step(
      'location',
      `INSERT INTO locations (id, "shopId", name, "isPrimary", "updatedAt") VALUES ('perf6_loc', '${SHOP}', 'Main', true, now())
       ON CONFLICT DO NOTHING`,
    );
    const loc = (
      await prisma.$queryRawUnsafe<{ id: string }[]>(
        `SELECT id FROM locations WHERE "shopId" = $1 AND "isPrimary"`,
        SHOP,
      )
    )[0]!.id;

    // The trigger keeps firstReadyAt set-once; the seed tickets were inserted already closed, so set it directly.
    await step(
      'tickets.firstReadyAt',
      `UPDATE tickets SET "firstReadyAt" = "createdAt" + ((substr(id, 8)::int % 72) + 2) * interval '1 hour', "firstReadyAssigneeUserId" = "assigneeUserId"
       WHERE "shopId" = '${SHOP}' AND "firstReadyAt" IS NULL AND ("statusCategory" = 'READY' OR ("statusCategory" = 'CLOSED' AND substr(id, 8)::int % 10 <> 0))`,
    );
    await step(
      'products',
      `INSERT INTO products (id, "shopId", name, sku, "costMinor", "priceMinor", brand, model, "trackStock", "reorderPoint", "createdByUserId", "createdAt", "updatedAt", "searchText")
       SELECT 'perf6_p_' || g, '${SHOP}',
              (ARRAY['Screen','Battery','Charging port','Back glass','Camera','Speaker','Adhesive','Tempered glass'])[1 + g % 8] || ' ' ||
                (ARRAY['iPhone 13','Galaxy S23','Pixel 8','moto g','Redmi Note 12','iPhone 15 Pro','Galaxy A54'])[1 + g % 7] || ' #' || g,
              'P6-' || lpad(g::text, 5, '0'),
              CASE WHEN g % 10 = 0 THEN NULL ELSE 500 + (g % 90) * 100 END, 1500 + (g % 90) * 200,
              (ARRAY['Apple','Samsung','Google','Motorola','Xiaomi'])[1 + g % 5], 'Model ' || (g % 70),
              g % 20 <> 0, CASE WHEN g % 3 = 0 THEN 3 END, '${USER}',
              now() - (g % 900) * interval '1 day', now(), 'part ' || g || ' p6-' || lpad(g::text, 5, '0')
       FROM generate_series(1, ${PRODUCTS}) g`,
    );
    await step(
      'stock levels',
      `INSERT INTO stock_levels (id, "shopId", "productId", "locationId", "onHand", "updatedAt")
       SELECT 'perf6_sl_' || g, '${SHOP}', 'perf6_p_' || g, '${loc}', CASE WHEN g % 12 = 0 THEN g % 3 ELSE 4 + g % 40 END, now()
       FROM generate_series(1, ${PRODUCTS}) g WHERE g % 20 <> 0`,
    );
    await step(
      'stock movements',
      `INSERT INTO stock_movements (id, "shopId", "locationId", "productId", kind, quantity, "onHandAfter", reason, "createdByUserId", "createdAt")
       SELECT 'perf6_m_' || g, '${SHOP}', '${loc}', 'perf6_p_' || (1 + g % ${PRODUCTS}),
              CASE WHEN g % 4 = 0 THEN 'ADJUSTMENT' ELSE 'MANUAL_RECEIVE' END, CASE WHEN g % 4 = 0 THEN -1 ELSE 2 END, 10,
              CASE WHEN g % 4 = 0 THEN 'USED_IN_SHOP' END, '${USER}', now() - (${MOVEMENTS} - g) * interval '7 minutes'
       FROM generate_series(1, ${MOVEMENTS}) g WHERE (1 + g % ${PRODUCTS}) % 20 <> 0`,
    );
    await step(
      'stock counts',
      `INSERT INTO stock_counts (id, "shopId", number, scope, status, "createdByUserId", "postedByUserId", "postedAt", "cancelledAt", "createdAt", "updatedAt")
       SELECT 'perf6_sc_' || g, '${SHOP}', g, 'ALL', CASE WHEN g % 5 = 0 THEN 'CANCELLED' ELSE 'POSTED' END, '${USER}',
              CASE WHEN g % 5 = 0 THEN NULL ELSE '${USER}' END, CASE WHEN g % 5 = 0 THEN NULL ELSE now() - (300 - g) * interval '3 days' END,
              CASE WHEN g % 5 = 0 THEN now() - (300 - g) * interval '3 days' END, now() - (300 - g) * interval '3 days', now()
       FROM generate_series(1, 300) g`,
    );
    await step(
      'register',
      `INSERT INTO registers (id, "shopId", "locationId", name, "updatedAt") VALUES ('perf6_reg', '${SHOP}', '${loc}', 'Front till', now())`,
    );
    // One session a day for 1,100 days (the newest still open), cash variance -3000..+2900.
    await step(
      'register sessions',
      `INSERT INTO register_sessions (id, "shopId", "registerId", number, status, "openedByUserId", "openedAt", "openingFloatMinor", "businessDateOpened",
                                      "closedByUserId", "closedAt", "expectedCashMinor", "countedCashMinor", "overShortMinor", "leftInDrawerMinor", "zReport")
       SELECT 'perf6_rs_' || g, '${SHOP}', 'perf6_reg', g, CASE WHEN g = ${SESSIONS} THEN 'OPEN' ELSE 'CLOSED' END, '${USER}',
              date_trunc('day', now()) - (${SESSIONS} - g) * interval '1 day' + interval '9 hours', 10000,
              (date_trunc('day', now()) - (${SESSIONS} - g) * interval '1 day')::date,
              CASE WHEN g < ${SESSIONS} THEN '${USER}' END,
              CASE WHEN g < ${SESSIONS} THEN date_trunc('day', now()) - (${SESSIONS} - g) * interval '1 day' + interval '18 hours' END,
              CASE WHEN g < ${SESSIONS} THEN 50000 END, CASE WHEN g < ${SESSIONS} THEN 50000 + (g % 60 - 30) * 100 END,
              CASE WHEN g < ${SESSIONS} THEN (g % 60 - 30) * 100 END, CASE WHEN g < ${SESSIONS} THEN 10000 END,
              CASE WHEN g < ${SESSIONS} THEN '{}'::jsonb END
       FROM generate_series(1, ${SESSIONS}) g`,
    );
    // ~47 invoices a day over the 1,100 days, on the tickets' customers; 4% unpaid, 1% void.
    await step(
      'invoices',
      `INSERT INTO invoices (id, "shopId", number, "numberDisplay", "customerId", currency, "pricesIncludeTax", "grossSubtotalMinor", "lineDiscountMinor",
                             "subtotalMinor", "taxTotalMinor", "totalMinor", "depositsAppliedMinor", "sessionId", "registerId", "businessDate", "issuedAt",
                             "createdByUserId", "unpaidReason", "voidedAt", "voidedByUserId", "voidReason")
       SELECT 'perf6_inv_' || g, '${SHOP}', g, 'INV-' || lpad(g::text, 5, '0'), 'perf_c_' || (1 + g % 50000), 'USD', false,
              t, 0, t, 0, t, CASE WHEN g % 25 = 0 OR g % 100 = 1 THEN 0 ELSE t END,
              'perf6_rs_' || d, 'perf6_reg', (date_trunc('day', now()) - (${SESSIONS} - d) * interval '1 day')::date,
              date_trunc('day', now()) - (${SESSIONS} - d) * interval '1 day' + interval '10 hours' + (g % 47) * interval '10 minutes',
              '${USER}', CASE WHEN g % 25 = 0 THEN 'PAY_NEXT_VISIT' END,
              CASE WHEN g % 100 = 1 THEN now() END, CASE WHEN g % 100 = 1 THEN '${USER}' END, CASE WHEN g % 100 = 1 THEN 'WRONG_ITEMS' END
       FROM (SELECT g, 2500 + (g % 300) * 100 AS t, 1 + ((g - 1) * ${SESSIONS - 1}) / ${INVOICES} AS d FROM generate_series(1, ${INVOICES}) g) x`,
    );
    await step(
      'credit notes',
      `INSERT INTO refunds (id, "shopId", kind, number, "numberDisplay", "invoiceId", "customerId", reason, "netMinor", "taxMinor", "totalMinor", "paidOutMinor",
                            "sessionId", "registerId", "businessDate", "createdByUserId", "createdAt")
       SELECT 'perf6_cn_' || i.number, i."shopId", 'INVOICE', i.number, 'CN-' || lpad(i.number::text, 5, '0'), i.id, i."customerId", 'PRICE_ADJUSTMENT',
              1000, 0, 1000, 1000, i."sessionId", i."registerId", i."businessDate", '${USER}', i."issuedAt" + interval '1 hour'
       FROM invoices i WHERE i."shopId" = '${SHOP}' AND i.id LIKE 'perf6_%' AND i.number % 35 = 2`,
    );
    await prisma.$executeRawUnsafe(
      'VACUUM ANALYZE tickets, products, stock_levels, stock_movements, stock_counts, register_sessions, invoices, refunds',
    );
    console.log(`[seed:perf:s6] done in ${((Date.now() - t0) / 1000).toFixed(0)} s (shop ${SHOP})`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
