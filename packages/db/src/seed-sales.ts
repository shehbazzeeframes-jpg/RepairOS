/**
 * Sprint 5 POS & money demo data (docs/stories/sprint5-pos-and-money.md), run after `seedPurchasing` (tracked parts with
 * stock). Per shop, as the table owner (RLS off; the immutability triggers still apply):
 *  - Settings → Sales and "Main register" (app_ensure_sales_defaults; market payment methods);
 *  - session #1 yesterday, CLOSED with a Z-report: INV-00001 cash sale of a tracked part (SALE movement, change given),
 *    INV-00002 split tender card + an "other" method, INV-00003 part-paid with a balance due ("Pay next visit"),
 *    INV-00004 refunded in full by CN-00001 (cash back, part restocked: SALE_RETURN), a bank-deposit pay-out, and a
 *    count that is slightly short with a note;
 *  - session #2 today, OPEN: a deposit on an open repair ticket (ticket payment state DEPOSIT).
 * Re-running removes this shop's sales rows first (the owner may DELETE; the app role never can) and recreates the
 * settings row, so the numbers start again at 1.
 */
import type { CountryCode, CurrencyCode, Prisma, PrismaClient, TaxClass } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { computeSale, formatDocumentNumber, zReportSummary, type ZReportInput } from '@repairos/contracts';
import { recomputeInvoiceBalance, recomputeTicketPayment, sessionExpectedCash } from './sales';
import { applyStockMovements } from './stock';

export interface SeedSalesShop {
  id: string;
  country: CountryCode;
  currency: CurrencyCode;
  pricesIncludeTax: boolean;
  ownerId: string;
  /** Front desk / manager who works the till (defaults to the owner). */
  cashierId?: string;
}

const DAY = 86_400_000;
const dateOnly = (d: Date) => new Date(`${d.toISOString().slice(0, 10)}T00:00:00Z`);
/** Minor units per major unit for the demo amounts (PKR is whole rupees, ×100 for "paisa-free" minor units). */
const MAJOR: Record<CurrencyCode, number> = { USD: 100, GBP: 100, PKR: 100 };
/** Market-sized amounts: PKR prices are ~250× the USD/GBP ones. */
const SCALE: Record<CurrencyCode, number> = { USD: 1, GBP: 1, PKR: 250 };

type Tx = Prisma.TransactionClient;

/** Removes the shop's Sprint 5 rows (children first) and the settings row (counters restart at 1). */
export async function clearSalesSeed(tx: Tx, shopId: string): Promise<void> {
  await tx.$executeRaw`UPDATE "tickets" SET "invoiceId" = NULL, "paymentState" = 'NONE', "depositMinor" = 0, "balanceDueMinor" = NULL WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`UPDATE "messages" SET "invoiceId" = NULL, "refundId" = NULL, "paymentId" = NULL WHERE "shopId" = ${shopId} AND ("invoiceId" IS NOT NULL OR "refundId" IS NOT NULL OR "paymentId" IS NOT NULL)`;
  await tx.$executeRaw`DELETE FROM "stock_movements" WHERE "shopId" = ${shopId} AND ("invoiceId" IS NOT NULL OR "refundId" IS NOT NULL)`;
  await tx.$executeRaw`DELETE FROM "refund_lines" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "payments" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "refunds" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "invoice_lines" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "invoices" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "cash_movements" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "register_session_notes" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "register_sessions" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "sales_idempotency_keys" WHERE "shopId" = ${shopId}`;
  await tx.$executeRaw`DELETE FROM "shop_sales_settings" WHERE "shopId" = ${shopId}`;
}

interface SeedLine {
  kind: 'PART' | 'ACCESSORY' | 'SERVICE' | 'CUSTOM';
  description: string;
  quantity: number;
  unitPriceMinor: number;
  taxClass: TaxClass;
  productId?: string;
  serviceId?: string;
  sku?: string | null;
  unitCostMinor?: number | null;
  tracked?: boolean;
  warrantyDays?: number | null;
}

interface SeedTender {
  method: 'CASH' | 'CARD' | 'OTHER';
  amountMinor: number;
  tenderedMinor?: number;
  cardLast4?: string;
  otherMethodId?: string;
  methodLabel: string;
  reference?: string;
}

export async function seedSales(prisma: PrismaClient, shop: SeedSalesShop): Promise<void> {
  const cashier = shop.cashierId ?? shop.ownerId;
  const cur = shop.currency;
  const m = (major: number) => Math.round(major * MAJOR[cur] * SCALE[cur]);
  const now = Date.now();
  const yesterday = new Date(now - DAY);
  const at = (base: Date, hour: number, minute = 0) => new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate(), hour, minute));

  await prisma.$transaction(
    async (tx) => {
      // The helpers use app_current_shop_id(): set the tenant for this transaction (RLS is off for the owner anyway).
      await tx.$executeRaw`SELECT set_config('app.shop_id', ${shop.id}, true)`;
      await clearSalesSeed(tx, shop.id);
      await tx.$executeRaw`SELECT app_ensure_sales_defaults(${shop.id})`;
      const settings = await tx.shopSalesSettings.findUniqueOrThrow({ where: { shopId: shop.id } });
      const methods = settings.otherPaymentMethods as { id: string; label: string; active: boolean }[];
      const register = await tx.register.findFirstOrThrow({ where: { shopId: shop.id, archivedAt: null }, orderBy: { createdAt: 'asc' } });

      const rates = await tx.taxRate.findMany({ where: { shopId: shop.id, archivedAt: null } });
      const rateFor = (taxClass: TaxClass) => {
        if (taxClass === 'EXEMPT') return { id: null, name: null, rateMilliPct: 0 };
        const r = rates.find((x) => (taxClass === 'GOODS' ? x.isDefaultGoods : x.isDefaultServices)) ?? rates[0];
        return r ? { id: r.id, name: r.name, rateMilliPct: r.rateMilliPct } : { id: null, name: null, rateMilliPct: 0 };
      };
      const parts = await tx.product.findMany({ where: { shopId: shop.id, archivedAt: null, trackStock: true }, orderBy: { sku: 'asc' } });
      const levels = await tx.stockLevel.findMany({ where: { shopId: shop.id, productId: { in: parts.map((p) => p.id) } } });
      const inStock = parts.filter((p) => (levels.find((l) => l.productId === p.id)?.onHand ?? 0) >= 2);
      const service = await tx.service.findFirst({ where: { shopId: shop.id, archivedAt: null }, orderBy: { name: 'asc' } });
      const customers = await tx.customer.findMany({ where: { shopId: shop.id, erasedAt: null }, orderBy: { createdAt: 'asc' }, take: 4 });

      const float = m(100);
      const session1 = await tx.registerSession.create({
        data: {
          shopId: shop.id,
          registerId: register.id,
          number: 1,
          openedByUserId: cashier,
          openedAt: at(yesterday, 9),
          openingFloatMinor: float,
          openingVarianceMinor: 0,
          businessDateOpened: dateOnly(yesterday),
        },
      });

      let invoiceNo = 0;
      let creditNo = 0;
      const createdInvoices: { id: string; totalMinor: number; lines: { id: string; productId: string | null; quantity: number; net: number; tax: number; total: number; rateName: string | null; rate: number }[] }[] = [];

      const issue = async (o: {
        lines: SeedLine[];
        tenders: SeedTender[];
        customerIdx?: number;
        issuedAt: Date;
        unpaidReason?: 'PAY_NEXT_VISIT';
      }) => {
        const resolved = o.lines.map((l) => ({ ...l, rate: rateFor(l.taxClass) }));
        const sale = computeSale(
          resolved.map((l) => ({ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineDiscountMinor: 0, taxClass: l.taxClass, taxRateName: l.rate.name, rateMilliPct: l.rate.rateMilliPct })),
          0,
          { pricesIncludeTax: shop.pricesIncludeTax, currency: cur },
        );
        const invoiceId = randomUUID();
        const lineIds = resolved.map(() => randomUUID());
        const customer = o.customerIdx === undefined ? null : (customers[o.customerIdx] ?? null);
        // Stock first (deferred FK to the invoice), then the number, then the invoice (lock order).
        const sold = resolved.map((l, i) => ({ l, i })).filter(({ l }) => l.tracked && l.productId);
        if (sold.length > 0) {
          await applyStockMovements(
            tx,
            { shopId: shop.id, userId: cashier },
            sold.map(({ l, i }) => ({ productId: l.productId!, kind: 'SALE' as const, quantity: -l.quantity, invoiceId, invoiceLineId: lineIds[i]! })),
          );
        }
        invoiceNo += 1;
        await tx.$executeRaw`UPDATE "shop_sales_settings" SET "nextInvoiceNumber" = ${invoiceNo + 1} WHERE "shopId" = ${shop.id}`;
        const exemptNet = sale.lines.reduce((s, l, i) => s + (resolved[i]!.taxClass === 'EXEMPT' ? l.netMinor : 0), 0);
        await tx.invoice.create({
          data: {
            id: invoiceId,
            shopId: shop.id,
            number: invoiceNo,
            numberDisplay: formatDocumentNumber(settings.invoicePrefix, invoiceNo),
            customerId: customer?.id ?? null,
            billToName: customer ? customer.displayName : null,
            billToEmail: customer?.email ?? null,
            currency: cur,
            pricesIncludeTax: shop.pricesIncludeTax,
            grossSubtotalMinor: sale.totals.grossSubtotalMinor,
            lineDiscountMinor: 0,
            subtotalMinor: sale.totals.subtotalMinor,
            taxTotalMinor: sale.totals.taxTotalMinor,
            exemptNetMinor: exemptNet,
            totalMinor: sale.totals.totalMinor,
            sessionId: session1.id,
            registerId: register.id,
            businessDate: dateOnly(o.issuedAt),
            issuedAt: o.issuedAt,
            createdByUserId: cashier,
            unpaidReason: o.unpaidReason ?? null,
          },
        });
        await tx.invoiceLine.createMany({
          data: resolved.map((l, i) => {
            const a = sale.lines[i]!;
            const warrantyDays = l.warrantyDays ?? null;
            return {
              id: lineIds[i]!,
              shopId: shop.id,
              invoiceId,
              position: i,
              kind: l.kind,
              productId: l.productId ?? null,
              serviceId: l.serviceId ?? null,
              description: l.description,
              sku: l.sku ?? null,
              quantity: l.quantity,
              listUnitPriceMinor: l.unitPriceMinor,
              unitPriceMinor: l.unitPriceMinor,
              taxClass: l.taxClass,
              taxRateId: l.rate.id,
              taxRateName: l.rate.name,
              rateMilliPct: a.rateMilliPct,
              grossMinor: a.grossMinor,
              netMinor: a.netMinor,
              taxMinor: a.taxMinor,
              totalMinor: a.totalMinor,
              unitCostMinor: l.unitCostMinor ?? null,
              warrantyDays,
              warrantyEndsOn: warrantyDays ? dateOnly(new Date(o.issuedAt.getTime() + warrantyDays * DAY)) : null,
              createdAt: o.issuedAt,
            };
          }),
        });
        for (const t of o.tenders) {
          const tendered = t.method === 'CASH' ? (t.tenderedMinor ?? t.amountMinor) : null;
          await tx.payment.create({
            data: {
              shopId: shop.id,
              kind: 'SALE',
              invoiceId,
              customerId: customer?.id ?? null,
              method: t.method,
              otherMethodId: t.otherMethodId ?? null,
              methodLabel: t.methodLabel,
              amountMinor: t.amountMinor,
              tenderedMinor: tendered,
              changeMinor: tendered === null ? null : tendered - t.amountMinor,
              cardLast4: t.cardLast4 ?? null,
              reference: t.reference ?? null,
              sessionId: session1.id,
              registerId: register.id,
              businessDate: dateOnly(o.issuedAt),
              createdByUserId: cashier,
              createdAt: o.issuedAt,
            },
          });
        }
        await recomputeInvoiceBalance(tx, invoiceId);
        createdInvoices.push({
          id: invoiceId,
          totalMinor: sale.totals.totalMinor,
          lines: resolved.map((l, i) => ({
            id: lineIds[i]!,
            productId: l.tracked ? (l.productId ?? null) : null,
            quantity: l.quantity,
            net: sale.lines[i]!.netMinor,
            tax: sale.lines[i]!.taxMinor,
            total: sale.lines[i]!.totalMinor,
            rateName: l.rate.name,
            rate: sale.lines[i]!.rateMilliPct,
          })),
        });
        return { invoiceId, customer, totalMinor: sale.totals.totalMinor };
      };

      const partLine = (idx: number, quantity = 1): SeedLine | null => {
        const p = inStock[idx];
        if (!p) return null;
        return {
          kind: 'PART',
          description: p.name,
          quantity,
          unitPriceMinor: p.priceMinor,
          taxClass: p.taxClass,
          productId: p.id,
          sku: p.sku,
          unitCostMinor: p.costMinor,
          tracked: true,
          warrantyDays: p.warrantyDays ?? settings.defaultProductWarrantyDays,
        };
      };
      const customLine = (description: string, major: number): SeedLine => ({ kind: 'CUSTOM', description, quantity: 1, unitPriceMinor: m(major), taxClass: 'GOODS' });
      const serviceLine = (): SeedLine =>
        service
          ? { kind: 'SERVICE', description: service.name, quantity: 1, unitPriceMinor: service.priceMinor, taxClass: service.taxClass, serviceId: service.id, warrantyDays: service.warrantyDays }
          : { kind: 'CUSTOM', description: 'Diagnostic', quantity: 1, unitPriceMinor: m(30), taxClass: 'SERVICES' };

      // INV-00001: cash sale of a tracked part; customer hands over a round note.
      const l1 = partLine(0) ?? customLine('Tempered glass screen protector', 15);
      const inv1 = await issue({ lines: [l1], tenders: [], issuedAt: at(yesterday, 10, 12) });
      const roundUp = (x: number) => Math.ceil(x / m(20)) * m(20);
      await tx.payment.create({
        data: cashSale(shop.id, inv1.invoiceId, null, inv1.totalMinor, roundUp(inv1.totalMinor + 1), session1.id, register.id, at(yesterday, 10, 12), cashier),
      });
      await recomputeInvoiceBalance(tx, inv1.invoiceId);

      // INV-00002: split tender, card + the market's first "other" method.
      const inv2Lines = [serviceLine(), customLine('USB-C charging cable', 12)];
      const other = methods[0];
      const draft2 = computeSale(
        inv2Lines.map((l) => ({ quantity: l.quantity, unitPriceMinor: l.unitPriceMinor, lineDiscountMinor: 0, taxClass: l.taxClass, taxRateName: rateFor(l.taxClass).name, rateMilliPct: rateFor(l.taxClass).rateMilliPct })),
        0,
        { pricesIncludeTax: shop.pricesIncludeTax, currency: cur },
      ).totals.totalMinor;
      const cardPart = Math.floor(draft2 / 2 / 100) * 100;
      await issue({
        lines: inv2Lines,
        customerIdx: 0,
        issuedAt: at(yesterday, 11, 40),
        tenders: [
          { method: 'CARD', amountMinor: cardPart, cardLast4: '4242', methodLabel: 'Card' },
          other
            ? { method: 'OTHER', amountMinor: draft2 - cardPart, otherMethodId: other.id, methodLabel: other.label, reference: 'TX-58213' }
            : { method: 'CARD', amountMinor: draft2 - cardPart, cardLast4: '1881', methodLabel: 'Card' },
        ],
      });

      // INV-00003: part-paid in cash, balance due next visit.
      const inv3Lines = [partLine(1) ?? customLine('Phone case', 25), customLine('Data transfer', 20)];
      const inv3 = await issue({ lines: inv3Lines, tenders: [], customerIdx: 1, issuedAt: at(yesterday, 14, 5), unpaidReason: 'PAY_NEXT_VISIT' });
      const part3 = Math.max(100, Math.floor(inv3.totalMinor / 2 / 100) * 100);
      await tx.payment.create({ data: cashSale(shop.id, inv3.invoiceId, inv3.customer?.id ?? null, part3, part3, session1.id, register.id, at(yesterday, 14, 5), cashier) });
      await recomputeInvoiceBalance(tx, inv3.invoiceId);

      // INV-00004: paid by card, then refunded in full with CN-00001 (cash back, part restocked).
      const l4 = partLine(0) ?? customLine('Wireless earbuds', 40);
      const inv4 = await issue({ lines: [l4], customerIdx: 2, issuedAt: at(yesterday, 15, 30), tenders: [] });
      await tx.payment.create({
        data: {
          shopId: shop.id, kind: 'SALE', invoiceId: inv4.invoiceId, customerId: inv4.customer?.id ?? null, method: 'CARD', methodLabel: 'Card', amountMinor: inv4.totalMinor, cardLast4: '0005',
          sessionId: session1.id, registerId: register.id, businessDate: dateOnly(yesterday), createdByUserId: cashier, createdAt: at(yesterday, 15, 30),
        },
      });
      await recomputeInvoiceBalance(tx, inv4.invoiceId);
      const created4 = createdInvoices.find((x) => x.id === inv4.invoiceId)!;
      const refundId = randomUUID();
      const refundAt = at(yesterday, 16, 45);
      const restock = created4.lines.filter((l) => l.productId);
      if (restock.length > 0) {
        await applyStockMovements(
          tx,
          { shopId: shop.id, userId: cashier },
          restock.map((l) => ({ productId: l.productId!, kind: 'SALE_RETURN' as const, quantity: l.quantity, invoiceId: inv4.invoiceId, invoiceLineId: l.id, refundId })),
        );
      }
      creditNo += 1;
      await tx.$executeRaw`UPDATE "shop_sales_settings" SET "nextCreditNoteNumber" = ${creditNo + 1} WHERE "shopId" = ${shop.id}`;
      const net = created4.lines.reduce((s, l) => s + l.net, 0);
      const tax = created4.lines.reduce((s, l) => s + l.tax, 0);
      await tx.refund.create({
        data: {
          id: refundId, shopId: shop.id, kind: 'INVOICE', number: creditNo, numberDisplay: formatDocumentNumber(settings.creditNotePrefix, creditNo), invoiceId: inv4.invoiceId,
          customerId: inv4.customer?.id ?? null, billToName: inv4.customer ? inv4.customer.displayName : null,
          reason: 'FAULTY', netMinor: net, taxMinor: tax, totalMinor: net + tax, paidOutMinor: net + tax, sessionId: session1.id, registerId: register.id,
          businessDate: dateOnly(yesterday), createdByUserId: cashier, createdAt: refundAt,
        },
      });
      await tx.refundLine.createMany({
        data: created4.lines.map((l) => ({
          shopId: shop.id, refundId, invoiceLineId: l.id, quantity: l.quantity, netMinor: l.net, taxMinor: l.tax, totalMinor: l.net + l.tax, taxRateName: l.rateName, rateMilliPct: l.rate,
          restockedQuantity: l.productId ? l.quantity : 0, createdAt: refundAt,
        })),
      });
      await tx.payment.create({
        data: {
          shopId: shop.id, kind: 'REFUND', invoiceId: inv4.invoiceId, refundId, customerId: inv4.customer?.id ?? null, method: 'CASH', methodLabel: 'Cash', amountMinor: -(net + tax),
          sessionId: session1.id, registerId: register.id, businessDate: dateOnly(yesterday), createdByUserId: cashier, createdAt: refundAt,
        },
      });
      await recomputeInvoiceBalance(tx, inv4.invoiceId);

      // Pay-out to the bank, then close with a small shortage and a note.
      await tx.cashMovement.create({
        data: { shopId: shop.id, sessionId: session1.id, kind: 'PAY_OUT', amountMinor: m(20), reason: 'BANK_DEPOSIT', createdByUserId: shop.ownerId, createdAt: at(yesterday, 17), businessDate: dateOnly(yesterday) },
      });
      const expected = await sessionExpectedCash(tx, session1.id);
      const counted = expected - m(1);
      const left = Math.min(float, counted);
      const zInput = await zReportInputFor(tx, session1.id, { countedCashMinor: counted, cardTerminalTotalMinor: null, leftInDrawerMinor: left });
      const z = zReportSummary(zInput);
      await tx.registerSession.update({
        where: { id: session1.id },
        data: {
          status: 'CLOSED', closedByUserId: shop.ownerId, closedAt: at(yesterday, 18), expectedCashMinor: expected, countedCashMinor: counted, overShortMinor: counted - expected,
          leftInDrawerMinor: left, closeNote: 'Short by one — probably change on the refund.', countAttempts: [{ countedMinor: counted, at: at(yesterday, 18).toISOString(), userId: shop.ownerId }],
          zReport: z as unknown as Prisma.InputJsonValue, version: 2,
        },
      });

      // Session #2 today (OPEN): a deposit on the oldest open repair ticket.
      const session2 = await tx.registerSession.create({
        data: { shopId: shop.id, registerId: register.id, number: 2, openedByUserId: cashier, openedAt: new Date(now - 2 * 3_600_000), openingFloatMinor: left, businessDateOpened: dateOnly(new Date(now)) },
      });
      const ticket = await tx.ticket.findFirst({ where: { shopId: shop.id, statusCategory: 'OPEN' }, orderBy: { createdAt: 'asc' } });
      if (ticket) {
        const deposit = m(40);
        await tx.payment.create({
          data: {
            shopId: shop.id, kind: 'DEPOSIT', ticketId: ticket.id, customerId: ticket.customerId, method: 'CASH', methodLabel: 'Cash', amountMinor: deposit, tenderedMinor: deposit, changeMinor: 0,
            sessionId: session2.id, registerId: register.id, businessDate: dateOnly(new Date(now)), createdByUserId: cashier, createdAt: new Date(now - 3_600_000),
          },
        });
        await recomputeTicketPayment(tx, [ticket.id]);
      }
      console.log(`[seed]   sales: ${invoiceNo} invoices, ${creditNo} credit note, register sessions #1 (closed) and #2 (open)${ticket ? ', a deposit on a ticket' : ''}`);
    },
    { timeout: 60_000 },
  );
}

function cashSale(shopId: string, invoiceId: string, customerId: string | null, amountMinor: number, tenderedMinor: number, sessionId: string, registerId: string, createdAt: Date, userId: string) {
  return {
    shopId, kind: 'SALE', invoiceId, customerId, method: 'CASH', methodLabel: 'Cash', amountMinor, tenderedMinor, changeMinor: tenderedMinor - amountMinor,
    sessionId, registerId, businessDate: dateOnly(createdAt), createdByUserId: userId, createdAt,
  } satisfies Prisma.PaymentUncheckedCreateInput;
}

/** The Z-report input from the session's own rows (what the close endpoint will do). */
async function zReportInputFor(tx: Tx, sessionId: string, close: ZReportInput['close']): Promise<ZReportInput> {
  const session = await tx.registerSession.findUniqueOrThrow({ where: { id: sessionId } });
  const [invoices, payments, refunds, movements] = await Promise.all([
    tx.invoice.findMany({ where: { sessionId } }),
    tx.payment.findMany({ where: { sessionId } }),
    tx.refund.findMany({ where: { sessionId } }),
    tx.cashMovement.findMany({ where: { sessionId } }),
  ]);
  const live = invoices.filter((i) => !i.voidedAt).map((i) => i.id);
  const [lines, refundLines] = await Promise.all([
    tx.invoiceLine.findMany({ where: { invoiceId: { in: live } } }),
    tx.refundLine.findMany({ where: { refundId: { in: refunds.filter((r) => r.kind === 'INVOICE').map((r) => r.id) } } }),
  ]);
  const voided = new Set(invoices.filter((i) => i.voidedAt).map((i) => i.id));
  return {
    openingFloatMinor: session.openingFloatMinor,
    openingVarianceMinor: session.openingVarianceMinor,
    invoices: invoices.map((i) => ({ totalMinor: i.totalMinor, lineDiscountMinor: i.lineDiscountMinor, orderDiscountMinor: i.orderDiscountMinor, balanceDueMinor: i.balanceDueMinor, voided: !!i.voidedAt })),
    invoiceLines: lines.map((l) => ({ taxClass: l.taxClass, taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct, netMinor: l.netMinor, taxMinor: l.taxMinor })),
    refunds: refunds.map((r) => ({ kind: r.kind as 'INVOICE' | 'DEPOSIT', totalMinor: r.totalMinor })),
    refundLines: refundLines.map((l) => ({ taxRateName: l.taxRateName, rateMilliPct: l.rateMilliPct, netMinor: l.netMinor, taxMinor: l.taxMinor })),
    payments: payments.map((p) => ({
      kind: p.kind as 'SALE' | 'DEPOSIT' | 'DEPOSIT_RETURN' | 'REFUND',
      method: p.method as 'CASH' | 'CARD' | 'OTHER',
      amountMinor: p.amountMinor,
      roundingMinor: p.roundingMinor,
      voided: p.kind === 'SALE' && !!p.invoiceId && voided.has(p.invoiceId),
      otherMethodId: p.otherMethodId,
      methodLabel: p.methodLabel,
    })),
    cashMovements: movements.map((c) => ({ kind: c.kind as 'PAY_IN' | 'PAY_OUT', amountMinor: c.amountMinor, reason: c.reason })),
    close,
  };
}
