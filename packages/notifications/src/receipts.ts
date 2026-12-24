import type { MessageTrigger } from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';

/**
 * Sprint 5 receipt emails (story §8 PR3, E31, R2): one `Message` per send, channel EMAIL, trigger INVOICE / CREDIT_NOTE /
 * DEPOSIT_RECEIPT / PAYMENT_RECEIPT, linked to the invoice, credit note (`refundId`) or payment instead of a ticket.
 * Inserted QUEUED (transactional: no consent, no quiet hours, no SMS quota); the caller dispatches it after the commit
 * (`NotifyService.dispatch`) and the worker's scheduler sends it otherwise. `NotificationEngine.sendMessage` sends the
 * stored `html` with `body` as the text alternative, with the usual retries, delivery status, dev file outbox and
 * staging recorder. A typed walk-in address is stored only on the message (never on a customer).
 */
export type ReceiptTrigger = Extract<MessageTrigger, 'INVOICE' | 'CREDIT_NOTE' | 'DEPOSIT_RECEIPT' | 'PAYMENT_RECEIPT'>;

export interface ReceiptMessageInput {
  trigger: ReceiptTrigger;
  invoiceId?: string | null;
  refundId?: string | null;
  paymentId?: string | null;
  /** The invoice's customer when linked (erase then redacts the message), else null (walk-in). */
  customerId: string | null;
  to: string;
  subject: string;
  text: string;
  html: string;
  sentByUserId: string | null;
}

export async function insertReceiptMessage(tx: ScopedTx, shopId: string, input: ReceiptMessageInput, now = new Date()): Promise<string> {
  const m = await tx.message.create({
    data: {
      shopId,
      ticketId: null,
      customerId: input.customerId,
      direction: 'OUTBOUND',
      channel: 'EMAIL',
      trigger: input.trigger,
      invoiceId: input.invoiceId ?? null,
      refundId: input.refundId ?? null,
      paymentId: input.paymentId ?? null,
      delivery: 'AUTOMATIC',
      to: input.to,
      subject: input.subject,
      body: input.text,
      html: input.html,
      status: 'QUEUED',
      nextAttemptAt: now,
      sentByUserId: input.sentByUserId,
      createdAt: now,
    },
    select: { id: true },
  });
  return m.id;
}
