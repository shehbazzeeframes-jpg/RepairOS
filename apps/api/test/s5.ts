/** Sprint 5 POS test helpers: an open register session, a READY ticket with lines, preview + checkout. */
import { randomUUID } from 'node:crypto';
import type { CheckoutResponse, SalesPreviewResponse, TicketDetail } from '@repairos/contracts';
import type { PrismaClient } from '@repairos/db';
import type { Response } from 'supertest';
import type { Agent } from './helpers';
import { checkInNew, statuses } from './s2';
import { addItem } from './s3a';

export const key = () => randomUUID();

/** Opens a session on the shop's Main register (or reuses the open one). Returns its id. */
export async function openSession(adminDb: PrismaClient, agent: Agent, shopId: string, floatMinor = 10_000): Promise<string> {
  const reg = await adminDb.register.findFirstOrThrow({ where: { shopId, name: 'Main register' } });
  const open = await adminDb.registerSession.findFirst({ where: { registerId: reg.id, status: 'OPEN' } });
  if (open) return open.id;
  const res = await agent.post(`/api/registers/${reg.id}/sessions`).set('Idempotency-Key', key()).send({ openingFloatMinor: floatMinor });
  if (res.status !== 201) throw new Error(`open session failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}

export async function setStatus(agent: Agent, ticketId: string, name: string, extra: Record<string, unknown> = {}, k?: string): Promise<Response> {
  const st = await statuses(agent);
  const req = agent.post(`/api/tickets/${ticketId}/status`);
  if (k) req.set('Idempotency-Key', k);
  return req.send({ statusId: st[name]!.id, ...extra });
}

/** A checked-in ticket with one custom line of `priceMinor`, optionally moved to Ready for pickup. */
export async function ticketWithLine(
  agent: Agent,
  priceMinor: number,
  opts: { ready?: boolean; email?: string; currency?: 'USD' | 'GBP' | 'PKR' } = {},
): Promise<TicketDetail> {
  const t = await checkInNew(agent, opts.email ? { email: opts.email } : {});
  await addItem(agent, t.id, { item: { kind: 'CUSTOM', description: 'Screen repair', unitPrice: { amountMinor: priceMinor, currency: opts.currency ?? 'USD' }, taxClass: 'SERVICES' }, quantity: 1 });
  if (opts.ready !== false) {
    const r = await setStatus(agent, t.id, 'Ready for pickup');
    if (r.status !== 200) throw new Error(`ready failed: ${r.status} ${JSON.stringify(r.body)}`);
  }
  return (await agent.get(`/api/tickets/${t.id}`).expect(200)).body as TicketDetail;
}

export async function preview(agent: Agent, cart: Record<string, unknown>): Promise<SalesPreviewResponse> {
  const res = await agent.post('/api/sales/preview').send(cart);
  if (res.status !== 200) throw new Error(`preview failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as SalesPreviewResponse;
}

/** Preview then checkout with the previewed totals. `pay(total)` builds the tenders (default: all cash, exact). */
export async function sell(
  agent: Agent,
  sessionId: string,
  cart: Record<string, unknown>,
  opts: { pay?: (amountToPay: number) => unknown[]; extra?: Record<string, unknown>; key?: string; expect?: number } = {},
): Promise<{ res: Response; body: CheckoutResponse; preview: SalesPreviewResponse }> {
  const p = await preview(agent, cart);
  const tenders = opts.pay ? opts.pay(p.totals.amountToPayMinor) : p.totals.amountToPayMinor > 0 ? [{ method: 'CASH', amountMinor: p.totals.amountToPayMinor, tenderedMinor: p.totals.amountToPayMinor }] : [];
  const res = await agent
    .post('/api/sales/checkout')
    .set('Idempotency-Key', opts.key ?? key())
    .send({ sessionId, ...cart, expectedTotalMinor: p.totals.totalMinor, ticketItemsVersions: p.ticketItemsVersions, tenders, ...opts.extra });
  if (opts.expect !== undefined && res.status !== opts.expect) throw new Error(`checkout: expected ${opts.expect}, got ${res.status} ${JSON.stringify(res.body)}`);
  return { res, body: res.body as CheckoutResponse, preview: p };
}
