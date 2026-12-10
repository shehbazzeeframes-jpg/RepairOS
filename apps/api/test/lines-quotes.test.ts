/**
 * Sprint 3 §2: ticket lines through the contracts tax engine (US/UK/PK), permissions (front desk can't discount or
 * override), linked parts, limits, pricing lock after close, itemsVersion concurrency, estimate → line, quote
 * revisions (send, out of date, supersede, staleness), staff decisions and the quote status rules.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  computeLine,
  computeTicketTotals,
  QuoteRevisionListResponse,
  RecordDecisionResponse,
  SendQuoteResponse,
  TicketDetail,
  TicketDetailSprint3,
  TicketItemsResponse,
  TicketListResponse,
  TimelineResponse,
  type CountryCode,
  type TaxRate,
} from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auditOf } from './fixtures';
import { createTestApp } from './helpers';
import { checkInNew, statuses, usPhone } from './s2';
import { addItem, createPart, createService, items, shopTeam, type ShopTeam, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let us: ShopTeam;
let svc: { id: string };
let partSep: { id: string };

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  us = await shopTeam(app, adminDb, 'US', 'Lines Shop');
  // US state sales tax 8.875% on goods and services.
  const rates = (await us.owner.agent.get('/api/shop/tax-rates').expect(200)).body as { items: TaxRate[] };
  await us.owner.agent.patch(`/api/shop/tax-rates/${rates.items[0]!.id}`).send({ rateMilliPct: 8875 }).expect(200);
  const included = await createPart(us.owner.agent, { name: 'Adhesive strip', sku: 'ADH-1', price: usd(500) });
  partSep = await createPart(us.owner.agent, { name: 'Tempered glass', sku: 'TG-1', price: usd(1999) });
  svc = await createService(us.owner.agent, {
    name: 'Screen replacement',
    deviceType: 'PHONE',
    brand: 'Apple',
    model: 'iPhone 13',
    price: usd(12999),
    parts: [
      { productId: included.id, quantity: 2, chargeMode: 'INCLUDED' },
      { productId: partSep.id, quantity: 1, chargeMode: 'SEPARATE' },
    ],
  });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

/** Every stored line equals computeLine(...) of its inputs, and the totals equal computeTicketTotals(lines). */
function expectEngine(r: TicketItemsResponse) {
  for (const i of r.items) {
    const want = computeLine(
      { quantity: i.quantity, unitPriceMinor: i.unitPriceMinor, discountMinor: i.discountMinor, taxClass: i.taxClass, rateMilliPct: i.rateMilliPct },
      { pricesIncludeTax: r.pricesIncludeTax, currency: r.currency },
    );
    expect({ gross: i.grossMinor, net: i.netMinor, tax: i.taxMinor, total: i.totalMinor }).toEqual({ gross: want.grossMinor, net: want.netMinor, tax: want.taxMinor, total: want.totalMinor });
  }
  const t = computeTicketTotals(r.items);
  expectRowsAddUp(r.totals);
  expect(r.totals).toMatchObject({ grossSubtotalMinor: t.grossSubtotalMinor, subtotalMinor: t.subtotalMinor, taxTotalMinor: t.taxTotalMinor, totalMinor: t.totalMinor, discountTotalMinor: t.discountTotalMinor });
}

/** Review M1: the rows a customer sees add up (exclusive: gross − discount + tax; inclusive: gross − discount). */
function expectRowsAddUp(totals: TicketItemsResponse['totals']) {
  const shown = totals.pricesIncludeTax
    ? totals.grossSubtotalMinor - totals.discountTotalMinor
    : totals.grossSubtotalMinor - totals.discountTotalMinor + totals.taxTotalMinor;
  expect(shown).toBe(totals.totalMinor);
}

describe('lines and totals through the engine (LI1–LI3)', () => {
  it('US 8.875% exclusive: a service adds its parts (included at 0, separate at price); qty 3; totals = engine', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id }, quantity: 3 });
    expect(r.items.map((i) => [i.kind, i.chargeMode, i.unitPriceMinor, i.quantity])).toEqual([
      ['SERVICE', null, 12999, 3],
      ['PART', 'INCLUDED', 0, 6],
      ['PART', 'SEPARATE', 1999, 3],
    ]);
    expect(r.items[1]!.parentItemId).toBe(r.items[0]!.id);
    expect(r.items[0]!.taxRateName).toBe('Sales tax');
    expect(r.items[0]).toMatchObject({ grossMinor: 38997, taxMinor: 3461, totalMinor: 42458 });
    expectEngine(r);
    expect(r.itemsVersion).toBe(1);
    const detail = TicketDetailSprint3.parse((await us.frontDesk.agent.get(`/api/tickets/${t.id}`).expect(200)).body);
    expect(detail.quote.source).toBe('lines');
    expect(detail.quote.total).toEqual(usd(r.totals.totalMinor));
    const list = TicketListResponse.parse((await us.frontDesk.agent.get(`/api/tickets?customerId=${t.customer.id}&view=all`).expect(200)).body);
    expect(list.items[0]!.quoteTotal).toEqual(usd(r.totals.totalMinor));
  });

  it.each<[CountryCode, number, { net: number; tax: number }]>([
    ['GB', 12999, { net: 10833, tax: 2166 }], // UK 20% inclusive £129.99
    ['PK', 499900, { net: 499900, tax: 80000 }], // PK 16% services Rs 4,999 → Rs 800 (whole rupees)
  ])('%s: totals equal the engine', async (country, price, want) => {
    const team = await shopTeam(app, adminDb, country, `Lines ${country}`);
    const currency = country === 'GB' ? 'GBP' : 'PKR';
    const s = await createService(team.owner.agent, { name: 'Screen', price: { amountMinor: price, currency } });
    const p = await createPart(team.owner.agent, { name: 'Battery', sku: 'B1', price: { amountMinor: country === 'PK' ? 250000 : 4999, currency } });
    const t = await checkInNew(team.owner.agent, { phone: country === 'GB' ? '+447833123456' : '+923001234567' });
    await addItem(team.owner.agent, t.id, { item: { kind: 'SERVICE', serviceId: s.id } });
    const r = await addItem(team.owner.agent, t.id, { item: { kind: 'PART', productId: p.id } });
    expect(r.pricesIncludeTax).toBe(country === 'GB');
    expect({ net: r.items[0]!.netMinor, tax: r.items[0]!.taxMinor }).toEqual(want);
    if (country === 'PK') {
      expect(r.items[1]!.taxMinor).toBe(45000); // GST 18% of Rs 2,500
      expect(r.items.every((i) => i.taxMinor % 100 === 0 && i.totalMinor % 100 === 0)).toBe(true);
      expect(r.totals.taxLines.map((l) => l.name)).toEqual(['GST', 'Sales tax on services']);
    }
    expectEngine(r);
  });

  it.each<[CountryCode, number, number]>([
    ['US', 12999, 1250], // $129.99 × 2, 12.5% off, 8.875% sales tax on top
    ['GB', 17900, 1000], // £179 incl. VAT × 2, 10% off
    ['PK', 2499900, 333], // Rs 24,999 × 2, 3.33% off: whole-rupee discount and tax
  ])('review M1, %s: grossSubtotalMinor is returned by lines, ticket detail, quote revisions and print data, and the rows add up', async (country, price, pct) => {
    const team = country === 'US' ? us : await shopTeam(app, adminDb, country, `M1 ${country}`);
    const currency = country === 'US' ? 'USD' : country === 'GB' ? 'GBP' : 'PKR';
    const t = await checkInNew(team.owner.agent, { phone: country === 'US' ? usPhone() : country === 'GB' ? '+447833123457' : '+923001234568' });
    const r1 = await addItem(team.owner.agent, t.id, { item: { kind: 'CUSTOM', description: 'Screen', unitPrice: { amountMinor: price, currency } }, quantity: 2 });
    const r = (
      await team.owner.agent
        .patch(`/api/tickets/${t.id}/items/${r1.items[0]!.id}`)
        .send({ itemsVersion: r1.itemsVersion, discount: { percentBp: pct, reason: { code: 'GOODWILL' } } })
        .expect(200)
    ).body as TicketItemsResponse;
    expect(r.totals.grossSubtotalMinor).toBe(price * 2);
    expect(r.totals.discountTotalMinor).toBeGreaterThan(0);
    expect(r.totals.pricesIncludeTax).toBe(country === 'GB');
    expectEngine(r);
    if (country === 'PK') for (const v of [r.totals.grossSubtotalMinor, r.totals.discountTotalMinor, r.totals.taxTotalMinor, r.totals.totalMinor]) expect(v % 100).toBe(0);
    const detail = TicketDetailSprint3.parse((await team.owner.agent.get(`/api/tickets/${t.id}`).expect(200)).body);
    expect(detail.quote.totals).toEqual(r.totals);
    const print = (await team.owner.agent.get(`/api/tickets/${t.id}/print-data?document=intake_receipt`).expect(200)).body as { quote: { totals: unknown } };
    expect(print.quote.totals).toEqual(r.totals);
    await team.owner.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201);
    const revs = QuoteRevisionListResponse.parse((await team.owner.agent.get(`/api/tickets/${t.id}/quote/revisions`).expect(200)).body);
    expect(revs.items[0]!.totals).toEqual(r.totals);
  });

  it('review M1: a revision snapshot stored before grossSubtotalMinor existed gets it from its lines', async () => {
    const t = await checkInNew(us.owner.agent);
    const r = await addItem(us.owner.agent, t.id, { item: { kind: 'CUSTOM', description: 'Old', unitPrice: usd(5000) }, quantity: 3 });
    await us.owner.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201);
    const rev = await adminDb.quoteRevision.findFirstOrThrow({ where: { ticketId: t.id } });
    const snap = rev.snapshot as { totals: Record<string, unknown> };
    delete snap.totals.grossSubtotalMinor;
    await adminDb.quoteRevision.update({ where: { id: rev.id }, data: { snapshot: snap as object } });
    const revs = QuoteRevisionListResponse.parse((await us.owner.agent.get(`/api/tickets/${t.id}/quote/revisions`).expect(200)).body);
    expect(revs.items[0]!.totals.grossSubtotalMinor).toBe(15000);
  });

  it('review L5: a linked part that would exceed 999 → 400 on quantity (not silently capped)', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    // The service links "Adhesive strip" × 2: 500 × 2 = 1000 > 999.
    const r = await us.frontDesk.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: 0, item: { kind: 'SERVICE', serviceId: svc.id }, quantity: 500 });
    expect(r.status).toBe(400);
    expect(r.body.issues[0]).toMatchObject({ path: ['quantity'], message: expect.stringContaining('Adhesive strip would need 1000') });
    expect((await items(us.frontDesk.agent, t.id)).items).toHaveLength(0);
    // 499 × 2 = 998 is fine.
    const ok = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id }, quantity: 499 });
    expect(ok.items.find((i) => i.chargeMode === 'INCLUDED')!.quantity).toBe(998);
  });

  it('custom line (B4) for anyone with tickets.edit; flagged on the timeline', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.tech.agent, t.id, { item: { kind: 'CUSTOM', description: 'Board clean', unitPrice: usd(2500) } });
    expect(r.items[0]).toMatchObject({ kind: 'CUSTOM', listUnitPriceMinor: null, taxClass: 'SERVICES' });
    const tl = TimelineResponse.parse((await us.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    expect(tl.items.find((i) => i.type === 'item_added')!.data).toMatchObject({ isCustom: true, description: 'Board clean' });
  });
});

describe('custom lines: tax and price authority (review L4)', () => {
  it('EXEMPT tax on a custom line needs pos.discount (add and check-in); a custom price change is audited', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const custom = (taxClass: string) => ({ itemsVersion: 0, item: { kind: 'CUSTOM', description: 'Data recovery', unitPrice: usd(5000), taxClass } });
    const fd = await us.frontDesk.agent.post(`/api/tickets/${t.id}/items`).send(custom('EXEMPT'));
    expect(fd.status).toBe(403);
    expect(fd.body.issues).toEqual([{ path: ['item', 'taxClass'], message: 'Needs pos.discount' }]);
    await us.frontDesk.agent.post(`/api/tickets/${t.id}/items`).send(custom('SERVICES')).expect(201);
    const mgr = await us.manager.agent.post(`/api/tickets/${t.id}/items`).send({ ...custom('EXEMPT'), itemsVersion: 1 }).expect(201);
    expect((mgr.body as TicketItemsResponse).items.at(-1)).toMatchObject({ taxClass: 'EXEMPT', taxMinor: 0 });
    // Check-in with an exempt custom line: front desk → 403 at items[0].item.taxClass.
    await expect(checkInNew(us.frontDesk.agent, { extra: { items: [{ item: { kind: 'CUSTOM', description: 'Exempt', unitPrice: usd(100), taxClass: 'EXEMPT' } }] } })).rejects.toThrow(
      /check-in failed: 403 .*"path":\["items",0,"item","taxClass"\]/,
    );
    await checkInNew(us.manager.agent, { extra: { items: [{ item: { kind: 'CUSTOM', description: 'Exempt', unitPrice: usd(100), taxClass: 'EXEMPT' } }] } });

    // tickets.edit may set a custom line's price; every change is audited.
    const r = await items(us.frontDesk.agent, t.id);
    const line = r.items.find((i) => i.taxClass === 'SERVICES')!;
    await us.frontDesk.agent.patch(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: r.itemsVersion, unitPriceMinor: 4500 }).expect(200);
    const ev = (await auditOf(adminDb, us.owner.shopId, 'ticket_item.price_changed')).find((e) => e.entityId === line.id)!;
    expect(ev).toMatchObject({ actorUserId: us.frontDesk.userId, before: { unitPriceMinor: 5000 }, after: { ticketId: t.id, itemId: line.id, unitPriceMinor: 4500 } });
  });
});

describe('price overrides and discounts (LI2, B3)', () => {
  it('front desk and technicians get 403 naming the fields; quantity/description stay editable', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
    const add = await us.frontDesk.agent
      .post(`/api/tickets/${t.id}/items`)
      .send({ itemsVersion: r.itemsVersion, item: { kind: 'PART', productId: partSep.id }, discount: { percentBp: 1000, reason: { code: 'GOODWILL' } } });
    expect(add.status).toBe(403);
    expect(add.body.issues).toEqual([{ path: ['discount'], message: 'Needs pos.discount' }]);
    const line = r.items[0]!.id;
    const ov = await us.tech.agent.patch(`/api/tickets/${t.id}/items/${line}`).send({ itemsVersion: r.itemsVersion, priceOverride: { unitPriceMinor: 100, reason: { code: 'MISTAKE' } } });
    expect(ov.status).toBe(403);
    expect(ov.body.issues[0].path).toEqual(['priceOverride']);
    await us.frontDesk.agent.patch(`/api/tickets/${t.id}/items/${line}`).send({ itemsVersion: r.itemsVersion, quantity: 2, description: 'Screen (OEM)' }).expect(200);
  });

  it('manager: override + percent discount with reason, shown and audited; discount > gross → 400', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
    const line = r.items[0]!.id;
    const o = (
      await us.manager.agent
        .patch(`/api/tickets/${t.id}/items/${line}`)
        .send({ itemsVersion: r.itemsVersion, priceOverride: { unitPriceMinor: 11999, reason: { code: 'PRICE_MATCH' } } })
        .expect(200)
    ).body as TicketItemsResponse;
    expect(o.items[0]).toMatchObject({ unitPriceMinor: 11999, listUnitPriceMinor: 12999, priceOverride: { reason: 'PRICE_MATCH', note: null } });
    const d = (
      await us.manager.agent
        .patch(`/api/tickets/${t.id}/items/${line}`)
        .send({ itemsVersion: o.itemsVersion, discount: { percentBp: 1000, reason: { code: 'OTHER', note: 'Loyal' } } })
        .expect(200)
    ).body as TicketItemsResponse;
    expect(d.items[0]).toMatchObject({ discountMinor: 1200, discountPercentBp: 1000, discountReason: { reason: 'OTHER', note: 'Loyal' } });
    expectEngine(d);
    const ov = (await auditOf(adminDb, us.owner.shopId, 'ticket_item.price_overridden')).find((e) => e.entityId === line)!;
    expect(ov.before).toEqual({ unitPriceMinor: 12999 });
    expect(ov.after).toMatchObject({ unitPriceMinor: 11999, reason: 'PRICE_MATCH', ticketId: t.id });
    const di = (await auditOf(adminDb, us.owner.shopId, 'ticket_item.discounted')).find((e) => e.entityId === line)!;
    expect(di.after).toMatchObject({ discountMinor: 1200, discountPercentBp: 1000, reason: 'OTHER' });
    expect(JSON.stringify(di.after)).not.toContain('Loyal');
    const big = await us.manager.agent.patch(`/api/tickets/${t.id}/items/${line}`).send({ itemsVersion: d.itemsVersion, discount: { amountMinor: 99999, reason: { code: 'GOODWILL' } } });
    expect(big.status).toBe(400);
    expect(big.body.issues[0].message).toBe("Discount can't be more than the line amount");
  });
});

describe('remove, limits, lock, concurrency (LI1.4, LI1.7, LI4, B13)', () => {
  it('removing a service removes its included parts by default; withIncluded=false keeps them', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
    const del = (await us.frontDesk.agent.delete(`/api/tickets/${t.id}/items/${r.items[0]!.id}`).send({ itemsVersion: r.itemsVersion }).expect(200)).body as TicketItemsResponse;
    expect(del.items.map((i) => i.chargeMode)).toEqual(['SEPARATE']);
    expect(del.items[0]!.parentItemId).toBeNull();
    const r2 = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
    const svcLine = r2.items.find((i) => i.kind === 'SERVICE')!;
    const kept = (await us.frontDesk.agent.delete(`/api/tickets/${t.id}/items/${svcLine.id}?withIncluded=false`).send({ itemsVersion: r2.itemsVersion }).expect(200)).body as TicketItemsResponse;
    expect(kept.items.filter((i) => i.chargeMode === 'INCLUDED')).toHaveLength(1);
  });

  it('max 50 lines (409 ITEM_LIMIT_REACHED)', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    let v = 0;
    for (let i = 0; i < 50; i++) {
      const r = await us.frontDesk.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: v, item: { kind: 'CUSTOM', description: `L${i}`, unitPrice: usd(100) } }).expect(201);
      v = r.body.itemsVersion;
    }
    const over = await us.frontDesk.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: v, item: { kind: 'CUSTOM', description: 'L51', unitPrice: usd(100) } });
    expect(over.status).toBe(409);
    expect(over.body.code).toBe('ITEM_LIMIT_REACHED');
  });

  it('lines are read-only once the ticket is closed (409 TICKET_CLOSED); reopening unlocks them', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'CUSTOM', description: 'Fix', unitPrice: usd(1000) } });
    await us.owner.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200);
    const closed = await us.owner.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: r.itemsVersion, item: { kind: 'CUSTOM', description: 'X', unitPrice: usd(1) } });
    expect(closed.body.code).toBe('TICKET_CLOSED');
    expect((await us.owner.agent.patch(`/api/tickets/${t.id}/items/${r.items[0]!.id}`).send({ itemsVersion: r.itemsVersion, quantity: 2 })).body.code).toBe('TICKET_CLOSED');
    expect((await items(us.owner.agent, t.id)).canEdit).toBe(false);
    await us.owner.agent.post(`/api/tickets/${t.id}/reopen`).send({ reason: 'Wrong button' }).expect(200);
    await us.owner.agent.patch(`/api/tickets/${t.id}/items/${r.items[0]!.id}`).send({ itemsVersion: r.itemsVersion, quantity: 2 }).expect(200);
  });

  it('itemsVersion: a stale write is 409 STALE_RECORD; two concurrent edits of one version → one wins', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'CUSTOM', description: 'Fix', unitPrice: usd(1000) } });
    const id = r.items[0]!.id;
    const results = await Promise.all([
      us.frontDesk.agent.patch(`/api/tickets/${t.id}/items/${id}`).send({ itemsVersion: r.itemsVersion, quantity: 2 }),
      us.tech.agent.patch(`/api/tickets/${t.id}/items/${id}`).send({ itemsVersion: r.itemsVersion, quantity: 3 }),
      us.manager.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: r.itemsVersion, item: { kind: 'CUSTOM', description: 'Y', unitPrice: usd(1) } }),
    ]);
    const codes = results.map((x) => x.status).sort();
    expect(codes.filter((c) => c === 409)).toHaveLength(2);
    expect(results.find((x) => x.status === 409)!.body).toMatchObject({ code: 'STALE_RECORD', message: 'The quote changed. Reloaded.' });
    const after = await items(us.frontDesk.agent, t.id);
    expect(after.itemsVersion).toBe(r.itemsVersion + 1);
    // the ticket's own version is untouched by line writes (B13)
    const d = TicketDetail.parse((await us.frontDesk.agent.get(`/api/tickets/${t.id}`).expect(200)).body);
    expect(d.version).toBe(1);
  });
});

describe('estimate → quote (LI5, B9)', () => {
  it('an estimate-only ticket shows the estimate; Turn estimate into a line; the estimate then is read-only', async () => {
    const t = TicketDetailSprint3.parse(await checkInNew(us.frontDesk.agent, { extra: { estimate: usd(12000) } }));
    expect(t.quote).toMatchObject({ source: 'estimate', total: usd(12000), estimate: usd(12000), totals: null });
    const r = (await us.frontDesk.agent.post(`/api/tickets/${t.id}/items/from-estimate`).send({ itemsVersion: 0 }).expect(201)).body as TicketItemsResponse;
    expect(r.items[0]).toMatchObject({ kind: 'CUSTOM', description: 'Repair estimate', unitPriceMinor: 12000, taxClass: 'SERVICES' });
    expect(r.quote.source).toBe('lines');
    expect((await us.frontDesk.agent.post(`/api/tickets/${t.id}/items/from-estimate`).send({ itemsVersion: r.itemsVersion })).body.code).toBe('ESTIMATE_NOT_CONVERTIBLE');
    const patch = await us.frontDesk.agent.patch(`/api/tickets/${t.id}`).send({ version: t.version, estimate: usd(5000) });
    expect(patch.body.code).toBe('ESTIMATE_NOT_CONVERTIBLE');
  });

  it('check-in with lines (list price; estimate must be absent)', async () => {
    const t = TicketDetailSprint3.parse(await checkInNew(us.frontDesk.agent, { extra: { items: [{ item: { kind: 'SERVICE', serviceId: svc.id } }, { item: { kind: 'CUSTOM', description: 'Data backup', unitPrice: usd(2000) }, quantity: 1 }] } }));
    expect(t.quote.items.map((i) => i.kind)).toEqual(['SERVICE', 'PART', 'PART', 'CUSTOM']);
    expect(t.quote.itemsVersion).toBe(0);
    const both = await us.frontDesk.agent.post('/api/tickets').send({
      newCustomer: { firstName: 'X', lastName: 'Y', phones: [{ number: usPhone() }] },
      newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' },
      issues: [{ code: 'BATTERY' }],
      estimate: usd(100),
      items: [{ item: { kind: 'CUSTOM', description: 'A', unitPrice: usd(1) } }],
    });
    expect(both.status).toBe(400);
  });
});

describe('quote revisions and decisions (QA1, QA3, QA4)', () => {
  it('send needs lines with a total > 0 (409 QUOTE_EMPTY)', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    expect((await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: 0 })).body.code).toBe('QUOTE_EMPTY');
  });

  it('send → Q1 pending, system move to Awaiting approval, approval_requested hand-off; changes make it out of date; Q2 supersedes Q1; phone approval moves to In repair', async () => {
    const st = await statuses(us.owner.agent);
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'SERVICE', serviceId: svc.id } });
    const sent = SendQuoteResponse.parse((await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201)).body);
    // (Merge with phase B: an explicit channel must be usable now; this shop has no SMS number, so no channel is named.)
    expect(sent.revision).toMatchObject({ number: 1, label: 'Q1', state: 'PENDING', sentVia: null });
    expect(sent.revision.totals.totalMinor).toBe(r.totals.totalMinor);
    expect(sent.movedToStatusId).toBe(st['Awaiting approval']!.id);
    expect(sent.approvalUrl).toMatch(/^http/);
    const tl = TimelineResponse.parse((await us.frontDesk.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    const moved = tl.items.find((i) => i.type === 'status_changed')!;
    expect(moved.actor).toBeNull();
    const req = tl.items.find((i) => i.type === 'approval_requested')!;
    expect(req.data).toMatchObject({ revisionId: sent.revision.id, revisionNumber: 1, channel: null, total: usd(r.totals.totalMinor) });
    const ev = await adminDb.ticketEvent.findFirstOrThrow({ where: { ticketId: t.id, type: 'approval_requested' } });
    expect(ev.data).toMatchObject({ revisionId: sent.revision.id, channel: null, copyOnly: false, sendAt: 'quiet_end' });

    // QA4: out of date after a change; work is not blocked
    const changed = (await us.frontDesk.agent.patch(`/api/tickets/${t.id}/items/${r.items[0]!.id}`).send({ itemsVersion: sent.items.itemsVersion, quantity: 2 }).expect(200)).body as TicketItemsResponse;
    expect(changed.quote).toMatchObject({ isOutOfDate: true, outOfDateSince: 'sent', outOfDateFromTotalMinor: r.totals.totalMinor });
    // staleness: sending the version staff saw before the change is refused
    expect((await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: sent.items.itemsVersion })).body.code).toBe('STALE_RECORD');
    const q2 = SendQuoteResponse.parse((await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: changed.itemsVersion, copyOnly: true }).expect(201)).body);
    expect(q2.revision).toMatchObject({ number: 2, sentVia: 'COPIED' });
    expect(q2.movedToStatusId).toBeNull(); // already in Awaiting approval
    const revs = QuoteRevisionListResponse.parse((await us.frontDesk.agent.get(`/api/tickets/${t.id}/quote/revisions`).expect(200)).body);
    expect(revs.items.map((x) => [x.number, x.state])).toEqual([
      [2, 'PENDING'],
      [1, 'SUPERSEDED'],
    ]);
    // a superseded revision can't be decided
    const old = await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ revisionId: sent.revision.id, decision: 'APPROVED', channel: 'PHONE', note: 'Yes go' });
    expect(old.body.code).toBe('QUOTE_NOT_PENDING');

    const ok = RecordDecisionResponse.parse(
      (await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ revisionId: q2.revision.id, decision: 'APPROVED', channel: 'PHONE', note: 'Called, said yes' }).expect(201)).body,
    );
    expect(ok.revision.state).toBe('APPROVED');
    expect(ok.revision.decision).toMatchObject({ channel: 'PHONE', reason: 'Called, said yes', ip: null, recordedBy: { userId: us.frontDesk.userId } });
    expect(ok.movedToStatusId).toBe(st['In repair']!.id);
    expect((await auditOf(adminDb, us.owner.shopId, 'quote.decision_recorded')).find((e) => e.entityId === t.id)!.after).toMatchObject({ decision: 'APPROVED', channel: 'PHONE', revisionNumber: 2 });
    const again = await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ revisionId: q2.revision.id, decision: 'DECLINED', channel: 'PHONE', note: 'Changed mind' });
    expect(again.body.code).toBe('QUOTE_NOT_PENDING');
  });

  it('an expired revision is not pending (staleness); a decision on the current lines creates a NONE revision; declined badge + filters', async () => {
    const t = await checkInNew(us.frontDesk.agent);
    const r = await addItem(us.frontDesk.agent, t.id, { item: { kind: 'CUSTOM', description: 'Fix', unitPrice: usd(5000) } });
    const sent = SendQuoteResponse.parse((await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: r.itemsVersion }).expect(201)).body);
    const awaiting = TicketListResponse.parse((await us.frontDesk.agent.get('/api/tickets?view=all&quote=awaiting_approval&limit=100').expect(200)).body);
    expect(awaiting.items.map((i) => i.id)).toContain(t.id);
    await adminDb.quoteRevision.update({ where: { id: sent.revision.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const revs = QuoteRevisionListResponse.parse((await us.frontDesk.agent.get(`/api/tickets/${t.id}/quote/revisions`).expect(200)).body);
    expect(revs.items[0]!.state).toBe('EXPIRED');
    expect((await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ revisionId: sent.revision.id, decision: 'APPROVED', channel: 'PHONE', note: 'yes' })).body.code).toBe('QUOTE_NOT_PENDING');
    const d = RecordDecisionResponse.parse(
      (await us.frontDesk.agent.post(`/api/tickets/${t.id}/quote/decision`).send({ itemsVersion: sent.items.itemsVersion, decision: 'DECLINED', channel: 'IN_PERSON', note: 'Too expensive' }).expect(201)).body,
    );
    expect(d.revision).toMatchObject({ number: 2, sentVia: 'NONE', state: 'DECLINED' });
    expect(d.items.quote.declinedAt).not.toBeNull();
    const declined = TicketListResponse.parse((await us.frontDesk.agent.get('/api/tickets?view=all&quote=declined&limit=100').expect(200)).body);
    expect(declined.items.find((i) => i.id === t.id)!.quoteDeclined).toBe(true);
  });

  it('quote settings: read with settings.view, change with settings.manage; targets must be visible non-closed statuses', async () => {
    const st = await statuses(us.owner.agent);
    const s = (await us.owner.agent.get('/api/shop/quote-settings').expect(200)).body;
    expect(s).toMatchObject({ quoteValidityDays: 14, quoteSentStatusId: st['Awaiting approval']!.id, quoteApprovedStatusId: st['In repair']!.id, intakeSignature: 'OPTIONAL', pickupSignature: 'OFF' });
    expect((await us.frontDesk.agent.patch('/api/shop/quote-settings').send({ quoteValidityDays: 7 })).status).toBe(403);
    const bad = await us.owner.agent.patch('/api/shop/quote-settings').send({ quoteApprovedStatusId: st.Collected!.id });
    expect(bad.status).toBe(400);
    const ok = await us.owner.agent.patch('/api/shop/quote-settings').send({ quoteValidityDays: 7 }).expect(200);
    expect(ok.body.quoteValidityDays).toBe(7);
    await us.owner.agent.patch('/api/shop/quote-settings').send({ quoteValidityDays: 14 }).expect(200);
  });
});
