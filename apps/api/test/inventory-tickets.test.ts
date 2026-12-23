/**
 * Sprint 4 §3 parts on tickets (C3): deduct on add / check-in, return or write off on quantity change and removal,
 * cancel with `returnLineIds`, reopen deducts again, "Prevent selling below zero" (409 INSUFFICIENT_STOCK, also under
 * 20 parallel adds), STOCK_NEGATIVE warnings, cost snapshot and margin only for cost roles, timeline stock deltas.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { hasPermission, InventoryProductDetail, type Permission, ROLE_PERMISSIONS, TicketDetail, TicketItemsResponse, TimelineResponse } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp } from './helpers';
import { checkInNew } from './s2';
import { createService, items, shopTeam, type ShopTeam, usd } from './s3a';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let seq = 0;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'Inv Tickets');
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

async function part(body: Record<string, unknown> = {}) {
  const res = await team.owner.agent.post('/api/products').send({ name: `Ticket part ${++seq}`, sku: `TKP-${seq}`, price: usd(2000), cost: usd(800), ...body });
  if (res.status !== 201) throw new Error(`create failed ${res.status} ${JSON.stringify(res.body)}`);
  return InventoryProductDetail.parse(res.body);
}
const onHand = async (productId: string) => (await adminDb.stockLevel.findFirst({ where: { productId } }))?.onHand ?? 0;
async function ledgerMatches(productId: string) {
  const sum = await adminDb.stockMovement.aggregate({ where: { productId }, _sum: { quantity: true } });
  expect(sum._sum.quantity ?? 0).toBe(await onHand(productId));
}
async function add(ticketId: string, body: Record<string, unknown>, agent = team.frontDesk.agent) {
  const cur = await items(agent, ticketId);
  return agent.post(`/api/tickets/${ticketId}/items`).send({ itemsVersion: cur.itemsVersion, ...body });
}
async function added(ticketId: string, body: Record<string, unknown>) {
  const res = await add(ticketId, body);
  if (res.status !== 201) throw new Error(`add failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}
async function setPreventNegative(on: boolean) {
  const s = (await team.owner.agent.get('/api/shop/inventory-settings').expect(200)).body;
  if (s.preventNegativeStock !== on) await team.owner.agent.patch('/api/shop/inventory-settings').send({ version: s.version, preventNegativeStock: on }).expect(200);
}

describe('add, change, remove (TP1, TP2)', () => {
  it('a tracked part leaves stock at add; NEGATIVE warning; untracked parts never move', async () => {
    const p = await part({ openingStock: 1 });
    const u = await part({ trackStock: false });
    const t = await checkInNew(team.frontDesk.agent);
    const r1 = TicketItemsResponse.parse((await added(t.id, { item: { kind: 'PART', productId: p.id }, quantity: 1 })));
    expect(r1.items[0]!.stock).toMatchObject({ state: 'CONSUMED', stockedQuantity: 1, productOnHand: 0 });
    expect(r1.warnings).toBeUndefined();
    const r2 = TicketItemsResponse.parse((await added(t.id, { item: { kind: 'PART', productId: p.id }, quantity: 2 })));
    expect(r2.warnings).toEqual([{ code: 'STOCK_NEGATIVE', productId: p.id, name: p.name, onHandAfter: -2 }]);
    const r3 = TicketItemsResponse.parse((await added(t.id, { item: { kind: 'PART', productId: u.id } })));
    expect(r3.items.find((i) => i.productId === u.id)!.stock).toMatchObject({ state: 'NOT_TRACKED', stockedQuantity: 0, productOnHand: null });
    expect(await onHand(p.id)).toBe(-2);
    expect(await adminDb.stockMovement.count({ where: { productId: u.id } })).toBe(0);
    const moves = await adminDb.stockMovement.findMany({ where: { productId: p.id, kind: 'TICKET_USE' } });
    expect(moves.every((m) => m.ticketId === t.id && m.ticketItemId)).toBe(true);
    const tl = TimelineResponse.parse((await team.frontDesk.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    const deltas = tl.items.filter((e) => e.type === 'item_added').map((e) => (e as { data: { stockDelta?: number } }).data.stockDelta);
    expect(deltas).toEqual(expect.arrayContaining([-1, -2]));
    await ledgerMatches(p.id);
  });

  it('quantity up deducts, down returns (or writes off with returnToStock false); remove returns per returnLineIds', async () => {
    const p = await part({ openingStock: 10 });
    const t = await checkInNew(team.frontDesk.agent);
    const r = TicketItemsResponse.parse((await added(t.id, { item: { kind: 'PART', productId: p.id }, quantity: 2 })));
    const line = r.items[0]!;
    const up = TicketItemsResponse.parse((await team.tech.agent.patch(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: r.itemsVersion, quantity: 5 }).expect(200)).body);
    expect(up.items[0]!.stock.stockedQuantity).toBe(5);
    expect(await onHand(p.id)).toBe(5);
    const down = TicketItemsResponse.parse((await team.tech.agent.patch(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: up.itemsVersion, quantity: 4 }).expect(200)).body);
    expect(await onHand(p.id)).toBe(6);
    const off = TicketItemsResponse.parse(
      (await team.tech.agent.patch(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: down.itemsVersion, quantity: 3, returnToStock: false }).expect(200)).body,
    );
    expect(off.items[0]!.stock.stockedQuantity).toBe(3);
    expect(await onHand(p.id)).toBe(6);
    const tl = TimelineResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
    const changed = tl.items.filter((e) => e.type === 'item_changed').map((e) => (e as { data: { stockDelta?: number; stockNotReturned?: boolean } }).data);
    expect(changed).toEqual(expect.arrayContaining([expect.objectContaining({ stockDelta: -3 }), expect.objectContaining({ stockDelta: 1 }), expect.objectContaining({ stockNotReturned: true })]));
    // remove without returning
    await team.tech.agent.delete(`/api/tickets/${t.id}/items/${line.id}`).send({ itemsVersion: off.itemsVersion, returnToStock: false }).expect(200);
    expect(await onHand(p.id)).toBe(6);
    await ledgerMatches(p.id);
  });

  it('removing a service returns only the chosen included parts; other ids → 400', async () => {
    const a = await part({ openingStock: 5 });
    const b = await part({ openingStock: 5 });
    const svc = await createService(team.owner.agent, {
      name: `Screen repair ${seq}`,
      price: usd(9900),
      parts: [
        { productId: a.id, quantity: 1, chargeMode: 'INCLUDED' },
        { productId: b.id, quantity: 2, chargeMode: 'INCLUDED' },
      ],
    });
    const t = await checkInNew(team.frontDesk.agent, { extra: { items: [{ item: { kind: 'SERVICE', serviceId: svc.id } }] } });
    expect([await onHand(a.id), await onHand(b.id)]).toEqual([4, 3]);
    const cur = await items(team.frontDesk.agent, t.id);
    const main = cur.items.find((i) => i.kind === 'SERVICE')!;
    const lineA = cur.items.find((i) => i.productId === a.id)!;
    await team.frontDesk.agent.delete(`/api/tickets/${t.id}/items/${main.id}`).send({ itemsVersion: cur.itemsVersion, returnLineIds: ['nope'] }).expect(400);
    await team.frontDesk.agent.delete(`/api/tickets/${t.id}/items/${main.id}`).send({ itemsVersion: cur.itemsVersion, returnLineIds: [lineA.id] }).expect(200);
    expect([await onHand(a.id), await onHand(b.id)]).toEqual([5, 3]);
    await ledgerMatches(a.id);
    await ledgerMatches(b.id);
  });
});

describe('Prevent selling below zero (C23)', () => {
  it('refuses adds with 409 INSUFFICIENT_STOCK listing every short part; check-in too', async () => {
    await setPreventNegative(true);
    try {
      const a = await part({ openingStock: 1 });
      const b = await part({ openingStock: 0 });
      const t = await checkInNew(team.frontDesk.agent);
      const r = (await add(t.id, { item: { kind: 'PART', productId: a.id }, quantity: 2 })).body;
      expect(r).toMatchObject({ code: 'INSUFFICIENT_STOCK', details: { productId: a.id, available: 1 } });
      const svc = await createService(team.owner.agent, {
        name: `Combo ${seq}`,
        price: usd(100),
        parts: [
          { productId: a.id, quantity: 2, chargeMode: 'INCLUDED' },
          { productId: b.id, quantity: 1, chargeMode: 'INCLUDED' },
        ],
      });
      const s = (await add(t.id, { item: { kind: 'SERVICE', serviceId: svc.id } })).body;
      expect(s.code).toBe('INSUFFICIENT_STOCK');
      expect(s.details.shortParts.map((x: { productId: string }) => x.productId).sort()).toEqual([a.id, b.id].sort());
      await expect(checkInNew(team.frontDesk.agent, { extra: { items: [{ item: { kind: 'PART', productId: b.id } }] } })).rejects.toThrow(/409/);
      expect(await onHand(a.id)).toBe(1);
    } finally {
      await setPreventNegative(false);
    }
  });

  it('20 parallel adds of 1 against 5 in stock: exactly 5 succeed, stock ends at 0', async () => {
    await setPreventNegative(true);
    try {
      const p = await part({ openingStock: 5 });
      const tickets = await Promise.all(Array.from({ length: 20 }, () => checkInNew(team.frontDesk.agent)));
      const res = await Promise.all(tickets.map((t) => team.frontDesk.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: t.quote.itemsVersion, item: { kind: 'PART', productId: p.id } })));
      expect(res.filter((r) => r.status === 201)).toHaveLength(5);
      expect(res.filter((r) => r.status === 409).every((r) => r.body.code === 'INSUFFICIENT_STOCK')).toBe(true);
      expect(await onHand(p.id)).toBe(0);
      await ledgerMatches(p.id);
    } finally {
      await setPreventNegative(false);
    }
  });
});

describe('cancel and reopen (TP3, C23)', () => {
  it('cancel returns all consumed lines by default, or exactly returnLineIds; reopen takes them out again', async () => {
    const a = await part({ openingStock: 5 });
    const b = await part({ openingStock: 5 });
    const t = await checkInNew(team.frontDesk.agent, { extra: { items: [{ item: { kind: 'PART', productId: a.id } }, { item: { kind: 'PART', productId: b.id }, quantity: 2 }] } });
    expect([await onHand(a.id), await onHand(b.id)]).toEqual([4, 3]);
    const lineA = t.quote.items.find((i) => i.productId === a.id)!;
    await team.frontDesk.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'DUPLICATE', returnLineIds: ['other'] }).expect(400);
    const c = TicketDetail.parse((await team.frontDesk.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'DUPLICATE', returnLineIds: [lineA.id] }).expect(200)).body);
    expect([await onHand(a.id), await onHand(b.id)]).toEqual([5, 3]);
    expect(c.quote.items.find((i) => i.id === lineA.id)!.stock).toMatchObject({ state: 'RETURNED', stockedQuantity: 0 });
    const r = TicketDetail.parse((await team.frontDesk.agent.post(`/api/tickets/${t.id}/reopen`).send({ reason: 'Customer came back' }).expect(200)).body);
    expect([await onHand(a.id), await onHand(b.id)]).toEqual([4, 3]);
    expect(r.quote.items.find((i) => i.id === lineA.id)!.stock).toMatchObject({ state: 'CONSUMED', stockedQuantity: 1 });
    const reopened = await adminDb.stockMovement.findFirst({ where: { productId: a.id, ticketId: t.id, note: 'Ticket reopened' } });
    expect(reopened).toMatchObject({ kind: 'TICKET_USE', quantity: -1 });
    // default: everything back
    await team.frontDesk.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'DUPLICATE' }).expect(200);
    expect([await onHand(a.id), await onHand(b.id)]).toEqual([5, 5]);
    await ledgerMatches(a.id);
    await ledgerMatches(b.id);
  });
});

describe('cost snapshot and margin (TP4) only for cost roles', () => {
  it('unitCostMinor and quote.margin are absent for FD/T on items and ticket detail', async () => {
    const p = await part({ openingStock: 3, cost: usd(800), price: usd(2000) });
    const t = await checkInNew(team.frontDesk.agent, { extra: { items: [{ item: { kind: 'PART', productId: p.id } }] } });
    expect(t.quote).not.toHaveProperty('margin');
    for (const m of [team.frontDesk, team.tech]) {
      const it = await items(m.agent, t.id);
      expect(it.items[0]).not.toHaveProperty('unitCostMinor');
      expect(it.quote).not.toHaveProperty('margin');
      const d = (await m.agent.get(`/api/tickets/${t.id}`).expect(200)).body;
      expect(d.quote.items[0]).not.toHaveProperty('unitCostMinor');
      expect(d.quote).not.toHaveProperty('margin');
    }
    for (const m of [team.owner, team.manager]) {
      const it = await items(m.agent, t.id);
      expect(it.items[0]!.unitCostMinor).toBe(800);
      expect(it.quote.margin).toMatchObject({ partsCostMinor: 800, unknownCostLines: 0 });
      const d = TicketDetail.parse((await m.agent.get(`/api/tickets/${t.id}`).expect(200)).body);
      expect(d.quote.margin?.partsCostMinor).toBe(800);
    }
    // the snapshot does not follow later cost edits
    await team.owner.agent.post(`/api/products/${p.id}/cost`).send({ version: (await adminDb.product.findUnique({ where: { id: p.id } }))!.version, cost: usd(999), note: 'New invoice' }).expect(200);
    expect((await items(team.owner.agent, t.id)).items[0]!.unitCostMinor).toBe(800);
  });

  it('"Used on tickets" shows the net quantity per ticket', async () => {
    const p = await part({ openingStock: 5 });
    const t = await checkInNew(team.frontDesk.agent, { extra: { items: [{ item: { kind: 'PART', productId: p.id }, quantity: 2 }] } });
    const u = (await team.tech.agent.get(`/api/products/${p.id}/tickets`).expect(200)).body;
    expect(u.items).toEqual([expect.objectContaining({ ticket: expect.objectContaining({ id: t.id, closed: false }), netQuantity: 2 })]);
  });
});

describe('review S4-1: a line that grew while its product was untracked', () => {
  async function untrack(productId: string) {
    const v = (await adminDb.product.findUniqueOrThrow({ where: { id: productId } })).version;
    await team.owner.agent.patch(`/api/products/${productId}`).send({ version: v, trackStock: false }).expect(200);
  }
  const patchQty = (ticketId: string, itemId: string, itemsVersion: number, body: Record<string, unknown>) =>
    team.tech.agent.patch(`/api/tickets/${ticketId}/items/${itemId}`).send({ itemsVersion, ...body }).expect(200);

  it('decreasing returns only units the line took beyond the new quantity (return and write-off)', async () => {
    for (const returnToStock of [true, false]) {
      const p = await part({ openingStock: 5 });
      const t = await checkInNew(team.frontDesk.agent);
      const r = TicketItemsResponse.parse(await added(t.id, { item: { kind: 'PART', productId: p.id }, quantity: 1 }));
      const line = r.items[0]!;
      expect(await onHand(p.id)).toBe(4);
      await untrack(p.id);
      // Tracking off: the increase takes nothing, so the line still holds 1 unit for 3.
      const up = TicketItemsResponse.parse((await patchQty(t.id, line.id, (await items(team.tech.agent, t.id)).itemsVersion, { quantity: 3 })).body);
      expect(up.items[0]!.stock.stockedQuantity).toBe(1);
      expect(await onHand(p.id)).toBe(4);
      // 3 → 1: the line still uses the one unit it took; nothing goes back (or is written off).
      const down = TicketItemsResponse.parse((await patchQty(t.id, line.id, up.itemsVersion, { quantity: 1, returnToStock })).body);
      expect(down.items[0]!.stock.stockedQuantity).toBe(1);
      expect(await onHand(p.id)).toBe(4);
      const tl = TimelineResponse.parse((await team.tech.agent.get(`/api/tickets/${t.id}/timeline`).expect(200)).body);
      const last = tl.items.filter((e) => e.type === 'item_changed').map((e) => (e as { data: { stockDelta?: number; stockNotReturned?: boolean } }).data);
      expect(last.some((d) => d.stockDelta !== undefined || d.stockNotReturned)).toBe(false);
      await ledgerMatches(p.id);
    }
  });
});

describe('review S4-7: inventory.use_parts is enforced on ticket writes that move stock', () => {
  /** Temporarily takes `inventory.use_parts` away from FD and T (no fixed role lacks it today; the matrix is code). */
  async function withoutUseParts<T>(fn: () => Promise<T>): Promise<T> {
    const lists = [ROLE_PERMISSIONS.FRONT_DESK, ROLE_PERMISSIONS.TECHNICIAN] as Permission[][];
    for (const l of lists) l.splice(l.indexOf('inventory.use_parts'), 1);
    try {
      expect(hasPermission('TECHNICIAN', 'inventory.use_parts')).toBe(false);
      return await fn();
    } finally {
      for (const l of lists) l.push('inventory.use_parts');
    }
  }

  it('role × stock action matrix: 403 without the key, allowed with it; writes that move no stock stay allowed', async () => {
    const tracked = await part({ openingStock: 50 });
    const untracked = await part({ trackStock: false });
    for (const m of [team.frontDesk, team.tech]) {
      const t = await checkInNew(team.frontDesk.agent);
      const r = TicketItemsResponse.parse(await added(t.id, { item: { kind: 'PART', productId: tracked.id } }));
      const consumed = r.items[0]!;
      const before = await onHand(tracked.id);
      await withoutUseParts(async () => {
        const v = (await items(m.agent, t.id)).itemsVersion;
        // add a tracked part / change quantity / remove a consumed line → 403, nothing moves
        expect((await add(t.id, { item: { kind: 'PART', productId: tracked.id } }, m.agent)).status).toBe(403);
        await m.agent.patch(`/api/tickets/${t.id}/items/${consumed.id}`).send({ itemsVersion: v, quantity: 2 }).expect(403);
        await m.agent.delete(`/api/tickets/${t.id}/items/${consumed.id}`).send({ itemsVersion: v }).expect(403);
        await m.agent.delete(`/api/tickets/${t.id}/items/${consumed.id}`).send({ itemsVersion: v, returnToStock: false }).expect(403);
        // check-in with a tracked part → 403 (FD only: technicians cannot check in)
        if (m === team.frontDesk) await expect(checkInNew(m.agent, { extra: { items: [{ item: { kind: 'PART', productId: tracked.id } }] } })).rejects.toThrow(/403/);
        expect(await onHand(tracked.id)).toBe(before);
        // untracked parts and price edits of a consumed line move nothing: allowed
        expect((await add(t.id, { item: { kind: 'PART', productId: untracked.id } }, m.agent)).status).toBe(201);
        const v2 = (await items(m.agent, t.id)).itemsVersion;
        await m.agent.patch(`/api/tickets/${t.id}/items/${consumed.id}`).send({ itemsVersion: v2, description: 'Renamed part' }).expect(200);
      });
      // With the key (the real matrix: O, M, FD, T all have it) the same writes go through.
      const v = (await items(m.agent, t.id)).itemsVersion;
      const up = TicketItemsResponse.parse((await m.agent.patch(`/api/tickets/${t.id}/items/${consumed.id}`).send({ itemsVersion: v, quantity: 2 }).expect(200)).body);
      await m.agent.delete(`/api/tickets/${t.id}/items/${consumed.id}`).send({ itemsVersion: up.itemsVersion }).expect(200);
      expect(await onHand(tracked.id)).toBe(before + 1);
      await ledgerMatches(tracked.id);
    }
    for (const role of ['OWNER', 'MANAGER', 'FRONT_DESK', 'TECHNICIAN'] as const) expect(hasPermission(role, 'inventory.use_parts')).toBe(true);
  });
});
