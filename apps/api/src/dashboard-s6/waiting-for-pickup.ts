/**
 * Sprint 6 "Waiting for pickup over 3 days" (story §P1.2, screen spec §13.2): READY tickets whose first ready is more
 * than WAITING_FOR_PICKUP_DAYS × 24 h ago, oldest first, top 5, with the total for "View all (12)". One statement
 * (served by tickets_first_ready_idx); customer and device are joined, never fetched per row.
 */
import { deviceLabel, formatTicketNumber, WAITING_FOR_PICKUP_DAYS, WAITING_FOR_PICKUP_LIST_SIZE, type WaitingForPickup } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { ShopInfo } from '../repair/read';
import { utcTs } from './business';

const DAY_MS = 86_400_000;

interface Row {
  id: string;
  number: number;
  firstReadyAt: Date;
  paymentState: string;
  customerName: string | null;
  brand: string | null;
  model: string | null;
  total: number;
}

export async function waitingForPickup(tx: ScopedTx, shop: ShopInfo, now: Date): Promise<WaitingForPickup> {
  const before = new Date(now.getTime() - WAITING_FOR_PICKUP_DAYS * DAY_MS);
  const rows = await tx.$queryRaw<Row[]>`
    SELECT t."id", t."number", t."firstReadyAt", t."paymentState",
           c."displayName" AS "customerName", d."brand", d."model",
           count(*) OVER ()::int AS "total"
      FROM "tickets" t
      LEFT JOIN "customers" c ON c."shopId" = t."shopId" AND c."id" = t."customerId"
      LEFT JOIN "devices" d ON d."shopId" = t."shopId" AND d."id" = t."deviceId"
     WHERE t."shopId" = ${shop.id} AND t."statusCategory" = 'READY' AND t."firstReadyAt" < ${utcTs(before)}
     ORDER BY t."firstReadyAt", t."id"
     LIMIT ${WAITING_FOR_PICKUP_LIST_SIZE}`;
  // count(*) OVER () runs before LIMIT; no row on the page means none at all, so no second statement.
  const total = rows[0]?.total ?? 0;
  return {
    items: rows.map((r) => ({
      ticketId: r.id,
      numberLabel: formatTicketNumber(shop.prefix, Number(r.number)),
      // Erased customers keep their anonymised display name ("Erased customer"), like the ticket list.
      customerName: r.customerName,
      deviceLabel: r.brand !== null && r.model !== null ? deviceLabel({ brand: r.brand, model: r.model }) : null,
      firstReadyAt: r.firstReadyAt.toISOString(),
      daysReady: Math.max(0, Math.floor((now.getTime() - r.firstReadyAt.getTime()) / DAY_MS)),
      paymentState: r.paymentState,
    })),
    total,
  };
}
