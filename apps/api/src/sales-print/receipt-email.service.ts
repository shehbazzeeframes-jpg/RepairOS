import { Inject, Injectable } from '@nestjs/common';
import { apiError } from '../common/errors';
import { type InvoiceEmailedData, maskEmail, type SalesDocumentKind, type SendDocumentEmailResponse } from '@repairos/contracts';
import { afterCommit, type ScopedTx, type TenantContext } from '@repairos/db';
import { creditNoteEmail, depositReceiptEmail, invoiceEmail, paymentReceiptEmail, type RenderedEmail } from '@repairos/email';
import { insertReceiptMessage, type ReceiptTrigger } from '@repairos/notifications';
import { notFound } from '../common/errors';
import { FileStorageService } from '../files/storage.service';
import { NotifyService } from '../notifications/notify.service';
import { PrismaService } from '../prisma/prisma.service';
import { PUBLIC_LINKS, type PublicLinkProvider } from '../quotes/public-links';
import { creditNotePrintData, invoicePrintData, invoiceTicketIds, loadPrintCtx, paymentPrintData, type PrintDeps } from './sales-print-read';

/** Which document to email: an invoice, a credit note / refund receipt, or a deposit / later-payment receipt. */
export type ReceiptEmailTarget = { invoiceId: string } | { refundId: string } | { paymentId: string };

export interface ReceiptEmailOptions {
  /** Typed at the counter (walk-in or another address); never saved to a customer. Default: the customer's email. */
  to?: string | null;
}

/** A send to the same address within this window returns the earlier message (double click, Wi-Fi retry). */
export const RECEIPT_EMAIL_DEDUPE_MS = 60_000;

/**
 * Receipt emails (story §8 PR3, E31). One `Message` per send (channel EMAIL, trigger INVOICE / CREDIT_NOTE /
 * DEPOSIT_RECEIPT / PAYMENT_RECEIPT, linked to the invoice / credit note / payment; `ticketId` null), rendered from the
 * same full-page print model as the paper (`@repairos/email` templates), sent after the commit through the Sprint 3
 * pipeline (retries, delivery status, dev outbox, staging recorder). Ticket invoices, deposits and credit notes of a
 * ticket add `invoice_emailed` to the ticket timeline.
 *
 * Checkout / deposit / refund code calls `enqueueReceiptEmail(ctx, target, { to })` AFTER its transaction committed
 * (its own transaction; a failure never undoes the sale), or `queueInTx(tx, ctx, target, opts)` inside its money
 * transaction (the message then commits or rolls back with the sale and is dispatched after the commit).
 */
@Injectable()
export class ReceiptEmailService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(PUBLIC_LINKS) private readonly links: PublicLinkProvider,
    @Inject(NotifyService) private readonly notify: NotifyService,
  ) {}

  private deps(): PrintDeps {
    return { storage: this.storage, links: this.links, withLogo: false };
  }

  /** In its own transaction (call after the sale committed). Throws `EMAIL_REQUIRED` when there is no address. */
  async enqueueReceiptEmail(ctx: TenantContext, target: ReceiptEmailTarget, opts: ReceiptEmailOptions = {}, now = new Date()): Promise<SendDocumentEmailResponse> {
    return this.prisma.forShop(ctx).tx((tx) => this.queueInTx(tx, ctx, target, opts, now));
  }

  /** Inside the caller's tenant transaction; the send is dispatched after that transaction commits. */
  async queueInTx(tx: ScopedTx, ctx: TenantContext, target: ReceiptEmailTarget, opts: ReceiptEmailOptions = {}, now = new Date()): Promise<SendDocumentEmailResponse> {
    const doc = await this.resolve(tx, target);
    const to = (opts.to?.trim() || (await this.customerEmail(tx, doc.customerId)) || '').toLowerCase();
    if (!to) throw apiError('EMAIL_REQUIRED');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`receipt_email:${doc.documentId}`}, 0))`;
    const recent = await tx.message.findFirst({
      where: { ...doc.link, trigger: doc.trigger, to, createdAt: { gte: new Date(now.getTime() - RECEIPT_EMAIL_DEDUPE_MS) } },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });
    if (recent) return { messageId: recent.id, toMasked: maskEmail(to) };

    const pctx = await loadPrintCtx(tx, ctx.shopId, this.deps());
    let email: RenderedEmail;
    let numberDisplay: string | null;
    if (doc.kind === 'invoice') {
      const d = await invoicePrintData(tx, pctx, this.deps(), doc.documentId, 'FULL_PAGE', false, now);
      email = invoiceEmail(d);
      numberDisplay = d.numberDisplay;
    } else if (doc.kind === 'credit_note') {
      const d = await creditNotePrintData(tx, pctx, doc.documentId, 'FULL_PAGE', false, now);
      email = creditNoteEmail(d);
      numberDisplay = d.numberDisplay;
    } else {
      const d = await paymentPrintData(tx, pctx, doc.documentId, 'FULL_PAGE', false, now);
      email = d.document === 'deposit_receipt' ? depositReceiptEmail(d) : paymentReceiptEmail(d);
      numberDisplay = d.document === 'deposit_receipt' ? d.ticket.numberLabel : d.invoice.numberDisplay;
    }
    const messageId = await insertReceiptMessage(
      tx,
      ctx.shopId,
      { trigger: doc.trigger, ...doc.link, customerId: doc.customerId, to, subject: email.subject, text: email.text, html: email.html, sentByUserId: ctx.userId ?? null },
      now,
    );
    const toMasked = maskEmail(to);
    for (const ticketId of doc.ticketIds) {
      const data: InvoiceEmailedData = { document: doc.kind, messageId, numberDisplay, toMasked };
      await tx.ticketEvent.create({ data: { shopId: ctx.shopId, ticketId, actorUserId: ctx.userId ?? null, type: 'invoice_emailed', data, createdAt: now } });
    }
    await afterCommit(() => this.notify.dispatch(ctx.shopId, [messageId]));
    return { messageId, toMasked };
  }

  private async customerEmail(tx: ScopedTx, customerId: string | null): Promise<string | null> {
    if (!customerId) return null;
    const c = await tx.customer.findFirst({ where: { id: customerId }, select: { email: true, erasedAt: true } });
    return c && !c.erasedAt ? c.email : null;
  }

  private async resolve(
    tx: ScopedTx,
    target: ReceiptEmailTarget,
  ): Promise<{
    kind: SalesDocumentKind;
    trigger: ReceiptTrigger;
    documentId: string;
    link: { invoiceId: string } | { refundId: string } | { paymentId: string };
    customerId: string | null;
    ticketIds: string[];
  }> {
    if ('invoiceId' in target) {
      const inv = await tx.invoice.findFirst({ where: { id: target.invoiceId }, select: { id: true, customerId: true } });
      if (!inv) throw apiError('INVOICE_NOT_FOUND');
      return { kind: 'invoice', trigger: 'INVOICE', documentId: inv.id, link: { invoiceId: inv.id }, customerId: inv.customerId, ticketIds: await invoiceTicketIds(tx, inv.id) };
    }
    if ('refundId' in target) {
      const r = await tx.refund.findFirst({ where: { id: target.refundId }, select: { id: true, customerId: true, invoiceId: true, ticketId: true } });
      if (!r) throw notFound();
      const ticketIds = r.ticketId ? [r.ticketId] : r.invoiceId ? await invoiceTicketIds(tx, r.invoiceId) : [];
      return { kind: 'credit_note', trigger: 'CREDIT_NOTE', documentId: r.id, link: { refundId: r.id }, customerId: r.customerId, ticketIds };
    }
    const p = await tx.payment.findFirst({ where: { id: target.paymentId }, select: { id: true, kind: true, customerId: true, ticketId: true, invoiceId: true } });
    if (!p || (p.kind !== 'DEPOSIT' && p.kind !== 'SALE')) throw notFound();
    if (p.kind === 'DEPOSIT') {
      return { kind: 'deposit_receipt', trigger: 'DEPOSIT_RECEIPT', documentId: p.id, link: { paymentId: p.id }, customerId: p.customerId, ticketIds: p.ticketId ? [p.ticketId] : [] };
    }
    const inv = await tx.invoice.findFirst({ where: { id: p.invoiceId! }, select: { customerId: true } });
    return { kind: 'payment_receipt', trigger: 'PAYMENT_RECEIPT', documentId: p.id, link: { paymentId: p.id }, customerId: p.customerId ?? inv?.customerId ?? null, ticketIds: await invoiceTicketIds(tx, p.invoiceId!) };
  }
}
