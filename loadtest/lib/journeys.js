/**
 * Weighted user journeys (story §2.2). Each iteration runs one journey of a few requests; the profiles convert the
 * target request rate into an iteration rate with REQUESTS_PER_ITERATION.
 */
import { api, dayOffset, done, json, openStatuses, pick, statusByName, uuid } from './common.js';

const PHONE = {
  US: () => `+1212${400 + Math.floor(Math.random() * 500)}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`,
  // +447911 3xxxxx-6xxxxx and 9xxxxx are not valid mobile ranges in the current libphonenumber metadata; 7400 all are.
  GB: () => `+447400${String(Math.floor(Math.random() * 1000000)).padStart(6, '0')}`,
  PK: () => `+92300${String(1000000 + Math.floor(Math.random() * 8999999))}`,
};

/** Front desk (40 %): search, open customer, check in (new or returning, Idempotency-Key), ticket list, print data. 5 requests. */
export function frontDesk(ctx) {
  const s = ctx.shop;
  const t = pick(s.tickets);
  const q = Math.random() < 0.5 ? String(t.number) : 'Customer';
  api(ctx, 'GET', `/api/search?q=${encodeURIComponent(q)}`, null, 'search');
  api(ctx, 'GET', `/api/customers/${t.customerId}`, null, 'detail');
  const key = uuid();
  const body =
    Math.random() < 0.5
      ? { customerId: t.customerId, deviceId: t.deviceId, issues: [{ code: 'BATTERY' }] }
      : {
          newCustomer: { firstName: 'Walk', lastName: `In ${__VU}-${__ITER}`, phones: [{ number: PHONE[s.country]() }] },
          newDevice: { type: 'PHONE', brand: 'Samsung', model: 'Galaxy S23' },
          issues: [{ code: 'SCREEN_CRACKED' }],
        };
  const created = json(api(ctx, 'POST', '/api/tickets', body, 'checkin', { idempotencyKey: key }));
  // 1 in 10: the counter double-submits; the same key must return the same ticket (story §2.5 edge case).
  if (created?.id && Math.random() < 0.1) {
    const again = json(api(ctx, 'POST', '/api/tickets', body, 'checkin', { idempotencyKey: key, name: 'POST checkin (repeat)' }));
    if (again?.id && again.id !== created.id) console.error(`IDEMPOTENCY BROKEN: ${created.id} vs ${again.id}`);
  }
  api(ctx, 'GET', `/api/tickets?view=open&limit=25`, null, 'list');
  if (created?.id) api(ctx, 'GET', `/api/tickets/${created.id}/print-data?document=intake_receipt`, null, 'print');
  done(ctx);
}

/** Technician (25 %): queue, open ticket, change status, add a part line (stock movement), add a note. 6 requests. */
export function technician(ctx) {
  const s = ctx.shop;
  const t = pick(s.tickets);
  api(ctx, 'GET', `/api/tickets?view=mine&limit=25`, null, 'list');
  api(ctx, 'GET', `/api/tickets/${t.id}`, null, 'detail');
  const to = pick(openStatuses(s).filter((x) => x.name !== 'Received'));
  api(ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: to.id, note: { body: 'Load test', visibility: 'INTERNAL' } }, 'status', { idempotencyKey: uuid(), expect: [200, 409] });
  const items = json(api(ctx, 'GET', `/api/tickets/${t.id}/items`, null, 'detail'));
  if (items) {
    api(ctx, 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: items.itemsVersion, item: { kind: 'PART', productId: s.partId }, quantity: 1 }, 'write', {
      // 409 ITEMS_VERSION_CHANGED: another simulated technician edited the same ticket first (expected under load).
      expect: [201, 409],
    });
  }
  api(ctx, 'POST', `/api/tickets/${t.id}/notes`, { body: `Load test note ${__ITER}` }, 'write');
  done(ctx);
}

/** Checkout (15 %): check in, add a line, ready, preview + checkout (ticket + retail, cash + card), invoice print data; 1 in 20 refunds a line. */
export function checkout(ctx) {
  const s = ctx.shop;
  const t = pick(s.tickets);
  const created = json(api(ctx, 'POST', '/api/tickets', { customerId: t.customerId, deviceId: t.deviceId, issues: [{ code: 'BATTERY' }] }, 'checkin', { idempotencyKey: uuid() }));
  if (!created?.id) return done(ctx);
  const unit = s.currency === 'PKR' ? 500000 : 5000;
  api(ctx, 'POST', `/api/tickets/${created.id}/items`, { itemsVersion: created.itemsVersion ?? 0, item: { kind: 'CUSTOM', description: 'Battery swap', unitPrice: { amountMinor: unit, currency: s.currency }, taxClass: 'SERVICES' }, quantity: 1 }, 'write', { expect: [201, 409] });
  api(ctx, 'POST', `/api/tickets/${created.id}/status`, { statusId: statusByName(s, 'Ready for pickup').id }, 'status', { idempotencyKey: uuid() });
  const cart = { ticketIds: [created.id], lines: [{ kind: 'PRODUCT', productId: s.retailId, quantity: 1 }] };
  const p = json(api(ctx, 'POST', '/api/sales/preview', cart, 'checkout'));
  if (!p?.totals) return done(ctx);
  const due = p.totals.amountToPayMinor;
  const cash = Math.floor(due / 2);
  const res = json(
    api(
      ctx,
      'POST',
      '/api/sales/checkout',
      {
        sessionId: s.sessionId,
        ...cart,
        expectedTotalMinor: p.totals.totalMinor,
        ticketItemsVersions: p.ticketItemsVersions,
        tenders: [
          { method: 'CASH', amountMinor: cash, tenderedMinor: cash },
          { method: 'CARD', amountMinor: due - cash, cardLast4: '4242' },
        ],
      },
      'checkout',
      { idempotencyKey: uuid() },
    ),
  );
  const invoiceId = res?.invoice?.id;
  if (invoiceId) {
    api(ctx, 'GET', `/api/invoices/${invoiceId}/print-data`, null, 'print');
    if (Math.random() < 0.05) {
      const r = json(api(ctx, 'GET', `/api/invoices/${invoiceId}/refundable`, null, 'detail'));
      const line = r?.lines?.find((l) => l.isTracked && l.remainingQty > 0) ?? r?.lines?.find((l) => l.remainingQty > 0);
      if (line) {
        const amount = line.quantityCreditsMinor?.[0] ?? Math.round(line.totalMinor / Math.max(1, line.quantity));
        api(
          ctx,
          'POST',
          `/api/invoices/${invoiceId}/refunds`,
          { sessionId: s.sessionId, version: r.version, lines: [{ invoiceLineId: line.invoiceLineId, quantity: 1, restock: line.restockDefault }], reason: 'FAULTY', tenders: [{ method: 'CARD', amountMinor: amount, cardLast4: '4242' }] },
          'checkout',
          { idempotencyKey: uuid(), expect: [201, 409, 400] },
        );
      }
    }
  }
  done(ctx);
}

/** Owner/manager (15 %): dashboard, a 31-day report, CSV export; one 366-day report per minute per shop at most. 3–4 requests. */
export function owner(ctx) {
  api(ctx, 'GET', '/api/dashboard', null, 'dashboard');
  const key = pick(['sales', 'payments', 'tickets', 'items', 'technicians']);
  api(ctx, 'GET', `/api/reports/${key}?from=${dayOffset(30)}&to=${dayOffset(0)}&preset=custom`, null, 'report31');
  api(ctx, 'GET', `/api/reports/sales/export.csv?from=${dayOffset(30)}&to=${dayOffset(0)}&preset=custom`, null, 'export');
  // ~1 in 25 owner journeys: at Peak that is < 1 per shop per minute (§2.2).
  if (Math.random() < 0.04) api(ctx, 'GET', `/api/reports/tickets?from=${dayOffset(365)}&to=${dayOffset(0)}&preset=custom`, null, 'report366');
  done(ctx);
}

/** Background (5 %): a status change that plans a customer notification (queue + outbox provider run). 1 request. */
export function background(ctx) {
  const s = ctx.shop;
  const t = pick(s.tickets);
  api(ctx, 'POST', `/api/tickets/${t.id}/status`, { statusId: statusByName(s, 'Ready for pickup').id }, 'status', { idempotencyKey: uuid(), expect: [200, 409] });
  done(ctx);
}

export const MIX = [
  { weight: 0.4, fn: frontDesk, requests: 5.1 },
  { weight: 0.25, fn: technician, requests: 6 },
  { weight: 0.15, fn: checkout, requests: 6.1 },
  { weight: 0.15, fn: owner, requests: 3.04 },
  { weight: 0.05, fn: background, requests: 1 },
];
export const REQUESTS_PER_ITERATION = MIX.reduce((a, m) => a + m.weight * m.requests, 0);

export function mixed(ctx) {
  let r = Math.random();
  for (const m of MIX) {
    if ((r -= m.weight) <= 0) return m.fn(ctx);
  }
  return MIX[0].fn(ctx);
}
