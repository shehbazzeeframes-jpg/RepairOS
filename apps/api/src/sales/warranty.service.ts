/**
 * Warranty (§9, WA1–WA3, E34–E37): a device's covered lines, and warranty lines on a warranty ticket — a copy of the
 * original line (and its included parts) at price 0, reason WARRANTY, linked to what it covers. ACTIVE originals
 * need only `tickets.edit`; anything else needs `pos.discount` (409 WARRANTY_LINE_NOT_COVERED otherwise).
 */
import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type AddWarrantyItemInput, type DeviceWarrantyResponse, hasPermission, type TaxClass, type TicketItemsResponse, type WarrantyLine } from '@repairos/contracts';
import type { ScopedTx, Ticket, TicketItem } from '@repairos/db';
import type { Actor } from '../auth/auth-context';
import { apiError, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { amountsData, applyLineStock, assertLinesEditable, compute, finishLineWrite, lineContext, nextPosition, rateFor, staleQuote } from '../quotes/lines';
import { QuotesService } from '../quotes/quotes.service';
import { lockTickets } from '../repair/locks';
import { loadShopInfo } from '../repair/read';
import { ticketWarrantyLines } from './sales-read';

interface SourceLine {
  kind: 'SERVICE' | 'PART' | 'CUSTOM';
  serviceId: string | null;
  productId: string | null;
  description: string;
  quantity: number;
  unitPriceMinor: number;
  taxClass: TaxClass;
  taxRateId: string | null;
  chargeMode: string | null;
}

const itemKind = (k: string): SourceLine['kind'] => (k === 'ACCESSORY' ? 'PART' : (k as SourceLine['kind']));

@Injectable()
export class WarrantyService {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(QuotesService) private readonly quotes: QuotesService,
  ) {}

  private db(actor: Actor) {
    return this.prisma.forShop({ shopId: actor.shopId, userId: actor.userId });
  }

  /** Every covered line of the device's tickets, newest ticket first. */
  private async deviceLines(tx: ScopedTx, deviceId: string, now: Date): Promise<WarrantyLine[]> {
    const shop = await loadShopInfo(tx);
    const tickets = await tx.ticket.findMany({ where: { deviceId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    const out: WarrantyLine[] = [];
    for (const t of tickets) out.push(...(await ticketWarrantyLines(tx, t, shop, now)));
    return out;
  }

  async deviceWarranty(actor: Actor, deviceId: string, now = new Date()): Promise<DeviceWarrantyResponse> {
    return this.db(actor).tx(async (tx) => {
      const d = await tx.device.findFirst({ where: { id: deviceId }, select: { id: true } });
      if (!d) throw notFound();
      return { items: await this.deviceLines(tx, deviceId, now) };
    });
  }

  async addWarrantyItem(actor: Actor, ticketId: string, input: AddWarrantyItemInput, now = new Date()): Promise<TicketItemsResponse> {
    const warnings = await this.db(actor).tx(async (tx) => {
      await lockTickets(tx, [ticketId], 'update');
      const t = await tx.ticket.findFirst({ where: { id: ticketId } });
      if (!t) throw notFound();
      if (!t.warrantyOfTicketId) throw apiError('WARRANTY_NOT_ALLOWED');
      await assertLinesEditable(tx, t);
      if (t.itemsVersion !== input.itemsVersion) throw staleQuote();

      const covered = await this.deviceLines(tx, t.deviceId, now);
      const line = covered.find((l) => (input.fromInvoiceLineId ? l.invoiceLineId === input.fromInvoiceLineId : l.ticketItemId === input.fromTicketItemId && l.basedOnCollection));
      if (!line) throw notFound('This line is not on a ticket of this device.');
      if (line.status !== 'ACTIVE' && !hasPermission(actor.role, 'pos.discount')) throw apiError('WARRANTY_LINE_NOT_COVERED');

      const { main, children } = await this.sourceLines(tx, input);
      const ctx = await lineContext(tx, actor, t, now);
      let { position } = await nextPosition(tx, t.id);
      const created: TicketItem[] = [];
      const insert = async (src: SourceLine, parentItemId: string | null) => {
        const rate = rateFor(ctx, src.taxClass, src.taxRateId);
        const amounts = compute(ctx, { quantity: src.quantity, unitPriceMinor: 0, taxClass: src.taxClass, rateMilliPct: rate.rateMilliPct });
        const product = src.productId ? await tx.product.findFirst({ where: { id: src.productId }, select: { trackStock: true, costMinor: true, archivedAt: true } }) : null;
        const tracked = !!product?.trackStock;
        const item = await tx.ticketItem.create({
          data: {
            id: randomUUID(),
            shopId: actor.shopId,
            ticketId: t.id,
            position: position++,
            kind: src.kind,
            serviceId: src.serviceId,
            productId: src.productId,
            parentItemId,
            chargeMode: parentItemId ? (src.chargeMode as 'INCLUDED' | 'SEPARATE' | null) : null,
            description: src.description.slice(0, 120),
            quantity: src.quantity,
            listUnitPriceMinor: src.unitPriceMinor,
            unitPriceMinor: 0,
            priceOverrideReason: 'WARRANTY',
            taxClass: src.taxClass,
            taxRateId: rate.taxRateId,
            taxRateName: rate.taxRateName,
            ...amountsData(amounts),
            warrantyDays: 0,
            stockState: tracked ? 'CONSUMED' : 'NOT_TRACKED',
            stockedQuantity: tracked ? src.quantity : 0,
            unitCostMinor: product ? product.costMinor : null,
            warrantyClaim: true,
            warrantyOfInvoiceLineId: input.fromInvoiceLineId ?? null,
            warrantyOfTicketItemId: input.fromTicketItemId ?? null,
            createdByUserId: actor.userId,
          },
        });
        created.push(item);
        await tx.ticketEvent.create({
          data: {
            shopId: actor.shopId,
            ticketId: t.id,
            actorUserId: actor.userId,
            type: 'item_added',
            data: { itemId: item.id, kind: item.kind, description: item.description, quantity: item.quantity, total: { amountMinor: 0, currency: t.currency }, parentItemId, isCustom: item.kind === 'CUSTOM' },
          },
        });
        return item;
      };
      const parent = await insert(main, null);
      for (const c of children) await insert(c, parent.id);
      const stockMoves = created.filter((i) => i.productId && i.stockState === 'CONSUMED').map((i) => ({ itemId: i.id, productId: i.productId!, quantity: -i.stockedQuantity }));
      const w = await applyLineStock(tx, ctx, [{ items: created, skippedParts: [], stockMoves, productNames: new Map(created.filter((i) => i.productId).map((i) => [i.productId!, i.description])) }]);
      await finishLineWrite(tx, t as Ticket);
      return w;
    });
    return this.db(actor).tx((tx) => this.quotes.itemsResponse(tx, actor, ticketId, now, warnings.length ? { warnings } : {}));
  }

  private async sourceLines(tx: ScopedTx, input: AddWarrantyItemInput): Promise<{ main: SourceLine; children: SourceLine[] }> {
    if (input.fromInvoiceLineId) {
      const l = await tx.invoiceLine.findFirst({ where: { id: input.fromInvoiceLineId } });
      if (!l) throw notFound();
      const kids = await tx.invoiceLine.findMany({ where: { parentLineId: l.id, chargeMode: 'INCLUDED' }, orderBy: { position: 'asc' } });
      const of = (x: typeof l): SourceLine => ({
        kind: itemKind(x.kind),
        serviceId: x.serviceId,
        productId: x.productId,
        description: x.description,
        quantity: x.quantity,
        unitPriceMinor: x.unitPriceMinor,
        taxClass: x.taxClass as TaxClass,
        taxRateId: x.taxRateId,
        chargeMode: x.chargeMode,
      });
      return { main: of(l), children: kids.map(of) };
    }
    const i = await tx.ticketItem.findFirst({ where: { id: input.fromTicketItemId! } });
    if (!i) throw notFound();
    const kids = await tx.ticketItem.findMany({ where: { parentItemId: i.id, chargeMode: 'INCLUDED' }, orderBy: { position: 'asc' } });
    const of = (x: typeof i): SourceLine => ({
      kind: itemKind(x.kind),
      serviceId: x.serviceId,
      productId: x.productId,
      description: x.description,
      quantity: x.quantity,
      unitPriceMinor: x.unitPriceMinor,
      taxClass: x.taxClass as TaxClass,
      taxRateId: x.taxRateId,
      chargeMode: x.chargeMode,
    });
    return { main: of(i), children: kids.map(of) };
  }
}
