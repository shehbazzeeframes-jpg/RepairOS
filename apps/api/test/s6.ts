/**
 * Sprint 6 report test data: direct inserts as the table owner (RLS off; the immutability triggers and CHECKs still
 * apply) so documents can sit on chosen business dates in the past. Amounts are given per line (net, tax) and the
 * invoice header is their sum, so a test can hand-compute every report figure.
 */
import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@repairos/db';

export interface Books {
  shopId: string;
  registerId: string;
  sessionId: string;
  currency: 'USD' | 'GBP' | 'PKR';
  pricesIncludeTax: boolean;
  invoicePrefix: string;
  creditPrefix: string;
  next: { invoice: number; credit: number };
}

const day = (d: string) => new Date(`${d}T00:00:00Z`);
/** Noon UTC on a business date (safe in every test timezone for timestamps that only need to be "that day"). */
export const noonOf = (d: string) => new Date(`${d}T12:00:00Z`);

export async function openBooks(adminDb: PrismaClient, shopId: string, ownerId: string, openedOn = '2026-11-01'): Promise<Books> {
  await adminDb.$executeRaw`SELECT app_ensure_sales_defaults(${shopId})`;
  const shop = await adminDb.shop.findUniqueOrThrow({ where: { id: shopId } });
  const settings = await adminDb.shopSalesSettings.findUniqueOrThrow({ where: { shopId } });
  const register = await adminDb.register.findFirstOrThrow({ where: { shopId, archivedAt: null }, orderBy: { createdAt: 'asc' } });
  const last = await adminDb.registerSession.findFirst({ where: { shopId, registerId: register.id }, orderBy: { number: 'desc' } });
  const session = await adminDb.registerSession.create({
    data: {
      shopId,
      registerId: register.id,
      number: (last?.number ?? 0) + 1,
      openedByUserId: ownerId,
      openedAt: noonOf(openedOn),
      openingFloatMinor: 0,
      openingVarianceMinor: 0,
      businessDateOpened: day(openedOn),
    },
  });
  const inv = await adminDb.invoice.aggregate({ where: { shopId }, _max: { number: true } });
  const cn = await adminDb.refund.aggregate({ where: { shopId }, _max: { number: true } });
  return {
    shopId,
    registerId: register.id,
    sessionId: session.id,
    currency: shop.currency as Books['currency'],
    pricesIncludeTax: (shop as { pricesIncludeTax?: boolean }).pricesIncludeTax ?? false,
    invoicePrefix: settings.invoicePrefix,
    creditPrefix: settings.creditNotePrefix,
    next: { invoice: (inv._max.number ?? 0) + 1, credit: (cn._max.number ?? 0) + 1 },
  };
}

export interface LineIn {
  kind?: 'SERVICE' | 'PART' | 'ACCESSORY' | 'CUSTOM';
  description?: string;
  quantity?: number;
  net: number;
  tax: number;
  discount?: number;
  cost?: number | null;
  rateName?: string | null;
  rateMilliPct?: number;
  taxClass?: 'GOODS' | 'SERVICES' | 'EXEMPT';
  productId?: string;
  serviceId?: string;
  ticketId?: string;
  technicianUserId?: string;
  categoryId?: string;
  warrantyClaim?: boolean;
  sku?: string;
}

export interface PayIn {
  method: 'CASH' | 'CARD' | 'OTHER';
  amount: number;
  otherMethodId?: string;
  label?: string;
  by?: string;
  date?: string;
}

export interface InvoiceOut {
  id: string;
  numberDisplay: string;
  lineIds: string[];
  totalMinor: number;
}

export async function invoice(
  adminDb: PrismaClient,
  b: Books,
  o: {
    date: string;
    by: string;
    lines: LineIn[];
    pay?: PayIn[];
    billToName?: string | null;
    customerId?: string | null;
    unpaidReason?: 'PAY_NEXT_VISIT' | 'BUSINESS_ACCOUNT';
    depositsApplied?: number;
    issuedAt?: Date;
    registerId?: string;
    sessionId?: string;
  },
): Promise<InvoiceOut> {
  const id = randomUUID();
  const number = b.next.invoice++;
  const numberDisplay = `${b.invoicePrefix}${String(number).padStart(5, '0')}`;
  const net = o.lines.reduce((s, l) => s + l.net, 0);
  const tax = o.lines.reduce((s, l) => s + l.tax, 0);
  const disc = o.lines.reduce((s, l) => s + (l.discount ?? 0), 0);
  const issuedAt = o.issuedAt ?? noonOf(o.date);
  const registerId = o.registerId ?? b.registerId;
  const sessionId = o.sessionId ?? b.sessionId;
  await adminDb.invoice.create({
    data: {
      id,
      shopId: b.shopId,
      number,
      numberDisplay,
      customerId: o.customerId ?? null,
      billToName: o.billToName ?? null,
      currency: b.currency,
      pricesIncludeTax: false,
      grossSubtotalMinor: net + disc,
      lineDiscountMinor: disc,
      subtotalMinor: net,
      taxTotalMinor: tax,
      exemptNetMinor: o.lines.reduce((s, l) => s + (l.taxClass === 'EXEMPT' ? l.net : 0), 0),
      totalMinor: net + tax,
      depositsAppliedMinor: o.depositsApplied ?? 0,
      sessionId,
      registerId,
      businessDate: day(o.date),
      issuedAt,
      createdByUserId: o.by,
      unpaidReason: o.unpaidReason ?? null,
    },
  });
  const lineIds = o.lines.map(() => randomUUID());
  await adminDb.invoiceLine.createMany({
    data: o.lines.map((l, i) => {
      const q = l.quantity ?? 1;
      const gross = l.net + (l.discount ?? 0);
      return {
        id: lineIds[i]!,
        shopId: b.shopId,
        invoiceId: id,
        position: i,
        kind: l.kind ?? 'CUSTOM',
        ticketId: l.ticketId ?? null,
        productId: l.productId ?? null,
        serviceId: l.serviceId ?? null,
        description: l.description ?? `${l.kind ?? 'CUSTOM'} line ${i + 1}`,
        sku: l.sku ?? null,
        quantity: q,
        unitPriceMinor: Math.round(gross / q),
        lineDiscountMinor: l.discount ?? 0,
        discountMinor: l.discount ?? 0,
        lineDiscountReason: l.discount ? 'GOODWILL' : null,
        taxClass: l.taxClass ?? (l.tax > 0 ? 'GOODS' : 'EXEMPT'),
        taxRateName: l.rateName === undefined ? (l.tax > 0 ? 'Sales tax' : null) : l.rateName,
        rateMilliPct: l.rateMilliPct ?? (l.tax > 0 ? 8000 : 0),
        grossMinor: gross,
        netMinor: l.net,
        taxMinor: l.tax,
        totalMinor: l.net + l.tax,
        unitCostMinor: l.cost === undefined ? null : l.cost,
        warrantyClaim: l.warrantyClaim ?? false,
        technicianUserId: l.technicianUserId ?? null,
        categoryId: l.categoryId ?? null,
        createdAt: issuedAt,
      };
    }),
  });
  for (const p of o.pay ?? []) {
    await adminDb.payment.create({
      data: {
        shopId: b.shopId,
        kind: 'SALE',
        invoiceId: id,
        customerId: o.customerId ?? null,
        method: p.method,
        otherMethodId: p.otherMethodId ?? null,
        methodLabel: p.label ?? (p.method === 'CASH' ? 'Cash' : p.method === 'CARD' ? 'Card' : 'Other'),
        amountMinor: p.amount,
        tenderedMinor: p.method === 'CASH' ? p.amount : null,
        changeMinor: p.method === 'CASH' ? 0 : null,
        sessionId,
        registerId,
        businessDate: day(p.date ?? o.date),
        createdByUserId: p.by ?? o.by,
        createdAt: p.date ? noonOf(p.date) : issuedAt,
      },
    });
  }
  await recompute(adminDb, id);
  return { id, numberDisplay, lineIds, totalMinor: net + tax };
}

export async function recompute(adminDb: PrismaClient, invoiceId: string): Promise<void> {
  await adminDb.$executeRaw`UPDATE "invoices" SET "status" = "status" WHERE "id" = ${invoiceId}`;
}

export async function voidInvoice(adminDb: PrismaClient, invoiceId: string, o: { by: string; at: Date; reason?: string; note?: string }): Promise<void> {
  await adminDb.$executeRaw`UPDATE "invoices" SET "voidedAt" = ${o.at}, "voidedByUserId" = ${o.by}, "voidReason" = ${o.reason ?? 'WRONG_ITEMS'}, "voidNote" = ${o.note ?? null} WHERE "id" = ${invoiceId}`;
}

export async function creditNote(
  adminDb: PrismaClient,
  b: Books,
  o: {
    date: string;
    by: string;
    invoiceId: string;
    lines: { invoiceLineId: string; quantity: number; net: number; tax: number; restocked?: number; rateName?: string | null; rateMilliPct?: number }[];
    paidOut?: PayIn[];
    reason?: string;
    note?: string;
    billToName?: string | null;
    registerId?: string;
    sessionId?: string;
  },
): Promise<{ id: string; numberDisplay: string; totalMinor: number }> {
  const id = randomUUID();
  const number = b.next.credit++;
  const numberDisplay = `${b.creditPrefix}${String(number).padStart(5, '0')}`;
  const net = o.lines.reduce((s, l) => s + l.net, 0);
  const tax = o.lines.reduce((s, l) => s + l.tax, 0);
  const paid = (o.paidOut ?? []).reduce((s, p) => s + p.amount, 0);
  const registerId = o.registerId ?? b.registerId;
  const sessionId = o.sessionId ?? b.sessionId;
  await adminDb.refund.create({
    data: {
      id,
      shopId: b.shopId,
      kind: 'INVOICE',
      number,
      numberDisplay,
      invoiceId: o.invoiceId,
      billToName: o.billToName ?? null,
      reason: o.reason ?? 'FAULTY',
      note: o.note ?? null,
      netMinor: net,
      taxMinor: tax,
      totalMinor: net + tax,
      paidOutMinor: paid,
      balanceReducedMinor: net + tax - paid,
      sessionId,
      registerId,
      businessDate: day(o.date),
      createdByUserId: o.by,
      createdAt: noonOf(o.date),
    },
  });
  await adminDb.refundLine.createMany({
    data: o.lines.map((l) => ({
      shopId: b.shopId,
      refundId: id,
      invoiceLineId: l.invoiceLineId,
      quantity: l.quantity,
      netMinor: l.net,
      taxMinor: l.tax,
      totalMinor: l.net + l.tax,
      taxRateName: l.rateName === undefined ? (l.tax > 0 ? 'Sales tax' : null) : l.rateName,
      rateMilliPct: l.rateMilliPct ?? (l.tax > 0 ? 8000 : 0),
      restockedQuantity: l.restocked ?? 0,
      createdAt: noonOf(o.date),
    })),
  });
  for (const p of o.paidOut ?? []) {
    await adminDb.payment.create({
      data: {
        shopId: b.shopId,
        kind: 'REFUND',
        invoiceId: o.invoiceId,
        refundId: id,
        method: p.method,
        otherMethodId: p.otherMethodId ?? null,
        methodLabel: p.label ?? (p.method === 'CASH' ? 'Cash' : p.method === 'CARD' ? 'Card' : 'Other'),
        amountMinor: -p.amount,
        sessionId,
        registerId,
        businessDate: day(o.date),
        createdByUserId: o.by,
        createdAt: noonOf(o.date),
      },
    });
  }
  await recompute(adminDb, o.invoiceId);
  return { id, numberDisplay, totalMinor: net + tax };
}

export async function deposit(adminDb: PrismaClient, b: Books, o: { date: string; by: string; ticketId: string; amount: number; method?: 'CASH' | 'CARD' }): Promise<void> {
  const method = o.method ?? 'CASH';
  await adminDb.payment.create({
    data: {
      shopId: b.shopId,
      kind: 'DEPOSIT',
      ticketId: o.ticketId,
      method,
      methodLabel: method === 'CASH' ? 'Cash' : 'Card',
      amountMinor: o.amount,
      tenderedMinor: method === 'CASH' ? o.amount : null,
      changeMinor: method === 'CASH' ? 0 : null,
      sessionId: b.sessionId,
      registerId: b.registerId,
      businessDate: day(o.date),
      createdByUserId: o.by,
      createdAt: noonOf(o.date),
    },
  });
}

export async function depositRefund(
  adminDb: PrismaClient,
  b: Books,
  o: { date: string; by: string; ticketId: string; amount: number; reason?: string; billToName?: string },
): Promise<string> {
  const id = randomUUID();
  await adminDb.refund.create({
    data: {
      id,
      shopId: b.shopId,
      kind: 'DEPOSIT',
      ticketId: o.ticketId,
      billToName: o.billToName ?? null,
      reason: o.reason ?? 'CHANGED_MIND',
      netMinor: 0,
      taxMinor: 0,
      totalMinor: 0,
      paidOutMinor: o.amount,
      sessionId: b.sessionId,
      registerId: b.registerId,
      businessDate: day(o.date),
      createdByUserId: o.by,
      createdAt: noonOf(o.date),
    },
  });
  await adminDb.payment.create({
    data: {
      shopId: b.shopId,
      kind: 'DEPOSIT_RETURN',
      ticketId: o.ticketId,
      refundId: id,
      method: 'CASH',
      methodLabel: 'Cash',
      amountMinor: -o.amount,
      sessionId: b.sessionId,
      registerId: b.registerId,
      businessDate: day(o.date),
      createdByUserId: o.by,
      createdAt: noonOf(o.date),
    },
  });
  return id;
}

/** A CLOSED register session with stored close figures (E13). */
export async function closedSession(
  adminDb: PrismaClient,
  b: Books,
  o: { by: string; openedAt: Date; closedAt: Date; expected: number; counted: number; note?: string; cardDifference?: number },
): Promise<string> {
  const last = await adminDb.registerSession.findFirst({ where: { shopId: b.shopId, registerId: b.registerId }, orderBy: { number: 'desc' } });
  // Inserted CLOSED (one OPEN session per register; the guard only checks updates).
  const s = await adminDb.registerSession.create({
    data: {
      shopId: b.shopId,
      registerId: b.registerId,
      number: (last?.number ?? 0) + 1,
      openedByUserId: o.by,
      openedAt: o.openedAt,
      openingFloatMinor: 0,
      openingVarianceMinor: 0,
      businessDateOpened: new Date(`${o.openedAt.toISOString().slice(0, 10)}T00:00:00Z`),
      status: 'CLOSED',
      closedByUserId: o.by,
      closedAt: o.closedAt,
      expectedCashMinor: o.expected,
      countedCashMinor: o.counted,
      overShortMinor: o.counted - o.expected,
      leftInDrawerMinor: 0,
      closeNote: o.note ?? null,
      countAttempts: [{ countedMinor: o.counted, at: o.closedAt.toISOString(), userId: o.by }],
      zReport: o.cardDifference === undefined ? {} : { card: { differenceMinor: o.cardDifference } },
      version: 2,
    },
  });
  return s.id;
}
