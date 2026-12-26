/**
 * Story §10.1 / contract ask 14: the dashboard `sales` block (with `pos.sell`; `salesToday` only with `reports.view`).
 * Called by `TicketQueryService.dashboard` inside its transaction.
 */
import { type DashboardSales, hasPermission } from '@repairos/contracts';
import { Prisma, type ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { localDateOf } from '../common/time';
import { FORMER_MEMBER, firstName, isStaleSession } from './session-read';

export async function dashboardSales(
  tx: ScopedTx,
  actor: Actor,
  timezone: string,
  now = new Date(),
): Promise<DashboardSales | undefined> {
  if (!hasPermission(actor.role, 'pos.sell')) return undefined;
  const withSalesToday = hasPermission(actor.role, 'reports.view');
  // G14: invoices issued today (non-void) − invoice refunds issued today, by the shop-local business date (E33).
  const today = localDateOf(now, timezone);
  const salesToday = withSalesToday
    ? Prisma.sql`,
           (SELECT count(*)::int FROM "invoices"
             WHERE "shopId" = app_current_shop_id() AND "businessDate" = ${today}::date AND "voidedAt" IS NULL) AS "todayCount",
           (SELECT coalesce(sum("totalMinor"), 0)::bigint FROM "invoices"
             WHERE "shopId" = app_current_shop_id() AND "businessDate" = ${today}::date AND "voidedAt" IS NULL) AS "todayTotal",
           (SELECT coalesce(sum("totalMinor"), 0)::bigint FROM "refunds"
             WHERE "shopId" = app_current_shop_id() AND "businessDate" = ${today}::date AND "kind" = 'INVOICE') AS "todayRefunds"`
    : Prisma.empty;
  // BF3: registers, their open session and opener, the balance-due and ready-for-pickup counts and (PERF-01) today's
  // sales and refunds in one statement.
  const [row] = await tx.$queryRaw<
    {
      registers: { id: string; name: string; openedAt: string | null; openerName: string | null; hasOpener: boolean }[];
      owedCount: number;
      owedTotal: bigint | number;
      paid: number;
      toPay: number;
      todayCount?: number;
      todayTotal?: bigint | number;
      todayRefunds?: bigint | number;
    }[]
  >`
    WITH regs AS (
      SELECT r."id", r."name", (rs."openedAt" AT TIME ZONE 'UTC') AS "openedAt", u."name" AS "openerName", (m."userId" IS NOT NULL) AS "hasOpener"
        FROM "registers" r
        LEFT JOIN "register_sessions" rs ON rs."shopId" = r."shopId" AND rs."registerId" = r."id" AND rs."status" = 'OPEN'
        LEFT JOIN "memberships" m ON m."shopId" = r."shopId" AND m."userId" = rs."openedByUserId"
        LEFT JOIN "users" u ON u."id" = m."userId"
       WHERE r."shopId" = app_current_shop_id() AND r."archivedAt" IS NULL
    )
    SELECT (SELECT coalesce(json_agg(regs), '[]'::json) FROM regs) AS "registers",
           i."count" AS "owedCount", i."total" AS "owedTotal", t."paid", t."toPay"${salesToday}
      FROM (SELECT count(*)::int AS "count", coalesce(sum("balanceDueMinor"), 0)::bigint AS "total" FROM "invoices"
             WHERE "shopId" = app_current_shop_id() AND "voidedAt" IS NULL AND "balanceDueMinor" > 0) i,
           -- "4 paid · 2 to pay": ready tickets by payment state (REFUNDED counts as neither).
           (SELECT count(*) FILTER (WHERE "paymentState" = 'PAID')::int AS "paid",
                   count(*) FILTER (WHERE "paymentState" IN ('NONE', 'DEPOSIT', 'BALANCE_DUE'))::int AS "toPay"
              FROM "tickets" WHERE "shopId" = app_current_shop_id() AND "statusCategory" = 'READY') t`;
  const registers = [...(row?.registers ?? [])].sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
  );
  const owed = { count: row?.owedCount ?? 0, total: row?.owedTotal ?? 0 };
  const ready = { paid: row?.paid ?? 0, toPay: row?.toPay ?? 0 };

  const out: DashboardSales = {
    registers: registers.map((r) => {
      const openedAt = r.openedAt ? new Date(r.openedAt) : null;
      return {
        id: r.id,
        name: r.name,
        status: openedAt ? 'OPEN' : 'CLOSED',
        openedAt: openedAt?.toISOString() ?? null,
        openedByName: openedAt ? (r.hasOpener ? firstName(r.openerName) : FORMER_MEMBER) : null,
        isStale: openedAt ? isStaleSession({ status: 'OPEN', openedAt }, now) : false,
      };
    }),
    balanceDue: { count: Number(owed?.count ?? 0), totalMinor: Number(owed?.total ?? 0) },
    ready: { paid: Number(ready?.paid ?? 0), toPay: Number(ready?.toPay ?? 0) },
  };
  if (withSalesToday) {
    const refunds = Number(row?.todayRefunds ?? 0);
    out.salesToday = {
      netMinor: Number(row?.todayTotal ?? 0) - refunds,
      count: Number(row?.todayCount ?? 0),
      refundsMinor: refunds,
    };
  }
  return out;
}
