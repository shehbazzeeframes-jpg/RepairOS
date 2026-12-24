/**
 * Sprint 5 print models (story §8, screen spec §13, contract ask 13) built from the immutable money rows. Shared by the
 * print-data endpoints and the receipt emails, so paper and email say the same thing. Every query runs in the caller's
 * tenant transaction (RLS + scoped client).
 */
import {
  assignTaxCodes,
  BUYER_TAX_ID_LABELS,
  CASH_MOVEMENT_REASON_LABELS,
  type CashMovementReason,
  type CreditNotePrintData,
  creditNoteTitle,
  DEPOSIT_RECEIPT_TITLE,
  type DepositReceiptPrintData,
  type DocumentPaper,
  formatPhone,
  formatTicketNumber,
  identifierLast4,
  type InvoiceLineKind,
  type InvoicePrintData,
  invoiceTitle,
  PAYMENT_RECEIPT_TITLE,
  type PaperSize,
  type PaymentKind,
  type PaymentMethod,
  type PaymentReceiptPrintData,
  type RefundKind,
  type RefundReason,
  type TaxClass,
  type VoidReason,
  type ZReportPrintData,
  zReportTitle,
} from '@repairos/contracts';
import type { Payment, ScopedTx } from '@repairos/db';
import { notFound } from '../common/errors';
import type { FileStorageService } from '../files/storage.service';
import { ensurePrintSettings } from '../print/print-defaults';
import type { PublicLinkProvider } from '../quotes/public-links';
import { ticketItems, totalsOf } from '../quotes/quote-read';
import { sessionReport } from '../registers/session-read';
import { loadShopInfo, type ShopInfo, userRefs } from '../repair/read';

const iso = (d: Date) => d.toISOString();
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const firstName = (name: string | undefined | null) => (name ? (name.trim().split(/\s+/)[0] ?? name) : 'Staff');

export interface PrintCtx {
  shop: ShopInfo;
  block: InvoicePrintData['shop'];
  settings: InvoicePrintData['settings'];
  /** Shop "After checkout, print" → the default paper (thermal when NONE). */
  defaultPaper: DocumentPaper;
}

export interface PrintDeps {
  storage: FileStorageService;
  links: PublicLinkProvider;
  /** Emails never carry the (expiring) logo URL. */
  withLogo: boolean;
}

export async function loadPrintCtx(tx: ScopedTx, shopId: string, deps: PrintDeps): Promise<PrintCtx> {
  const shop = await loadShopInfo(tx);
  const [ps, sales, shopRow] = await Promise.all([
    ensurePrintSettings(tx, shop),
    tx.shopSalesSettings.findFirst({ where: { shopId } }),
    tx.shop.findFirstOrThrow({ where: { id: shopId } }),
  ]);
  const logo = deps.withLogo && ps.logoAttachmentId ? await tx.attachment.findFirst({ where: { id: ps.logoAttachmentId, deletedAt: null } }) : null;
  const addressLines = [shopRow.addressLine1, shopRow.addressLine2, [shopRow.city, shopRow.region, shopRow.postcode].filter(Boolean).join(' ')].filter(
    (x): x is string => !!x && x.trim() !== '',
  );
  return {
    shop,
    block: {
      name: shop.name,
      country: shop.country,
      currency: shop.currency,
      locale: shop.locale,
      timezone: shop.timezone,
      logo: logo ? await deps.storage.signedUrl(shopId, logo.storageKey) : null,
      addressLines,
      phone: shopRow.phone ? formatPhone(shopRow.phone, shop.country) : null,
      vatNumber: shop.country === 'GB' ? ps.vatNumber : null,
      ntn: shop.country === 'PK' ? ps.ntn : null,
      strn: shop.country === 'PK' ? ps.strn : null,
    },
    settings: { paperSize: ps.paperSize as PaperSize, receiptFooter: ps.receiptFooter, refundPolicyText: sales?.refundPolicyText ?? null, showQrCode: ps.showQrCode },
    defaultPaper: sales?.afterCheckoutPrint === 'FULL_PAGE' ? 'FULL_PAGE' : 'THERMAL_80',
  };
}

type Tender = InvoicePrintData['tenders'][number];
const tenderOf = (p: Payment): Tender => ({
  kind: p.kind as PaymentKind,
  method: p.method as PaymentMethod,
  label: p.methodLabel,
  cardLast4: p.cardLast4,
  reference: p.reference,
  amountMinor: p.amountMinor,
  tenderedMinor: p.tenderedMinor,
  changeMinor: p.changeMinor,
  roundingMinor: p.roundingMinor,
  at: iso(p.createdAt),
});

async function registerName(tx: ScopedTx, registerId: string): Promise<string> {
  return (await tx.register.findFirst({ where: { id: registerId }, select: { name: true } }))?.name ?? 'Register';
}

async function cashierFirstName(tx: ScopedTx, userId: string): Promise<string> {
  return firstName((await userRefs(tx, [userId])).get(userId)?.name);
}

function billTo(ctx: PrintCtx, row: { billToName: string | null; billToAddress: string | null; buyerTaxId: string | null; customerId: string | null }) {
  return {
    name: row.billToName,
    address: row.billToAddress,
    buyerTaxId: row.buyerTaxId,
    buyerTaxIdLabel: BUYER_TAX_ID_LABELS[ctx.shop.country],
    walkIn: !row.billToName && !row.customerId,
  };
}

/** Tickets on an invoice (lines' ticketId, in line order). */
export async function invoiceTicketIds(tx: ScopedTx, invoiceId: string): Promise<string[]> {
  const lines = await tx.invoiceLine.findMany({ where: { invoiceId, ticketId: { not: null } }, select: { ticketId: true }, orderBy: { position: 'asc' } });
  return [...new Set(lines.map((l) => l.ticketId!))];
}

async function ticketLabels(tx: ScopedTx, shop: ShopInfo, ticketIds: readonly string[]) {
  if (!ticketIds.length) return new Map<string, { numberLabel: string; deviceLabel: string; identifierLast4: string | null; customerId: string }>();
  const tickets = await tx.ticket.findMany({ where: { id: { in: [...ticketIds] } }, select: { id: true, number: true, deviceId: true, customerId: true } });
  const devices = await tx.device.findMany({ where: { id: { in: tickets.map((t) => t.deviceId) } }, select: { id: true, brand: true, model: true, imei: true, serial: true } });
  const dev = new Map(devices.map((d) => [d.id, d]));
  return new Map(
    tickets.map((t) => {
      const d = dev.get(t.deviceId);
      return [
        t.id,
        {
          numberLabel: formatTicketNumber(shop.prefix, t.number),
          deviceLabel: d ? `${d.brand} ${d.model}`.trim() : 'Device',
          identifierLast4: d ? identifierLast4(d.imei ?? d.serial) : null,
          customerId: t.customerId,
        },
      ];
    }),
  );
}

// ---------- Invoice ----------

export async function invoicePrintData(tx: ScopedTx, ctx: PrintCtx, deps: PrintDeps, invoiceId: string, paper: DocumentPaper, copy: boolean, now: Date): Promise<InvoicePrintData> {
  const inv = await tx.invoice.findFirst({ where: { id: invoiceId } });
  if (!inv) throw notFound("This invoice doesn't exist.");
  const [lines, payments, cashier, register] = await Promise.all([
    tx.invoiceLine.findMany({ where: { invoiceId }, orderBy: { position: 'asc' } }),
    tx.payment.findMany({ where: { invoiceId, kind: { in: ['SALE', 'DEPOSIT_RETURN'] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    cashierFirstName(tx, inv.createdByUserId),
    registerName(tx, inv.registerId),
  ]);
  const ticketIds = [...new Set(lines.filter((l) => l.ticketId).map((l) => l.ticketId!))];
  const labels = await ticketLabels(tx, ctx.shop, ticketIds);
  const { codeFor, summary } = assignTaxCodes(
    ctx.shop.country,
    lines.map((l) => ({ taxClass: l.taxClass as TaxClass, taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct, netMinor: l.netMinor, taxMinor: l.taxMinor })),
  );
  // Deposits applied (E22): the tickets' deposits up to the issue time; one summary row when some were returned.
  let deposits: Tender[] = [];
  if (inv.depositsAppliedMinor > 0) {
    const rows = ticketIds.length
      ? await tx.payment.findMany({ where: { ticketId: { in: ticketIds }, kind: { in: ['DEPOSIT', 'DEPOSIT_RETURN'] }, invoiceId: null, createdAt: { lte: inv.issuedAt } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
      : [];
    const sum = rows.reduce((s, p) => s + p.amountMinor, 0);
    deposits =
      sum === inv.depositsAppliedMinor && rows.every((p) => p.kind === 'DEPOSIT')
        ? rows.map(tenderOf)
        : [{ kind: 'DEPOSIT', method: 'CASH', label: 'Deposit', cardLast4: null, reference: null, amountMinor: inv.depositsAppliedMinor, tenderedMinor: null, changeMinor: null, roundingMinor: 0, at: iso(inv.issuedAt) }];
  }
  const taxRows = totalsOf(
    lines.map((l) => ({ grossMinor: l.grossMinor, netMinor: l.netMinor, taxMinor: l.taxMinor, totalMinor: l.totalMinor, discountMinor: l.discountMinor, taxClass: l.taxClass, taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct })),
    inv.currency,
    inv.pricesIncludeTax,
  ).taxLines;
  const firstTicket = ticketIds[0];
  const qrUrl = ctx.settings.showQrCode && firstTicket && !inv.voidedAt ? await deps.links.statusUrl(tx, firstTicket, { create: true }) : null;
  return {
    document: 'invoice',
    generatedAt: iso(now),
    shop: ctx.block,
    settings: ctx.settings,
    paper,
    title: invoiceTitle(ctx.shop.country, ctx.block, paper),
    copy,
    cashierFirstName: cashier,
    registerName: register,
    numberDisplay: inv.numberDisplay,
    barcodeValue: inv.numberDisplay,
    issuedAt: iso(inv.issuedAt),
    billTo: billTo(ctx, inv),
    tickets: ticketIds.flatMap((id) => {
      const t = labels.get(id);
      return t ? [{ numberLabel: t.numberLabel, deviceLabel: t.deviceLabel, identifierLast4: t.identifierLast4 }] : [];
    }),
    lines: lines.map((l) => ({
      kind: l.kind as InvoiceLineKind,
      description: l.description,
      sku: l.sku,
      ticketNumberLabel: l.ticketId ? (labels.get(l.ticketId)?.numberLabel ?? null) : null,
      quantity: l.quantity,
      unitPriceMinor: l.unitPriceMinor,
      discountMinor: l.discountMinor,
      netMinor: l.netMinor,
      taxMinor: l.taxMinor,
      totalMinor: l.totalMinor,
      rateMilliPct: l.rateMilliPct,
      taxCode: codeFor({ taxClass: l.taxClass as TaxClass, taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct }),
      warrantyDays: l.warrantyDays,
      warrantyEndsOn: l.warrantyEndsOn ? ymd(l.warrantyEndsOn) : null,
      isIncludedPart: l.parentLineId !== null && l.chargeMode === 'INCLUDED',
    })),
    taxCodes: summary,
    totals: {
      pricesIncludeTax: inv.pricesIncludeTax,
      grossSubtotalMinor: inv.grossSubtotalMinor,
      discountTotalMinor: inv.lineDiscountMinor + inv.orderDiscountMinor,
      orderDiscountMinor: inv.orderDiscountMinor,
      orderDiscountPercentBp: inv.orderDiscountPercentBp,
      subtotalMinor: inv.subtotalMinor,
      taxLines: taxRows,
      taxTotalMinor: inv.taxTotalMinor,
      totalMinor: inv.totalMinor,
    },
    tenders: [...deposits, ...payments.map(tenderOf)],
    depositsAppliedMinor: inv.depositsAppliedMinor,
    paidMinor: inv.paidMinor,
    balanceDueMinor: inv.voidedAt ? 0 : inv.balanceDueMinor,
    note: inv.note,
    qrUrl,
    void: inv.voidedAt ? { at: iso(inv.voidedAt), reason: (inv.voidReason ?? 'OTHER') as VoidReason } : null,
  };
}

// ---------- Credit note / refund receipt ----------

export async function creditNotePrintData(tx: ScopedTx, ctx: PrintCtx, refundId: string, paper: DocumentPaper, copy: boolean, now: Date): Promise<CreditNotePrintData> {
  const r = await tx.refund.findFirst({ where: { id: refundId } });
  if (!r) throw notFound();
  const [rl, payments, inv, cashier, register] = await Promise.all([
    tx.refundLine.findMany({ where: { refundId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    tx.payment.findMany({ where: { refundId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    r.invoiceId ? tx.invoice.findFirst({ where: { id: r.invoiceId }, select: { numberDisplay: true, businessDate: true } }) : Promise.resolve(null),
    cashierFirstName(tx, r.createdByUserId),
    registerName(tx, r.registerId),
  ]);
  const invLines = rl.length ? await tx.invoiceLine.findMany({ where: { id: { in: rl.map((l) => l.invoiceLineId) } }, select: { id: true, description: true, taxClass: true } }) : [];
  const il = new Map(invLines.map((l) => [l.id, l]));
  const keyed = rl.map((l) => ({ l, taxClass: (il.get(l.invoiceLineId)?.taxClass ?? (l.taxRateName ? 'GOODS' : 'EXEMPT')) as TaxClass }));
  const { codeFor, summary } = assignTaxCodes(
    ctx.shop.country,
    keyed.map(({ l, taxClass }) => ({ taxClass, taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct, netMinor: l.netMinor, taxMinor: l.taxMinor })),
  );
  return {
    document: 'credit_note',
    generatedAt: iso(now),
    shop: ctx.block,
    settings: ctx.settings,
    paper,
    title: creditNoteTitle(r.numberDisplay, paper),
    copy,
    cashierFirstName: cashier,
    registerName: register,
    kind: r.kind as RefundKind,
    numberDisplay: r.numberDisplay,
    barcodeValue: r.numberDisplay,
    issuedAt: iso(r.createdAt),
    invoice: inv ? { numberDisplay: inv.numberDisplay, businessDate: ymd(inv.businessDate) } : null,
    billTo: billTo(ctx, r),
    lines: keyed.map(({ l, taxClass }) => ({
      description: il.get(l.invoiceLineId)?.description ?? 'Item',
      quantity: l.quantity,
      netMinor: l.netMinor,
      taxMinor: l.taxMinor,
      totalMinor: l.totalMinor,
      rateMilliPct: l.rateMilliPct,
      taxCode: codeFor({ taxClass, taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct }),
    })),
    taxCodes: summary,
    netMinor: r.netMinor,
    taxMinor: r.taxMinor,
    totalMinor: r.totalMinor,
    tenders: payments.map(tenderOf),
    balanceReducedMinor: r.balanceReducedMinor,
    reason: r.reason as RefundReason,
  };
}

// ---------- Deposit / payment receipts ----------

export async function paymentPrintData(
  tx: ScopedTx,
  ctx: PrintCtx,
  paymentId: string,
  paper: DocumentPaper,
  copy: boolean,
  now: Date,
): Promise<DepositReceiptPrintData | PaymentReceiptPrintData> {
  const p = await tx.payment.findFirst({ where: { id: paymentId } });
  if (!p || (p.kind !== 'DEPOSIT' && p.kind !== 'SALE')) throw notFound();
  const [cashier, register] = await Promise.all([cashierFirstName(tx, p.createdByUserId), registerName(tx, p.registerId)]);
  const base = { generatedAt: iso(now), shop: ctx.block, settings: ctx.settings, paper, copy, cashierFirstName: cashier, registerName: register };
  if (p.kind === 'DEPOSIT') {
    const ticket = await tx.ticket.findFirst({ where: { id: p.ticketId! }, select: { id: true, customerId: true, estimateMinor: true, currency: true, pricesIncludeTax: true } });
    if (!ticket) throw notFound();
    const [labels, customer, prior, items] = await Promise.all([
      ticketLabels(tx, ctx.shop, [ticket.id]),
      tx.customer.findFirst({ where: { id: ticket.customerId }, select: { displayName: true, erasedAt: true } }),
      tx.payment.findMany({ where: { ticketId: ticket.id, kind: { in: ['DEPOSIT', 'DEPOSIT_RETURN'] }, invoiceId: null, createdAt: { lte: p.createdAt } }, select: { id: true, amountMinor: true, createdAt: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
      ticketItems(tx, ticket.id),
    ]);
    const t = labels.get(ticket.id)!;
    const quoteTotal = items.length ? totalsOf(items, ticket.currency, ticket.pricesIncludeTax).totalMinor : ticket.estimateMinor;
    return {
      ...base,
      document: 'deposit_receipt',
      title: DEPOSIT_RECEIPT_TITLE,
      ticket: { numberLabel: t.numberLabel, deviceLabel: t.deviceLabel },
      customerName: customer ? (customer.erasedAt ? 'Erased customer' : customer.displayName) : null,
      tender: tenderOf(p),
      depositsToDateMinor: prior.reduce((s, x) => s + x.amountMinor, 0),
      quoteTotalMinor: quoteTotal ?? null,
    };
  }
  const inv = await tx.invoice.findFirst({ where: { id: p.invoiceId! } });
  if (!inv) throw notFound();
  // Balance right after this payment: today's balance plus what was paid on the invoice after it.
  const later = await tx.payment.findMany({ where: { invoiceId: inv.id, kind: 'SALE', OR: [{ createdAt: { gt: p.createdAt } }] }, select: { amountMinor: true } });
  return {
    ...base,
    document: 'payment_receipt',
    title: PAYMENT_RECEIPT_TITLE,
    invoice: { numberDisplay: inv.numberDisplay, totalMinor: inv.totalMinor },
    billTo: billTo(ctx, inv),
    tenders: [tenderOf(p)],
    balanceDueMinor: inv.voidedAt ? 0 : inv.balanceDueMinor + later.reduce((s, x) => s + x.amountMinor, 0),
  };
}

// ---------- Z-/X-report ----------

export async function zReportPrintData(tx: ScopedTx, ctx: PrintCtx, sessionId: string, paper: DocumentPaper, copy: boolean, now: Date): Promise<ZReportPrintData> {
  const s = await tx.registerSession.findFirst({ where: { id: sessionId } });
  if (!s) throw notFound();
  const closed = s.status === 'CLOSED' && s.zReport !== null;
  const [users, register, movements] = await Promise.all([
    userRefs(tx, [s.openedByUserId, s.closedByUserId]),
    registerName(tx, s.registerId),
    tx.cashMovement.findMany({ where: { sessionId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
  ]);
  // Stored Z-report of a closed session, else the live X-report from the session's rows (registers module, RG4).
  const { report } = await sessionReport(tx, s);
  const closer = s.closedByUserId ? firstName(users.get(s.closedByUserId)?.name) : null;
  return {
    document: 'z_report',
    generatedAt: iso(now),
    shop: ctx.block,
    settings: ctx.settings,
    paper,
    title: zReportTitle(!closed),
    copy: closed && copy,
    cashierFirstName: closer ?? firstName(users.get(s.openedByUserId)?.name),
    registerName: register,
    live: !closed,
    sessionNumber: s.number,
    openedAt: iso(s.openedAt),
    openedByName: firstName(users.get(s.openedByUserId)?.name),
    closedAt: closed && s.closedAt ? iso(s.closedAt) : null,
    closedByName: closed ? closer : null,
    cashMovements: movements.map((m) => ({
      kind: m.kind as 'PAY_IN' | 'PAY_OUT',
      amountMinor: m.amountMinor,
      reasonLabel: CASH_MOVEMENT_REASON_LABELS[m.reason as CashMovementReason] ?? m.reason,
      at: iso(m.createdAt),
    })),
    report,
    closeNote: closed ? s.closeNote : null,
  };
}
