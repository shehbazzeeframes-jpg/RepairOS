/**
 * Story §10.1 / contract ask 14: the dashboard `sales` block (with `pos.sell`; `salesToday` only with `reports.view`).
 * Called by `TicketQueryService.dashboard` inside its transaction.
 */
import { type DashboardSales, hasPermission } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { localDateOf } from '../common/time';
import { isStaleSession, people, personOf } from './session-read';

export async function dashboardSales(
  tx: ScopedTx,
  actor: Actor,
  timezone: string,
  now = new Date(),
): Promise<DashboardSales | undefined> {
  if (!hasPermission(actor.role, 'pos.sell')) return undefined;
  const registers = await tx.register.findMany({
    where: { archivedAt: null },
    select: { id: true, name: true },
  });
  registers.sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id),
  );
  const open = await tx.registerSession.findMany({
    where: { status: 'OPEN', registerId: { in: registers.map((r) => r.id) } },
  });
  const names = await people(
    tx,
    open.map((s) => s.openedByUserId),
  );
  const openBy = new Map(open.map((s) => [s.registerId, s]));

  const [owed] = await tx.$queryRaw<{ count: number; total: bigint | number }[]>`
    SELECT count(*)::int AS "count", coalesce(sum("balanceDueMinor"), 0)::bigint AS "total" FROM "invoices"
     WHERE "shopId" = app_current_shop_id() AND "voidedAt" IS NULL AND "balanceDueMinor" > 0`;
  // "4 paid · 2 to pay": ready tickets by payment state (REFUNDED counts as neither).
  const [ready] = await tx.$queryRaw<{ paid: number; toPay: number }[]>`
    SELECT count(*) FILTER (WHERE "paymentState" = 'PAID')::int AS "paid",
           count(*) FILTER (WHERE "paymentState" IN ('NONE', 'DEPOSIT', 'BALANCE_DUE'))::int AS "toPay"
      FROM "tickets" WHERE "shopId" = app_current_shop_id() AND "statusCategory" = 'READY'`;

  const out: DashboardSales = {
    registers: registers.map((r) => {
      const s = openBy.get(r.id);
      return {
        id: r.id,
        name: r.name,
        status: s ? 'OPEN' : 'CLOSED',
        openedAt: s?.openedAt.toISOString() ?? null,
        openedByName: s ? personOf(names, s.openedByUserId).first : null,
        isStale: s ? isStaleSession(s, now) : false,
      };
    }),
    balanceDue: { count: Number(owed?.count ?? 0), totalMinor: Number(owed?.total ?? 0) },
    ready: { paid: Number(ready?.paid ?? 0), toPay: Number(ready?.toPay ?? 0) },
  };
  if (hasPermission(actor.role, 'reports.view')) {
    // G14: invoices issued today (non-void) − invoice refunds issued today, by the shop-local business date (E33).
    const today = localDateOf(now, timezone);
    const [inv] = await tx.$queryRaw<{ count: number; total: bigint | number }[]>`
      SELECT count(*)::int AS "count", coalesce(sum("totalMinor"), 0)::bigint AS "total" FROM "invoices"
       WHERE "shopId" = app_current_shop_id() AND "businessDate" = ${today}::date AND "voidedAt" IS NULL`;
    const [ref] = await tx.$queryRaw<{ total: bigint | number }[]>`
      SELECT coalesce(sum("totalMinor"), 0)::bigint AS "total" FROM "refunds"
       WHERE "shopId" = app_current_shop_id() AND "businessDate" = ${today}::date AND "kind" = 'INVOICE'`;
    const refunds = Number(ref?.total ?? 0);
    out.salesToday = {
      netMinor: Number(inv?.total ?? 0) - refunds,
      count: Number(inv?.count ?? 0),
      refundsMinor: refunds,
    };
  }
  return out;
}
