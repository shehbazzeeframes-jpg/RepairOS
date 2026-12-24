/**
 * Sprint 5 printing and receipt emails (story §8, contract ask 13), real Postgres + app role:
 *  - print data for invoices / credit notes / deposit and payment receipts / Z- and X-reports (titles per market, tax
 *    codes, bill-to snapshot, tenders), `pos.sell` / `reports.view` / "closed it" permissions;
 *  - print log: COPY after the first print (E30), ticket timeline `printed` for ticket invoices;
 *  - receipt emails through the Message pipeline (trigger + invoice/refund/payment link, stored HTML, outbox, timeline,
 *    de-duplication, EMAIL_REQUIRED, typed address never saved, opted-out customer, erase clears the HTML);
 *  - tenant isolation of `sales_document_prints` and of every endpoint.
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  type CreditNotePrintData,
  type DepositReceiptPrintData,
  type InvoicePrintData,
  type PaymentReceiptPrintData,
  SalesPrintData,
  SendDocumentEmailResponse,
  TimelineResponse,
  type ZReportPrintData,
  zReportSummary,
} from '@repairos/contracts';
import { nextCreditNoteNumber, nextInvoiceNumber, nextRegisterSessionNumber, PrismaClient, recomputeInvoiceBalance, recomputeTicketPayment, tenantDb } from '@repairos/db';
import { eraseCustomerMessaging } from '@repairos/notifications';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NotifyService } from '../src/notifications/notify.service';
import { loadSessionRows } from '../src/registers/session-read';
import { lockRegisters } from '../src/repair/locks';
import { addMember, emailsTo, type Member, ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp, uniqueEmail } from './helpers';
import { checkInNew } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let appDb: PrismaClient;
let gb: OwnerWithShop;
let us: OwnerWithShop;
let desk: Member;
let tech: Member;

interface Fx {
  registerId: string;
  sessionId: string;
  ticketId: string;
  customerId: string;
  customerEmail: string;
  depositId: string;
  invoiceId: string;
  refundId: string;
  /** Walk-in invoice left with a balance due, then a later payment. */
  walkInInvoiceId: string;
  laterPaymentId: string;
}
const fx = { gb: {} as Fx, us: {} as Fx };

const db = (o: OwnerWithShop) => tenantDb(appDb, { shopId: o.shopId, userId: o.userId });
const today = () => new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
const asData = <T>(body: unknown) => SalesPrintData.parse(body) as T;
const copyOf = (body: unknown) => (body as { copy: number }).copy;

async function seedShop(o: OwnerWithShop, f: Fx, vat: boolean) {
  const isGb = o === gb;
  f.customerEmail = uniqueEmail('cust');
  const t = await checkInNew(o.agent, { email: f.customerEmail, phone: isGb ? '+447833123458' : undefined });
  const register = await adminDb.register.findFirstOrThrow({ where: { shopId: o.shopId } });
  if (vat) await adminDb.shopPrintSettings.updateMany({ where: { shopId: o.shopId }, data: { vatNumber: 'GB123456789' } });
  const session = await db(o).tx(async (tx) => {
    await lockRegisters(tx, [register.id]);
    const number = await nextRegisterSessionNumber(tx, o.shopId, register.id);
    return tx.registerSession.create({ data: { shopId: o.shopId, registerId: register.id, number, openedByUserId: o.userId, openingFloatMinor: 10_000, businessDateOpened: today() } });
  });
  const base = { sessionId: session.id, registerId: register.id, businessDate: today(), createdByUserId: o.userId };
  Object.assign(f, { registerId: register.id, sessionId: session.id, ticketId: t.id, customerId: t.customer.id });
  const currency = isGb ? 'GBP' : 'USD';
  const total = isGb ? 13000 : 14000;
  await db(o).tx(async (tx) => {
    const deposit = await tx.payment.create({
      data: { ...base, shopId: o.shopId, kind: 'DEPOSIT', ticketId: t.id, customerId: t.customer.id, method: 'CASH', methodLabel: 'Cash', amountMinor: 2000, tenderedMinor: 2000, changeMinor: 0, createdAt: new Date(Date.now() - 60_000) },
    });
    await recomputeTicketPayment(tx, [t.id]);
    f.depositId = deposit.id;
  });
  // Ticket invoice: a taxed part and an exempt service, the deposit applied, card for the rest; then a credit note.
  await db(o).tx(async (tx) => {
    const { number, prefix } = await nextInvoiceNumber(tx, o.shopId);
    const invoiceId = randomUUID();
    await tx.invoice.create({
      data: {
        id: invoiceId, shopId: o.shopId, number, numberDisplay: `${prefix}${String(number).padStart(5, '0')}`, customerId: t.customer.id, billToName: 'Ana Lopez',
        billToAddress: '1 Main St\nTown', currency, pricesIncludeTax: isGb, grossSubtotalMinor: 13000, lineDiscountMinor: 0, subtotalMinor: 13000, taxTotalMinor: 1000,
        totalMinor: total, depositsAppliedMinor: 2000, ...base,
      },
    });
    const line = { shopId: o.shopId, invoiceId, ticketId: t.id };
    await tx.invoiceLine.create({
      data: {
        ...line, position: 0, kind: 'PART', description: 'Screen', sku: 'SCR', quantity: 1, unitPriceMinor: 6000, taxClass: 'GOODS', taxRateName: isGb ? 'VAT' : 'Sales tax',
        rateMilliPct: isGb ? 20000 : 16667, grossMinor: 6000, netMinor: isGb ? 5000 : 6000, taxMinor: 1000, totalMinor: isGb ? 6000 : 7000, warrantyDays: 90,
      },
    });
    const labour = await tx.invoiceLine.create({
      data: { ...line, position: 1, kind: 'SERVICE', description: 'Labour', quantity: 1, unitPriceMinor: 7000, taxClass: 'EXEMPT', rateMilliPct: 0, grossMinor: 7000, netMinor: 7000, taxMinor: 0, totalMinor: 7000 },
    });
    await tx.payment.create({ data: { ...base, shopId: o.shopId, kind: 'SALE', invoiceId, customerId: t.customer.id, method: 'CARD', methodLabel: 'Card', amountMinor: total - 2000, cardLast4: '4242' } });
    await recomputeInvoiceBalance(tx, invoiceId);
    await recomputeTicketPayment(tx, [t.id]);
    f.invoiceId = invoiceId;
    const cn = await nextCreditNoteNumber(tx, o.shopId);
    const refundId = randomUUID();
    await tx.refund.create({
      data: {
        id: refundId, shopId: o.shopId, kind: 'INVOICE', number: cn.number, numberDisplay: `${cn.prefix}${String(cn.number).padStart(5, '0')}`, invoiceId, customerId: t.customer.id,
        billToName: 'Ana Lopez', reason: 'FAULTY', netMinor: 7000, taxMinor: 0, totalMinor: 7000, paidOutMinor: 7000, ...base,
      },
    });
    await tx.refundLine.create({ data: { shopId: o.shopId, refundId, invoiceLineId: labour.id, quantity: 1, netMinor: 7000, taxMinor: 0, totalMinor: 7000, rateMilliPct: 0 } });
    await tx.payment.create({ data: { ...base, shopId: o.shopId, kind: 'REFUND', invoiceId, refundId, method: 'CASH', methodLabel: 'Cash', amountMinor: -7000 } });
    await recomputeInvoiceBalance(tx, invoiceId);
    f.refundId = refundId;
  });
  await db(o).tx(async (tx) => {
    const { number, prefix } = await nextInvoiceNumber(tx, o.shopId);
    const invoiceId = randomUUID();
    await tx.invoice.create({
      data: {
        id: invoiceId, shopId: o.shopId, number, numberDisplay: `${prefix}${String(number).padStart(5, '0')}`, currency, pricesIncludeTax: isGb, grossSubtotalMinor: 3000,
        lineDiscountMinor: 0, subtotalMinor: 3000, taxTotalMinor: 0, totalMinor: 3000, ...base,
      },
    });
    await tx.invoiceLine.create({
      data: { shopId: o.shopId, invoiceId, position: 0, kind: 'CUSTOM', description: 'Cable', quantity: 1, unitPriceMinor: 3000, taxClass: 'EXEMPT', rateMilliPct: 0, grossMinor: 3000, netMinor: 3000, taxMinor: 0, totalMinor: 3000 },
    });
    await tx.payment.create({ data: { ...base, shopId: o.shopId, kind: 'SALE', invoiceId, method: 'CASH', methodLabel: 'Cash', amountMinor: 1000, tenderedMinor: 1000, changeMinor: 0 } });
    await recomputeInvoiceBalance(tx, invoiceId);
    const later = await tx.payment.create({
      data: { ...base, shopId: o.shopId, kind: 'SALE', invoiceId, method: 'CASH', methodLabel: 'Cash', amountMinor: 2000, tenderedMinor: 2500, changeMinor: 500, createdAt: new Date(Date.now() + 1000) },
    });
    await recomputeInvoiceBalance(tx, invoiceId);
    Object.assign(f, { walkInInvoiceId: invoiceId, laterPaymentId: later.id });
  });
}

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  appDb = new PrismaClient({ datasourceUrl: process.env.APP_DATABASE_URL_TEST });
  gb = await ownerWithShop(app, { country: 'GB', shopName: 'Camden Phone Clinic', name: 'Grace Owner' });
  us = await ownerWithShop(app, { country: 'US', shopName: 'Lone Star Repair' });
  desk = await addMember(app, adminDb, gb.shopId, 'FRONT_DESK', 'Frank Desk');
  tech = await addMember(app, adminDb, gb.shopId, 'TECHNICIAN', 'Tina Tech');
  await seedShop(gb, fx.gb, true);
  await seedShop(us, fx.us, false);
}, 60_000);

afterAll(async () => {
  await appDb?.$disconnect();
  await adminDb?.$disconnect();
  await app?.close();
});

describe('invoice print data', () => {
  it('GB with a VAT number: VAT receipt on thermal, VAT invoice on full page, tax codes, deposit, tickets, no-store', async () => {
    const res = await gb.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data`).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const d = asData<InvoicePrintData>(res.body);
    expect(d).toMatchObject({ document: 'invoice', paper: 'THERMAL_80', title: 'VAT receipt', copy: false, cashierFirstName: 'Grace', registerName: 'Main register' });
    expect(d.shop.vatNumber).toBe('GB123456789');
    expect(d.billTo).toMatchObject({ name: 'Ana Lopez', address: '1 Main St\nTown', walkIn: false, buyerTaxIdLabel: 'Buyer VAT number' });
    expect(d.lines.map((l) => l.taxCode)).toEqual(['A', 'B']);
    expect(d.taxCodes.map((c) => [c.code, c.name])).toEqual([
      ['A', 'VAT'],
      ['B', 'Exempt'],
    ]);
    expect(d.tickets).toHaveLength(1);
    expect(d.tickets[0]!.deviceLabel).toBe('Apple iPhone 13');
    expect(d.lines[0]!.ticketNumberLabel).toBe(d.tickets[0]!.numberLabel);
    expect(d.lines[0]!.warrantyDays).toBe(90);
    expect(d.tenders.map((t) => [t.kind, t.amountMinor])).toEqual([
      ['DEPOSIT', 2000],
      ['SALE', 11000],
    ]);
    expect(d.tenders[1]!.cardLast4).toBe('4242');
    expect(d.depositsAppliedMinor).toBe(2000);
    expect(d.totals.pricesIncludeTax).toBe(true);
    expect(d.totals.taxLines).toEqual([{ name: 'VAT', rateMilliPct: 20000, netMinor: 5000, taxMinor: 1000 }]);
    expect(d.void).toBeNull();
    const full = asData<InvoicePrintData>((await gb.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data?paper=FULL_PAGE`).expect(200)).body);
    expect(full.title).toBe('VAT invoice');
    expect(full.paper).toBe('FULL_PAGE');
  });

  it('US: Receipt / Invoice titles and T / N codes; walk-in bill-to', async () => {
    const d = asData<InvoicePrintData>((await us.agent.get(`/api/invoices/${fx.us.invoiceId}/print-data`).expect(200)).body);
    expect(d.title).toBe('Receipt');
    expect(d.lines.map((l) => l.taxCode)).toEqual(['T', 'N']);
    const w = asData<InvoicePrintData>((await us.agent.get(`/api/invoices/${fx.us.walkInInvoiceId}/print-data?paper=FULL_PAGE`).expect(200)).body);
    expect(w.title).toBe('Invoice');
    expect(w.billTo).toMatchObject({ name: null, walkIn: true });
    expect(w.tickets).toEqual([]);
    expect(w.qrUrl).toBeNull();
    expect(w.balanceDueMinor).toBe(0);
  });

  it('pos.sell only: a technician gets 403; another shop gets 404 everywhere', async () => {
    await tech.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data`).expect(403);
    await desk.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data`).expect(200);
    await us.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data`).expect(404);
    await us.agent.post(`/api/invoices/${fx.gb.invoiceId}/print-log`).send({ format: 'A4' }).expect(404);
    await us.agent.post(`/api/invoices/${fx.gb.invoiceId}/email`).send({ to: 'x@example.test' }).expect(404);
    await us.agent.get(`/api/refunds/${fx.gb.refundId}/print-data`).expect(404);
    await us.agent.post(`/api/refunds/${fx.gb.refundId}/email`).send({ to: 'x@example.test' }).expect(404);
    await us.agent.get(`/api/payments/${fx.gb.depositId}/print-data`).expect(404);
    await us.agent.post(`/api/payments/${fx.gb.depositId}/print-log`).send({ format: 'A4' }).expect(404);
    await us.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data`).expect(404);
    await us.agent.post(`/api/register-sessions/${fx.gb.sessionId}/print-log`).send({ format: 'A4' }).expect(404);
  });
});

describe('print log (E30)', () => {
  it('first print is the original, then COPY; ticket invoices add `printed` to the ticket timeline', async () => {
    expect(copyOf((await desk.agent.post(`/api/invoices/${fx.gb.invoiceId}/print-log`).send({ format: 'THERMAL_80' }).expect(201)).body)).toBe(1);
    expect(asData<InvoicePrintData>((await gb.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data`).expect(200)).body).copy).toBe(true);
    expect(copyOf((await gb.agent.post(`/api/invoices/${fx.gb.invoiceId}/print-log`).send({ format: 'A4', copies: 2 }).expect(201)).body)).toBe(2);
    const tl = TimelineResponse.parse((await gb.agent.get(`/api/tickets/${fx.gb.ticketId}/timeline`).expect(200)).body);
    const printed = tl.items.filter((e) => e.type === 'printed').map((e) => e.data);
    expect(printed).toEqual(
      expect.arrayContaining([
        { document: 'invoice', format: 'THERMAL_80', copy: 1, copies: 1 },
        { document: 'invoice', format: 'A4', copy: 2, copies: 2 },
      ]),
    );
    // Each document keeps its own count.
    expect(asData<CreditNotePrintData>((await gb.agent.get(`/api/refunds/${fx.gb.refundId}/print-data`).expect(200)).body).copy).toBe(false);
  });

  it('concurrent prints get distinct copy numbers', async () => {
    const res = await Promise.all(Array.from({ length: 5 }, () => us.agent.post(`/api/payments/${fx.us.laterPaymentId}/print-log`).send({ format: 'THERMAL_80' })));
    expect(res.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
    expect(res.map((r) => copyOf(r.body)).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('rejects bad input', async () => {
    await gb.agent.post(`/api/invoices/${fx.gb.invoiceId}/print-log`).send({ format: '57x32' }).expect(400);
    await gb.agent.post(`/api/invoices/${fx.gb.invoiceId}/print-log`).send({ format: 'A4', copies: 9 }).expect(400);
    await gb.agent.get(`/api/invoices/${fx.gb.invoiceId}/print-data?paper=A5`).expect(400);
  });
});

describe('credit note, deposit and payment receipts', () => {
  it('credit note: thermal "Refund receipt", full page "Credit note CN-…", for invoice, lines, money back', async () => {
    const t = asData<CreditNotePrintData>((await gb.agent.get(`/api/refunds/${fx.gb.refundId}/print-data`).expect(200)).body);
    expect(t.title).toBe('Refund receipt');
    const d = asData<CreditNotePrintData>((await gb.agent.get(`/api/refunds/${fx.gb.refundId}/print-data?paper=FULL_PAGE`).expect(200)).body);
    expect(d.numberDisplay).toMatch(/^CN-/);
    expect(d.title).toBe(`Credit note ${d.numberDisplay}`);
    expect(d.invoice?.numberDisplay).toMatch(/^INV-/);
    expect(d.lines).toEqual([{ description: 'Labour', quantity: 1, netMinor: 7000, taxMinor: 0, totalMinor: 7000, rateMilliPct: 0, taxCode: 'A' }]);
    expect(d.tenders.map((x) => [x.kind, x.amountMinor])).toEqual([['REFUND', -7000]]);
    expect(d.reason).toBe('FAULTY');
  });

  it('deposit receipt: R5 title, ticket, deposits to date', async () => {
    const d = asData<DepositReceiptPrintData>((await gb.agent.get(`/api/payments/${fx.gb.depositId}/print-data`).expect(200)).body);
    expect(d).toMatchObject({ document: 'deposit_receipt', title: 'Deposit receipt — not a tax invoice', customerName: 'Ana Lopez', depositsToDateMinor: 2000 });
    expect(d.ticket.deviceLabel).toBe('Apple iPhone 13');
    expect(d.tender).toMatchObject({ kind: 'DEPOSIT', method: 'CASH', amountMinor: 2000 });
  });

  it('payment receipt: the invoice, this payment and the balance right after it', async () => {
    const d = asData<PaymentReceiptPrintData>((await us.agent.get(`/api/payments/${fx.us.laterPaymentId}/print-data`).expect(200)).body);
    expect(d).toMatchObject({ document: 'payment_receipt', title: 'Payment receipt', balanceDueMinor: 0 });
    expect(d.tenders).toHaveLength(1);
    expect(d.tenders[0]).toMatchObject({ amountMinor: 2000, tenderedMinor: 2500, changeMinor: 500 });
    const first = await adminDb.payment.findFirstOrThrow({ where: { invoiceId: fx.us.walkInInvoiceId, amountMinor: 1000 } });
    expect(asData<PaymentReceiptPrintData>((await us.agent.get(`/api/payments/${first.id}/print-data`).expect(200)).body).balanceDueMinor).toBe(2000);
    // Refund payments have no receipt of their own (the credit note is the receipt).
    const refundPayment = await adminDb.payment.findFirstOrThrow({ where: { refundId: fx.us.refundId } });
    await us.agent.get(`/api/payments/${refundPayment.id}/print-data`).expect(404);
  });
});

describe('Z-report and X-report', () => {
  it('open session: live X-report for reports.view (never recorded); front desk and technician 403', async () => {
    const d = asData<ZReportPrintData>((await gb.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data?live=1`).expect(200)).body);
    expect(d).toMatchObject({ document: 'z_report', live: true, title: 'X-report (not closed)', closedAt: null, registerName: 'Main register' });
    expect(d.report.sales.invoices.count).toBe(2);
    expect(d.report.drawer.countedMinor).toBeNull();
    await desk.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data`).expect(403);
    await tech.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data`).expect(403);
    expect(copyOf((await gb.agent.post(`/api/register-sessions/${fx.gb.sessionId}/print-log`).send({ format: 'THERMAL_80', live: true }).expect(201)).body)).toBe(1);
    expect(await adminDb.salesDocumentPrint.count({ where: { documentId: fx.gb.sessionId } })).toBe(0);
  });

  it('closed session: the stored Z-report; its closer (front desk) may print it, COPY after the first print', async () => {
    const z = await db(gb).tx(async (tx) => {
      const s = await tx.registerSession.findFirstOrThrow({ where: { id: fx.gb.sessionId } });
      return zReportSummary((await loadSessionRows(tx, s, { countedCashMinor: 4000, cardTerminalTotalMinor: null, leftInDrawerMinor: 1000 })).input);
    });
    await adminDb.registerSession.update({
      where: { id: fx.gb.sessionId },
      data: {
        status: 'CLOSED', closedByUserId: desk.userId, closedAt: new Date(), expectedCashMinor: z.drawer.expectedMinor, countedCashMinor: 4000, overShortMinor: 4000 - z.drawer.expectedMinor,
        leftInDrawerMinor: 1000, closeNote: 'All good', zReport: z as object, version: { increment: 1 },
      },
    });
    const d = asData<ZReportPrintData>((await desk.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data?paper=FULL_PAGE`).expect(200)).body);
    expect(d).toMatchObject({ live: false, title: 'Z-report', closedByName: 'Frank', closeNote: 'All good', copy: false, paper: 'FULL_PAGE' });
    expect(d.report).toEqual(JSON.parse(JSON.stringify(z)));
    expect(copyOf((await desk.agent.post(`/api/register-sessions/${fx.gb.sessionId}/print-log`).send({ format: 'A4' }).expect(201)).body)).toBe(1);
    expect(asData<ZReportPrintData>((await gb.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data`).expect(200)).body).copy).toBe(true);
    const other = await addMember(app, adminDb, gb.shopId, 'FRONT_DESK', 'Fiona Desk');
    await other.agent.get(`/api/register-sessions/${fx.gb.sessionId}/print-data`).expect(403);
  });
});

describe('receipt emails (PR3, E31)', () => {
  it('invoice to the customer email: Message row, stored HTML, outbox, timeline, no ticketId', async () => {
    const res = SendDocumentEmailResponse.parse((await desk.agent.post(`/api/invoices/${fx.gb.invoiceId}/email`).send({}).expect(202)).body);
    expect(res.toMasked).toBe(`${fx.gb.customerEmail[0]}•••@test.repairos.dev`);
    const m = await adminDb.message.findUniqueOrThrow({ where: { id: res.messageId } });
    expect(m).toMatchObject({ channel: 'EMAIL', trigger: 'INVOICE', invoiceId: fx.gb.invoiceId, ticketId: null, customerId: fx.gb.customerId, to: fx.gb.customerEmail, status: 'SENT', sentByUserId: desk.userId });
    expect(m.subject).toMatch(/^Camden Phone Clinic: receipt INV-\d{5}$/);
    expect(m.html).toContain('VAT invoice');
    expect(m.body).toContain('Bill to: Ana Lopez');
    const mails = await emailsTo(fx.gb.customerEmail);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.html).toBe(m.html);
    expect(mails[0]!.html).not.toMatch(/unsubscribe/i);
    const tl = TimelineResponse.parse((await gb.agent.get(`/api/tickets/${fx.gb.ticketId}/timeline`).expect(200)).body);
    const ev = tl.items.find((e) => e.type === 'invoice_emailed');
    expect(ev?.data).toMatchObject({ document: 'invoice', messageId: res.messageId, toMasked: res.toMasked });
  });

  it('a repeat within a minute (double click) returns the same message', async () => {
    const [a, b] = await Promise.all([
      gb.agent.post(`/api/refunds/${fx.gb.refundId}/email`).send({ to: 'Twice@Example.test' }),
      gb.agent.post(`/api/refunds/${fx.gb.refundId}/email`).send({ to: 'twice@example.test' }),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const id = (a.body as SendDocumentEmailResponse).messageId;
    expect((b.body as SendDocumentEmailResponse).messageId).toBe(id);
    const m = await adminDb.message.findUniqueOrThrow({ where: { id } });
    expect(m).toMatchObject({ trigger: 'CREDIT_NOTE', refundId: fx.gb.refundId, to: 'twice@example.test' });
    expect(m.subject).toMatch(/: credit note CN-\d{5}$/);
    expect(await emailsTo('twice@example.test')).toHaveLength(1);
  });

  it('walk-in: EMAIL_REQUIRED without an address; a typed address is used and saved to no customer', async () => {
    const r = await us.agent.post(`/api/invoices/${fx.us.walkInInvoiceId}/email`).send({}).expect(400);
    expect(r.body.code).toBe('EMAIL_REQUIRED');
    await us.agent.post(`/api/invoices/${fx.us.walkInInvoiceId}/email`).send({ to: 'not-an-email' }).expect(400);
    const to = uniqueEmail('walkin');
    const res = SendDocumentEmailResponse.parse((await us.agent.post(`/api/invoices/${fx.us.walkInInvoiceId}/email`).send({ to }).expect(202)).body);
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: res.messageId } })).toMatchObject({ customerId: null, ticketId: null, to, status: 'SENT' });
    expect(await adminDb.customer.count({ where: { email: to } })).toBe(0);
    const other = uniqueEmail('other');
    await us.agent.post(`/api/invoices/${fx.us.invoiceId}/email`).send({ to: other }).expect(202);
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: fx.us.customerId } })).email).toBe(fx.us.customerEmail);
  });

  it('deposit and payment receipts', async () => {
    const d = SendDocumentEmailResponse.parse((await us.agent.post(`/api/payments/${fx.us.depositId}/email`).send({}).expect(202)).body);
    const dm = await adminDb.message.findUniqueOrThrow({ where: { id: d.messageId } });
    expect(dm).toMatchObject({ trigger: 'DEPOSIT_RECEIPT', paymentId: fx.us.depositId, to: fx.us.customerEmail, status: 'SENT' });
    expect(dm.subject).toMatch(/^Lone Star Repair: deposit receipt for /);
    expect(dm.html).toContain('Deposit receipt — not a tax invoice');
    const p = SendDocumentEmailResponse.parse((await us.agent.post(`/api/payments/${fx.us.laterPaymentId}/email`).send({ to: 'pay@example.test' }).expect(202)).body);
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: p.messageId } })).toMatchObject({ trigger: 'PAYMENT_RECEIPT', paymentId: fx.us.laterPaymentId, status: 'SENT' });
  });

  it('a customer opted out of service email (or bounced) still gets the receipt asked for at the counter', async () => {
    await adminDb.customer.update({ where: { id: fx.us.customerId }, data: { serviceOptOutEmail: true, emailBouncedAt: new Date() } });
    const res = SendDocumentEmailResponse.parse((await us.agent.post(`/api/refunds/${fx.us.refundId}/email`).send({}).expect(202)).body);
    expect(await adminDb.message.findUniqueOrThrow({ where: { id: res.messageId } })).toMatchObject({ status: 'SENT', to: fx.us.customerEmail });
  });

  it('a bounce of a receipt typed at the counter does not mark the customer email; one to the stored email does', async () => {
    await adminDb.customer.update({ where: { id: fx.us.customerId }, data: { emailBouncedAt: null } });
    const engine = app.get(NotifyService).engine;
    const typed = await adminDb.message.findFirstOrThrow({ where: { shopId: us.shopId, trigger: 'INVOICE', invoiceId: fx.us.invoiceId, customerId: fx.us.customerId, NOT: { to: fx.us.customerEmail } } });
    const ref = (id: string) => ({ provider: 'RESEND' as const, eventId: `evt-${randomUUID()}`, providerMessageId: id, payload: null });
    await engine.applyEmailEvent(us.shopId, typed.id, 'bounced', 'mailbox full', ref(typed.id));
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: fx.us.customerId } })).emailBouncedAt).toBeNull();
    const stored = await adminDb.message.findFirstOrThrow({ where: { shopId: us.shopId, trigger: 'DEPOSIT_RECEIPT', to: fx.us.customerEmail } });
    await engine.applyEmailEvent(us.shopId, stored.id, 'bounced', 'no such user', ref(stored.id));
    expect((await adminDb.customer.findUniqueOrThrow({ where: { id: fx.us.customerId } })).emailBouncedAt).not.toBeNull();
  });

  it('a technician cannot send; erase clears the receipt address, body and HTML', async () => {
    await tech.agent.post(`/api/invoices/${fx.gb.invoiceId}/email`).send({}).expect(403);
    // The messaging half of customer erase (the customer still has an open ticket, so the full erase would refuse).
    await db(gb).tx((tx) => eraseCustomerMessaging(tx, gb.shopId, fx.gb.customerId, [], gb.userId));
    const msgs = await adminDb.message.findMany({ where: { shopId: gb.shopId, trigger: 'INVOICE', invoiceId: fx.gb.invoiceId } });
    expect(msgs.length).toBeGreaterThan(0);
    for (const m of msgs) {
      expect(m.html).toBe('[erased]');
      expect(m.body).toBe('[erased]');
      expect(m.to).not.toBe(fx.gb.customerEmail);
    }
  });
});

describe('sales_document_prints tenant isolation', () => {
  it('the scoped client and RLS see only their shop; rows are append-only; no cross-shop insert', async () => {
    const mine = await db(gb).client.salesDocumentPrint.findMany();
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((r) => r.shopId === gb.shopId)).toBe(true);
    expect(await db(gb).client.salesDocumentPrint.findMany({ where: { shopId: us.shopId } })).toEqual([]);
    const inShop = <T>(fn: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<T>) =>
      appDb.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.shop_id', ${gb.shopId}, true)`;
        return fn(tx);
      });
    const raw = await inShop((tx) => tx.$queryRaw<{ shopId: string }[]>`SELECT "shopId" FROM "sales_document_prints"`);
    expect(raw.length).toBeGreaterThan(0);
    expect(raw.every((r) => r.shopId === gb.shopId)).toBe(true);
    expect(await adminDb.salesDocumentPrint.count({ where: { shopId: us.shopId } })).toBeGreaterThan(0);
    await expect(inShop((tx) => tx.$executeRaw`UPDATE "sales_document_prints" SET "copies" = 2`)).rejects.toThrow();
    await expect(inShop((tx) => tx.$executeRaw`DELETE FROM "sales_document_prints"`)).rejects.toThrow();
    await expect(
      inShop((tx) => tx.$executeRaw`INSERT INTO "sales_document_prints" ("id", "shopId", "document", "documentId", "format", "copy") VALUES (${randomUUID()}, ${us.shopId}, 'invoice', 'x', 'A4', 1)`),
    ).rejects.toThrow();
  });
});
