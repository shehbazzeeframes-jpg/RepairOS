/**
 * Sprint 4 §3 (C3): stock moves of ticket part lines, called by the line writes, check-in, cancel and reopen while
 * they hold the ticket row lock. Products and stock levels are the last row locks of every ticket path (after the
 * device at check-in and on cancel); only check-in's ticket-number counter comes after them, as its very last statement
 * (PERF-07, a leaf lock). So ticket and inventory paths never form a cycle (packages/db/README.md "Sprint 4 lock order
 * additions").
 */
import { hasPermission, type Role, type StockWarning } from '@repairos/contracts';
import { type AppliedStockMovement, applyStockMovements, InsufficientStockError, type ScopedTx } from '@repairos/db';
import { forbidden } from '../common/errors';
import { insufficientStock, rethrowStockRace } from './stock-write';

/**
 * Review S4-7 (story §0, C17): a ticket write that moves stock (adding a tracked part, check-in with parts, changing
 * the quantity of or removing a line that took stock) needs `inventory.use_parts` on top of `tickets.edit`.
 * Cancel/reopen returning or re-taking parts are governed by `tickets.cancel` / reopen and are not checked here.
 */
export function requireUseParts(actor: { role: Role | null }): void {
  if (!hasPermission(actor.role, 'inventory.use_parts')) throw forbidden('Your role does not allow using stocked parts on tickets.');
}

export interface TicketStockMove {
  itemId: string;
  productId: string;
  /** Signed: negative = TICKET_USE, positive = TICKET_RETURN. */
  quantity: number;
}

export interface TicketStockContext {
  shopId: string;
  userId: string | null;
  ticketId: string;
  /** Settings → Inventory "Prevent selling below zero" (adds and increases only; never reopen, C23). */
  preventNegative: boolean;
  /** Lines that consumed stock earlier move even if tracking is off now (frozen on-hand, PD4.3). */
  allowUntracked: boolean;
  note?: string | null;
}

/**
 * Writes TICKET_USE / TICKET_RETURN movements for the moves (one helper call, so a service's included parts are
 * refused together: 409 INSUFFICIENT_STOCK lists every short part). Returns the applied movements by item id and the
 * STOCK_NEGATIVE warnings for products that end below zero after taking stock out.
 */
export async function applyTicketStock(
  tx: ScopedTx,
  ctx: TicketStockContext,
  moves: readonly TicketStockMove[],
  names: Map<string, string>,
): Promise<{ byItem: Map<string, AppliedStockMovement>; warnings: StockWarning[] }> {
  const real = moves.filter((m) => m.quantity !== 0);
  if (real.length === 0) return { byItem: new Map(), warnings: [] };
  let applied: AppliedStockMovement[];
  try {
    applied = await applyStockMovements(
      tx,
      { shopId: ctx.shopId, userId: ctx.userId, preventNegative: ctx.preventNegative, allowUntracked: ctx.allowUntracked },
      real.map((m) => ({
        productId: m.productId,
        kind: m.quantity < 0 ? ('TICKET_USE' as const) : ('TICKET_RETURN' as const),
        quantity: m.quantity,
        ticketId: ctx.ticketId,
        ticketItemId: m.itemId,
        note: ctx.note ?? null,
      })),
    );
  } catch (e) {
    if (e instanceof InsufficientStockError) insufficientStock(e, names);
    rethrowStockRace(e);
  }
  const byItem = new Map<string, AppliedStockMovement>();
  real.forEach((m, i) => byItem.set(m.itemId, applied[i]!));
  const lastByProduct = new Map<string, AppliedStockMovement>();
  for (const a of applied) lastByProduct.set(a.productId, a);
  const tookOut = new Set(applied.filter((a) => a.quantity < 0).map((a) => a.productId));
  const warnings: StockWarning[] = [...lastByProduct.values()]
    .filter((a) => tookOut.has(a.productId) && a.onHandAfter < 0)
    .map((a) => ({ code: 'STOCK_NEGATIVE' as const, productId: a.productId, name: names.get(a.productId) ?? '', onHandAfter: a.onHandAfter }));
  return { byItem, warnings };
}

/** The shop's "Prevent selling below zero" setting. */
export async function preventNegativeStock(tx: ScopedTx): Promise<boolean> {
  return (await tx.shopInventorySettings.findFirst({ select: { preventNegativeStock: true } }))?.preventNegativeStock ?? false;
}
