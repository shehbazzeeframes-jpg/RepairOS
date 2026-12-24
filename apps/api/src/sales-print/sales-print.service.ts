import { Inject, Injectable } from '@nestjs/common';
import {
  type DocumentPaper,
  hasPermission,
  type SalesPrintData,
  SalesPrintLogInput,
  type SalesPrintLogResponse,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { apiError, forbidden, notFound } from '../common/errors';
import { FileStorageService } from '../files/storage.service';
import { PrismaService } from '../prisma/prisma.service';
import { PUBLIC_LINKS, type PublicLinkProvider } from '../quotes/public-links';
import {
  creditNotePrintData,
  invoicePrintData,
  invoiceTicketIds,
  loadPrintCtx,
  paymentPrintData,
  type PrintDeps,
  zReportPrintData,
} from './sales-print-read';

export type SalesPrintLogParsed = ReturnType<typeof SalesPrintLogInput.parse>;

/** `sales_document_prints.document` (CHECK) = the print model's `document`. */
export type SalesPrintTarget = 'invoice' | 'credit_note' | 'payment' | 'register_session';
type StoredDocument = 'invoice' | 'credit_note' | 'deposit_receipt' | 'payment_receipt' | 'z_report';

/**
 * Sprint 5 print data and print log (story §8 PR1–PR2, E30, screen spec §13). Print data is read-only; the web print
 * view calls `print-log` when it opens, which records the print (`sales_document_prints`, append-only) so every later
 * print of the same document says COPY. Printing a ticket invoice also writes the ticket timeline `printed` (PR1.4).
 */
@Injectable()
export class SalesPrintService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(PUBLIC_LINKS) private readonly links: PublicLinkProvider,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  private deps(): PrintDeps {
    return { storage: this.storage, links: this.links, withLogo: true };
  }

  /**
   * Register sessions: `reports.view`, or `register.operate` for a session the caller closed (its Z-report). The live
   * X-report shows expected cash, so it needs `reports.view` (G29).
   */
  private async checkSession(tx: ScopedTx, actor: Actor, sessionId: string): Promise<string> {
    const s = await tx.registerSession.findFirst({ where: { id: sessionId }, select: { status: true, closedByUserId: true } });
    if (!s) throw notFound();
    if (hasPermission(actor.role, 'reports.view')) return s.status;
    if (s.status === 'CLOSED' && s.closedByUserId === actor.userId) return s.status;
    throw forbidden(s.status === 'CLOSED' ? 'Only managers can print Z-reports of sessions closed by someone else' : 'Only managers can print the X-report of an open session');
  }

  private async storedDocument(tx: ScopedTx, target: SalesPrintTarget, id: string): Promise<StoredDocument> {
    if (target === 'invoice') return 'invoice';
    if (target === 'credit_note') return 'credit_note';
    if (target === 'register_session') return 'z_report';
    const p = await tx.payment.findFirst({ where: { id }, select: { kind: true } });
    if (!p || (p.kind !== 'DEPOSIT' && p.kind !== 'SALE')) throw notFound();
    return p.kind === 'DEPOSIT' ? 'deposit_receipt' : 'payment_receipt';
  }

  /**
   * `opts.live` (register sessions, `?live=1`): the X-report of an OPEN session. Without it an open session has no
   * Z-report yet (409 REGISTER_SESSION_OPEN); a CLOSED session always returns its stored Z-report (SalesPrintQuery).
   */
  async printData(actor: Actor, target: SalesPrintTarget, id: string, paper: DocumentPaper | undefined, opts: { live?: boolean } = {}, now = new Date()): Promise<SalesPrintData> {
    return this.db(actor).tx(async (tx) => {
      if (target === 'register_session') {
        const status = await this.checkSession(tx, actor, id);
        if (status !== 'CLOSED' && !opts.live) {
          throw apiError('REGISTER_SESSION_OPEN', undefined, 'This session is still open: print its X-report, or close it to print the Z-report.');
        }
      }
      const ctx = await loadPrintCtx(tx, actor.shopId, this.deps());
      const p = paper ?? ctx.defaultPaper;
      const document = await this.storedDocument(tx, target, id);
      const copy = (await tx.salesDocumentPrint.count({ where: { document, documentId: id } })) > 0;
      switch (target) {
        case 'invoice':
          return invoicePrintData(tx, ctx, this.deps(), id, p, copy, now);
        case 'credit_note':
          return creditNotePrintData(tx, ctx, id, p, copy, now);
        case 'payment':
          return paymentPrintData(tx, ctx, id, p, copy, now);
        case 'register_session':
          return zReportPrintData(tx, ctx, id, p, copy, now);
      }
    });
  }

  /** E30: records one print; copy 1 = the original. The X-report of an open session is never recorded. */
  async log(actor: Actor, target: SalesPrintTarget, id: string, input: SalesPrintLogParsed, now = new Date()): Promise<SalesPrintLogResponse> {
    return this.db(actor).tx(async (tx) => {
      if (target === 'register_session') {
        await this.checkSession(tx, actor, id);
        const s = await tx.registerSession.findFirst({ where: { id }, select: { status: true } });
        if (s?.status !== 'CLOSED') return { copy: 1 };
      } else if (!(await this.exists(tx, target, id))) throw notFound();
      const document = await this.storedDocument(tx, target, id);
      // Serialise prints of one document so copy numbers stay unique (the unique index is the backstop).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`sales_print:${document}:${id}`}, 0))`;
      const last = await tx.salesDocumentPrint.findFirst({ where: { document, documentId: id }, orderBy: { copy: 'desc' }, select: { copy: true } });
      const copy = (last?.copy ?? 0) + 1;
      await tx.salesDocumentPrint.create({
        data: { shopId: actor.shopId, document, documentId: id, format: input.format, copy, copies: input.copies, createdByUserId: actor.userId, createdAt: now },
      });
      if (document === 'invoice') {
        for (const ticketId of await invoiceTicketIds(tx, id)) {
          await tx.ticketEvent.create({
            data: { shopId: actor.shopId, ticketId, actorUserId: actor.userId, type: 'printed', data: { document: 'invoice', format: input.format, copy, copies: input.copies }, createdAt: now },
          });
        }
      }
      return { copy };
    });
  }

  private async exists(tx: ScopedTx, target: Exclude<SalesPrintTarget, 'register_session'>, id: string): Promise<boolean> {
    if (target === 'invoice') return (await tx.invoice.count({ where: { id } })) > 0;
    if (target === 'credit_note') return (await tx.refund.count({ where: { id } })) > 0;
    return (await tx.payment.count({ where: { id } })) > 0;
  }
}
