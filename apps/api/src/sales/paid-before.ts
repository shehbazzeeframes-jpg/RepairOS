import { PAID_BEFORE_REPAIROS_LABEL, PAID_BEFORE_REPAIROS_METHOD_KEY } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { apiError } from '../common/errors';
import { fmtMoney, type MoneyFormat, type SalesSettingsRow, type TenderRow } from './money';

/**
 * Sprint 7 review N6: the "Paid before RepairOS" Other method (systemKey PAID_BEFORE_REPAIROS, created by the first
 * ticket import with deposits) only settles money the previous system already took: it is allowed only against
 * tickets with an imported deposit (`importedDepositMinor`), and never above what is left of it. "Left" = the sum of
 * the tickets' imported deposits minus the net (refunds/returns through the same method give it back) of every payment
 * already recorded with that method on those tickets (deposits) or on invoices that bill them.
 *
 * Call it inside the money transaction, after the tickets are locked (checkout, deposit and invoice payment lock them
 * FOR NO KEY UPDATE), so two requests for the same ticket can't both use the same deposit. 409
 * PAID_BEFORE_NOT_ALLOWED `{ maxMinor }`.
 */
export async function assertPaidBeforeWithinImportedDeposit(
  tx: ScopedTx,
  settings: SalesSettingsRow,
  rows: readonly Pick<TenderRow, 'otherMethodId' | 'amountMinor'>[],
  ticketIds: readonly string[],
  money: MoneyFormat,
): Promise<void> {
  const methodIds = settings.otherPaymentMethods.filter((m) => m.systemKey === PAID_BEFORE_REPAIROS_METHOD_KEY).map((m) => m.id);
  if (!methodIds.length) return;
  const asked = rows.filter((r) => r.otherMethodId && methodIds.includes(r.otherMethodId)).reduce((sum, r) => sum + r.amountMinor, 0);
  if (asked <= 0) return;
  const ids = [...new Set(ticketIds)];
  let left = 0;
  if (ids.length) {
    const tickets = await tx.ticket.findMany({ where: { id: { in: ids } }, select: { importedDepositMinor: true } });
    const imported = tickets.reduce((sum, t) => sum + (t.importedDepositMinor ?? 0), 0);
    if (imported > 0) {
      const invoiceIds = (await tx.invoiceLine.findMany({ where: { ticketId: { in: ids } }, select: { invoiceId: true }, distinct: ['invoiceId'] })).map((l) => l.invoiceId);
      const used = await tx.payment.aggregate({
        _sum: { amountMinor: true },
        where: { otherMethodId: { in: methodIds }, OR: [{ ticketId: { in: ids } }, ...(invoiceIds.length ? [{ invoiceId: { in: invoiceIds } }] : [])] },
      });
      left = Math.max(0, imported - (used._sum.amountMinor ?? 0));
    }
  }
  if (asked <= left) return;
  const message =
    left === 0
      ? `“${PAID_BEFORE_REPAIROS_LABEL}” can only be used for a repair imported with a deposit that hasn't been taken yet.`
      : `Only ${fmtMoney(left, money)} of the imported deposit is left to take with “${PAID_BEFORE_REPAIROS_LABEL}”.`;
  throw apiError('PAID_BEFORE_NOT_ALLOWED', undefined, message, { maxMinor: left });
}
