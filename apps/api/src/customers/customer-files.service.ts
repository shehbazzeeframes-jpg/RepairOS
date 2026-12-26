import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  CUSTOMER_EXPORT_FORMAT_VERSION,
  CUSTOMER_EXPORT_ZIP_LAYOUT,
  type CustomerExport,
  type CustomerExportFile,
  type CustomerExportJson,
  type CustomerExportManifest,
  customerExportFilePath,
  type ErasePreview,
  formatTicketNumber,
  type QuoteLineSnapshot,
  type QuoteTotals,
  withGrossSubtotal,
  type SignatureContext,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { ZipStream, type ZipSink } from '../common/zip';
import { FileStorageService } from '../files/storage.service';
import type { ShopInfo } from '../repair/read';

/**
 * Seam to the messaging side (phase B) for the customer export and the erase dialog: messages with bodies and
 * delivery status, message/link counts. Phase B provides it under `CUSTOMER_MESSAGING_DATA`; until then nothing.
 */
export interface CustomerMessagingData {
  exportMessages(tx: ScopedTx, customerId: string, ticketNumberById: Map<string, string>): Promise<CustomerExportJson['messages']>;
  previewCounts(tx: ScopedTx, customerId: string): Promise<{ messages: number; activePublicLinks: number }>;
}
export const CUSTOMER_MESSAGING_DATA = Symbol('CUSTOMER_MESSAGING_DATA');
export class NoCustomerMessagingData implements CustomerMessagingData {
  async exportMessages(): Promise<CustomerExportJson['messages']> {
    return [];
  }
  async previewCounts(): Promise<{ messages: number; activePublicLinks: number }> {
    return { messages: 0, activePublicLinks: 0 };
  }
}

interface PlannedFile {
  path: string;
  attachmentId: string;
  ticketNumber: string;
  kind: 'PHOTO' | 'SIGNATURE';
  contentType: 'image/jpeg' | 'image/png';
  storageKey: string;
  /** Stored size (the export's size cap is checked from these before anything is read). */
  byteSize: number;
  createdAt: Date;
}

export interface ExportPlan {
  json: CustomerExportJson;
  files: PlannedFile[];
  counts: { photos: number; signatures: number; messages: number; quoteDecisions: number; invoices: number; payments: number; creditNotes: number };
}

/** The customer export ran past its time budget after the response started (review SEC-09). */
export class ExportDeadlineError extends Error {
  override name = 'ExportDeadlineError';
}

/** Customer export ZIP and erase of files/decision data (story PH6, B17). */
/** What erased free text is replaced with (same marker as `app_erase_customer`). */
const ERASED_TEXT = '[erased]';

@Injectable()
export class CustomerFilesService {
  constructor(
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(CUSTOMER_MESSAGING_DATA) private readonly messaging: CustomerMessagingData,
  ) {}

  /** Sprint 3 part of customer.json + the files to put in the ZIP (inside the export's read transaction). */
  async plan(tx: ScopedTx, shop: ShopInfo, customerId: string, base: CustomerExport): Promise<ExportPlan> {
    const tickets = await tx.ticket.findMany({ where: { customerId }, select: { id: true, number: true } });
    const numberBy = new Map(tickets.map((t) => [t.id, formatTicketNumber(shop.prefix, t.number)]));
    const ids = tickets.map((t) => t.id);
    const [atts, revisions, decisions] = await Promise.all([
      tx.attachment.findMany({ where: { ticketId: { in: ids }, deletedAt: null, kind: { in: ['PHOTO', 'SIGNATURE'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      tx.quoteRevision.findMany({ where: { ticketId: { in: ids } }, orderBy: [{ createdAt: 'asc' }, { number: 'asc' }] }),
      tx.quoteDecision.findMany({ where: { ticketId: { in: ids } } }),
    ]);
    const terms = new Map(
      (await tx.termsVersion.findMany({ where: { id: { in: atts.map((a) => a.termsVersionId).filter((x): x is string => !!x) } }, select: { id: true, number: true } })).map((t) => [t.id, t.number]),
    );
    const decisionBy = new Map(decisions.map((d) => [d.revisionId, d]));
    const files: PlannedFile[] = atts.map((a) => {
      const ticketNumber = numberBy.get(a.ticketId!)!;
      const contentType = a.contentType as 'image/jpeg' | 'image/png';
      return { path: customerExportFilePath(ticketNumber, a.id, contentType), attachmentId: a.id, ticketNumber, kind: a.kind as 'PHOTO' | 'SIGNATURE', contentType, storageKey: a.storageKey, byteSize: a.byteSize, createdAt: a.createdAt };
    });
    const messages = await this.messaging.exportMessages(tx, customerId, numberBy);
    const sales = await this.exportSales(tx, customerId, numberBy);
    const json: CustomerExportJson = {
      ...base,
      formatVersion: CUSTOMER_EXPORT_FORMAT_VERSION,
      attachments: atts.map((a, i) => ({
        id: a.id,
        ticketNumber: numberBy.get(a.ticketId!)!,
        kind: a.kind as 'PHOTO' | 'SIGNATURE',
        visibility: a.visibility,
        caption: a.caption,
        containsPersonalData: a.containsPersonalData,
        signatureContext: (a.signatureContext as SignatureContext | null) ?? null,
        signerName: a.signerName,
        termsVersionNumber: a.termsVersionId ? (terms.get(a.termsVersionId) ?? null) : null,
        file: files[i]!.path,
        createdAt: a.createdAt.toISOString(),
      })),
      quotes: revisions.map((r) => {
        const snap = r.snapshot as unknown as { lines: QuoteLineSnapshot[]; totals: QuoteTotals };
        const d = decisionBy.get(r.id);
        return {
          ticketNumber: numberBy.get(r.ticketId)!,
          revision: r.number,
          lines: snap.lines.map(({ id: _id, ...rest }) => rest),
          totals: withGrossSubtotal(snap.totals, snap.lines),
          expiresAt: r.expiresAt.toISOString(),
          createdAt: r.createdAt.toISOString(),
          decision: d
            ? {
                decision: d.decision as 'APPROVED' | 'DECLINED',
                channel: d.channel as 'LINK' | 'PHONE' | 'IN_PERSON',
                via: (d.via as 'SMS' | null) ?? null,
                signerName: d.signerName,
                reason: d.reason,
                ip: d.ip,
                userAgent: d.userAgent,
                decidedAt: d.createdAt.toISOString(),
              }
            : null,
        };
      }),
      messages,
      ...sales,
    };
    return {
      json,
      files,
      counts: {
        photos: files.filter((f) => f.kind === 'PHOTO').length,
        signatures: files.filter((f) => f.kind === 'SIGNATURE').length,
        messages: messages.length,
        quoteDecisions: decisions.length,
        invoices: sales.invoices.length,
        payments: sales.payments.length,
        creditNotes: sales.creditNotes.length,
      },
    };
  }

  /**
   * Sprint 5 (§10.6, R4): the customer's invoices (bill-to snapshot + lines), payments (method, amount, last 4) and
   * credit notes. Ticket numbers of tickets of another customer on the same invoice are not shown (only this
   * customer's tickets are in `numberBy`).
   */
  private async exportSales(
    tx: ScopedTx,
    customerId: string,
    numberBy: Map<string, string>,
  ): Promise<Required<Pick<CustomerExportJson, 'invoices' | 'payments' | 'creditNotes'>>> {
    const [invoices, payments, refunds] = await Promise.all([
      tx.invoice.findMany({ where: { customerId }, orderBy: [{ issuedAt: 'asc' }, { number: 'asc' }] }),
      tx.payment.findMany({ where: { customerId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      tx.refund.findMany({ where: { customerId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    ]);
    const invoiceIds = [...new Set([...invoices.map((i) => i.id), ...payments.map((p) => p.invoiceId), ...refunds.map((r) => r.invoiceId)].filter((x): x is string => !!x))];
    const [lines, otherInvoices] = await Promise.all([
      tx.invoiceLine.findMany({ where: { invoiceId: { in: invoices.map((i) => i.id) } }, orderBy: [{ invoiceId: 'asc' }, { position: 'asc' }] }),
      tx.invoice.findMany({ where: { id: { in: invoiceIds } }, select: { id: true, numberDisplay: true } }),
    ]);
    const invoiceNumber = new Map(otherInvoices.map((i) => [i.id, i.numberDisplay]));
    const linesBy = new Map<string, typeof lines>();
    for (const l of lines) linesBy.set(l.invoiceId, [...(linesBy.get(l.invoiceId) ?? []), l]);
    const dateOnly = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
    return {
      invoices: invoices.map((i) => {
        const ls = linesBy.get(i.id) ?? [];
        return {
          numberDisplay: i.numberDisplay,
          issuedAt: i.issuedAt.toISOString(),
          status: i.status as NonNullable<CustomerExportJson['invoices']>[number]['status'],
          currency: i.currency,
          billToName: i.billToName,
          billToAddress: i.billToAddress,
          billToEmail: i.billToEmail,
          buyerTaxId: i.buyerTaxId,
          ticketNumbers: [...new Set(ls.map((l) => (l.ticketId ? numberBy.get(l.ticketId) : undefined)).filter((x): x is string => !!x))],
          lines: ls.map((l) => ({ description: l.description, quantity: l.quantity, totalMinor: l.totalMinor, taxMinor: l.taxMinor, warrantyEndsOn: dateOnly(l.warrantyEndsOn) })),
          totalMinor: i.totalMinor,
          paidMinor: i.paidMinor,
          balanceDueMinor: i.balanceDueMinor,
        };
      }),
      payments: payments.map((p) => ({
        kind: p.kind as NonNullable<CustomerExportJson['payments']>[number]['kind'],
        method: p.method as NonNullable<CustomerExportJson['payments']>[number]['method'],
        methodLabel: p.methodLabel,
        amountMinor: p.amountMinor,
        cardLast4: p.cardLast4,
        invoiceNumber: p.invoiceId ? (invoiceNumber.get(p.invoiceId) ?? null) : null,
        ticketNumber: p.ticketId ? (numberBy.get(p.ticketId) ?? null) : null,
        createdAt: p.createdAt.toISOString(),
      })),
      creditNotes: refunds.map((r) => ({
        numberDisplay: r.numberDisplay,
        kind: r.kind as 'INVOICE' | 'DEPOSIT',
        invoiceNumber: r.invoiceId ? (invoiceNumber.get(r.invoiceId) ?? null) : null,
        totalMinor: r.totalMinor,
        reason: r.reason,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /** Upper bound of the archive size (files as stored + JSON + headers), checked before anything is streamed. */
  static plannedBytes(plan: ExportPlan): number {
    const json = Buffer.byteLength(JSON.stringify(plan.json));
    return plan.files.reduce((n, f) => n + f.byteSize + 200, json * 2 + 64 * 1024);
  }

  /**
   * Streams the ZIP to `sink` (after the read transaction; review SEC-09): customer.json, then files/ one at a time
   * (only one file body in memory), then manifest.json (it carries each file's size and sha256, so it comes last).
   * Stops with `ExportDeadlineError` once `deadline` passes (the caller aborts the response).
   */
  async streamZip(
    actor: Actor,
    shop: ShopInfo,
    customerId: string,
    plan: ExportPlan,
    ticketCount: number,
    deviceCount: number,
    sink: ZipSink,
    opts: { now?: Date; deadline?: number } = {},
  ): Promise<void> {
    const now = opts.now ?? new Date();
    const zip = new ZipStream(sink, now);
    const overdue = () => opts.deadline !== undefined && Date.now() > opts.deadline;
    await zip.add(CUSTOMER_EXPORT_ZIP_LAYOUT.customer, Buffer.from(JSON.stringify(plan.json, null, 2)));
    const entries: CustomerExportFile[] = [];
    for (const f of plan.files) {
      if (overdue()) throw new ExportDeadlineError();
      const data = await this.storage.get(actor.shopId, f.storageKey);
      if (!data) continue; // a file deleted meanwhile is left out of the manifest too
      entries.push({
        path: f.path,
        attachmentId: f.attachmentId,
        ticketNumber: f.ticketNumber,
        kind: f.kind,
        contentType: f.contentType,
        byteSize: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
        createdAt: f.createdAt.toISOString(),
      });
      await zip.add(f.path, data, { compress: false });
    }
    const manifest: CustomerExportManifest = {
      formatVersion: CUSTOMER_EXPORT_FORMAT_VERSION,
      exportedAt: now.toISOString(),
      customerId,
      shopName: shop.name,
      counts: {
        tickets: ticketCount,
        devices: deviceCount,
        photos: entries.filter((e) => e.kind === 'PHOTO').length,
        signatures: entries.filter((e) => e.kind === 'SIGNATURE').length,
        messages: plan.counts.messages,
        quoteDecisions: plan.counts.quoteDecisions,
        invoices: plan.counts.invoices,
        payments: plan.counts.payments,
        creditNotes: plan.counts.creditNotes,
      },
      files: entries,
    };
    await zip.add(CUSTOMER_EXPORT_ZIP_LAYOUT.manifest, Buffer.from(JSON.stringify(manifest, null, 2)));
    await zip.finish();
  }

  /** Erase dialog counts (the messaging counts come from phase B). */
  async preview(tx: ScopedTx, customerId: string): Promise<ErasePreview> {
    const tickets = await tx.ticket.findMany({ where: { customerId }, select: { id: true, statusCategory: true } });
    const ids = tickets.map((t) => t.id);
    const [signatures, personal, other, decisions, msg] = await Promise.all([
      tx.attachment.count({ where: { ticketId: { in: ids }, kind: 'SIGNATURE', deletedAt: null } }),
      tx.attachment.count({ where: { ticketId: { in: ids }, kind: 'PHOTO', deletedAt: null, containsPersonalData: true } }),
      tx.attachment.count({ where: { ticketId: { in: ids }, kind: 'PHOTO', deletedAt: null, containsPersonalData: false } }),
      tx.quoteDecision.count({ where: { ticketId: { in: ids }, OR: [{ ip: { not: null } }, { userAgent: { not: null } }, { signerName: { not: null } }, { AND: [{ reason: { not: null } }, { reason: { not: ERASED_TEXT } }] }] } }),
      this.messaging.previewCounts(tx, customerId),
    ]);
    return {
      openTickets: tickets.filter((t) => t.statusCategory !== 'CLOSED').length,
      signatures,
      personalDataPhotos: personal,
      otherPhotos: other,
      messages: msg.messages,
      quoteDecisions: decisions,
      activePublicLinks: msg.activePublicLinks,
    };
  }

  /**
   * Erase (PH6.2, B17), in the erase transaction AFTER `app_erase_customer` (which holds the customer and its
   * tickets): deletes every signature and every photo flagged "shows a person or personal data" (all photos with
   * `deleteAllPhotos`) — tombstones, files removed after commit — blanks decision IPs and user agents, and clears the
   * captions of the photos kept (free text). Every row touched here is only ever written under its ticket's lock,
   * which erase already holds, so taking these rows after the devices cannot deadlock (lock order note, db README).
   */
  async erase(tx: ScopedTx, actor: Actor, customerId: string, deleteAllPhotos: boolean, now = new Date()) {
    const ids = (await tx.ticket.findMany({ where: { customerId }, select: { id: true } })).map((t) => t.id);
    const toDelete = await tx.attachment.findMany({
      where: {
        ticketId: { in: ids },
        deletedAt: null,
        OR: [{ kind: 'SIGNATURE' }, { kind: 'PHOTO', ...(deleteAllPhotos ? {} : { containsPersonalData: true }) }],
      },
      orderBy: { id: 'asc' },
    });
    if (toDelete.length) {
      await tx.attachment.updateMany({
        where: { id: { in: toDelete.map((a) => a.id) } },
        data: { deletedAt: now, deletedByUserId: actor.userId, deleteReason: 'CUSTOMER_REQUEST', caption: null, signerName: null },
      });
      await this.storage.scheduleDelete(tx, actor.shopId, actor.userId, toDelete.flatMap((a) => [a.storageKey, a.thumbKey]));
    }
    const kept = await tx.attachment.updateMany({ where: { ticketId: { in: ids }, kind: 'PHOTO', deletedAt: null, caption: { not: null } }, data: { caption: null } });
    // Review M5: photos and signatures tombstoned BEFORE the erase keep their row (audit); clear their free text too.
    await tx.attachment.updateMany({
      where: { ticketId: { in: ids }, deletedAt: { not: null }, OR: [{ caption: { not: null } }, { signerName: { not: null } }] },
      data: { caption: null, signerName: null },
    });
    const photosKept = await tx.attachment.count({ where: { ticketId: { in: ids }, kind: 'PHOTO', deletedAt: null } });
    // Review M5: decisions keep what was decided and when; the signer's name, the decline reason (free text the
    // customer typed), IP and user agent go.
    const withReason = await tx.quoteDecision.updateMany({ where: { ticketId: { in: ids }, reason: { not: null } }, data: { ip: null, userAgent: null, signerName: null, reason: ERASED_TEXT } });
    const others = await tx.quoteDecision.updateMany({
      where: { ticketId: { in: ids }, reason: null, OR: [{ ip: { not: null } }, { userAgent: { not: null } }, { signerName: { not: null } }] },
      data: { ip: null, userAgent: null, signerName: null },
    });
    const decisions = { count: withReason.count + others.count };
    return {
      signaturesDeleted: toDelete.filter((a) => a.kind === 'SIGNATURE').length,
      photosDeleted: toDelete.filter((a) => a.kind === 'PHOTO').length,
      photosKept,
      captionsCleared: kept.count,
      quoteDecisionsRedacted: decisions.count,
    };
  }
}
