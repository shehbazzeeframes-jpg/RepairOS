/**
 * Story §6 (+ Sprint 2 §5.8, A12): every audit action writes its audit event in the same transaction as the change (one test per
 * action), and the read-only viewer API (list with filters + cursor, detail).
 */
import { randomUUID } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  AUDIT_ACTION_META,
  AUDIT_ACTIONS,
  type TicketDetail,
  SPRINT1_AUDIT_ACTIONS,
  SPRINT2_AUDIT_ACTIONS,
  SPRINT3_AUDIT_ACTIONS,
  SPRINT4_AUDIT_ACTIONS,
  SPRINT4_SYSTEM_AUDIT_ACTIONS,
  SPRINT5_AUDIT_ACTIONS,
  SPRINT6_AUDIT_ACTIONS,
  SPRINT7_ACCOUNT_AUDIT_ACTIONS,
  SPRINT7_AUDIT_ACTIONS,
  SPRINT7_REVIEW_AUDIT_ACTIONS,
  AuditEventDetail,
  AuditEventListResponse,
  type StaffListItem,
  type TaxRate,
} from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, ageInviteSends, auditOf, inviteTokenFor, ownerWithShop, type OwnerWithShop } from './fixtures';
import { agentFor, createTestApp, signUp, uniqueEmail } from './helpers';
import { checkInNew, statuses } from './s2';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let owner: OwnerWithShop;
const today = new Date().toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const range = `from=${new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)}&to=${tomorrow}`;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });

  // One shop, every Sprint 1 action once.
  owner = await ownerWithShop(app, { name: 'Audit Owner', shopName: 'Audit Shop' }); // shop.created
  const a = owner.agent;
  await a.patch('/api/shop').send({ name: 'Audit Shop 2' }).expect(200); // shop.updated
  await a.patch('/api/shop/tax-settings').send({ pricesIncludeTax: true }).expect(200); // shop.tax_settings_updated
  const days = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, isOpen: true, opensAt: '09:00', closesAt: '17:00' }));
  await a.put('/api/shop/hours').send({ days }).expect(200); // shop.hours_updated
  const rate = (await a.post('/api/shop/tax-rates').send({ name: 'City', rateMilliPct: 4500, appliesTo: 'all' }).expect(201)).body as TaxRate; // tax_rate.created
  await a.patch(`/api/shop/tax-rates/${rate.id}`).send({ rateMilliPct: 4875 }).expect(200); // tax_rate.updated
  await a.post(`/api/shop/tax-rates/${rate.id}/archive`).expect(200); // tax_rate.archived
  await a.post(`/api/shop/tax-rates/${rate.id}/restore`).expect(200); // tax_rate.restored
  await a.patch(`/api/shop/tax-rates/${rate.id}`).send({ isDefaultGoods: true }).expect(200); // tax_rate.default_changed

  const email = uniqueEmail('audit');
  const inv = (await a.post('/api/staff/invites').send({ email, role: 'TECHNICIAN' }).expect(201)).body as StaffListItem; // invite.created
  await a.post(`/api/staff/invites/${inv.id}/resend`).expect(200); // invite.resent
  await ageInviteSends(adminDb, inv.id);
  await a.post(`/api/staff/invites/${inv.id}/link`).expect(200); // invite.link_copied
  const other = (await a.post('/api/staff/invites').send({ email: uniqueEmail(), role: 'TECHNICIAN' }).expect(201)).body as StaffListItem;
  await a.post(`/api/staff/invites/${other.id}/revoke`).expect(204); // invite.revoked
  await ageInviteSends(adminDb, inv.id);
  await a.post(`/api/staff/invites/${inv.id}/resend`).expect(200);
  const joiner = agentFor(app);
  await signUp(joiner, 'Sam Lee', email);
  await joiner.post(`/api/invites/${await inviteTokenFor(email)}/accept`).expect(200); // invite.accepted

  const sam = await adminDb.membership.findFirstOrThrow({ where: { shopId: owner.shopId, user: { email } } });
  await a.patch(`/api/staff/${sam.id}/role`).send({ role: 'FRONT_DESK' }).expect(200); // member.role_changed
  await joiner.post('/api/timeclock/clock-in').expect(200);
  await a.post(`/api/staff/${sam.id}/deactivate`).expect(200); // member.deactivated + time_entry.auto_closed
  await a.post(`/api/staff/${sam.id}/reactivate`).expect(200); // member.reactivated

  const entry = (
    await a
      .post('/api/time-entries')
      .send({ userId: sam.userId, clockInAt: '2026-11-02T14:00:00Z', clockOutAt: '2026-11-02T15:00:00Z', reason: 'Missed punch' })
      .expect(201)
  ).body as { id: string }; // time_entry.created
  await a.patch(`/api/time-entries/${entry.id}`).send({ clockOutAt: '2026-11-02T16:00:00Z', reason: 'Stayed late' }).expect(200); // time_entry.updated
  await a.delete(`/api/time-entries/${entry.id}`).send({ reason: 'Duplicate' }).expect(204); // time_entry.deleted
  await a.get('/api/timesheets/export.csv?from=2026-11-01&to=2026-11-07').expect(200); // timesheet.exported

  // Sprint 2: the 12 new actions.
  const st = await statuses(a);
  const t = await checkInNew(a, { firstName: 'Audrey', lastName: 'Audit', passcode: { lockType: 'PIN', value: '5555' } }); // device.passcode_changed
  sprint2.ticket = t;
  await a.post(`/api/tickets/${t.id}/passcode/reveal`).expect(200); // device.passcode_viewed
  await a.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200); // ticket.cancelled
  await a.post(`/api/tickets/${t.id}/reopen`).send({ reason: 'Mistake' }).expect(200); // ticket.reopened
  await a.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'DUPLICATE' }).expect(200);
  await a.post(`/api/customers/${t.customer.id}/archive`).expect(200); // customer.archived
  await a.post(`/api/customers/${t.customer.id}/restore`).expect(200); // customer.restored
  await a.get(`/api/customers/${t.customer.id}/export`).expect(200); // customer.exported
  await a.post(`/api/customers/${t.customer.id}/erase`).send({ confirm: 'ERASE' }).expect(200); // customer.erased
  const status = (await a.post('/api/ticket-statuses').send({ name: 'Quality check', category: 'OPEN', colour: 'teal' }).expect(201)).body; // ticket_status.created
  sprint2.statusId = status.id;
  await a.patch(`/api/ticket-statuses/${status.id}`).send({ name: 'QC', notifyCustomer: true }).expect(200); // ticket_status.updated
  const ids = Object.values(st).map((s) => s.id);
  await a.put('/api/ticket-statuses/order').send({ ids: [status.id, ...ids] }).expect(200); // ticket_status.reordered
  await a.patch('/api/shop/ticket-settings').send({ numberPrefix: 'R-', defaultTurnaroundDays: 3 }).expect(200); // shop.ticket_settings_updated

  // Sprint 3 phase A: pricing, lines, quotes, photos, printing (phase B adds the messaging actions).
  const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' });
  const part = (await a.post('/api/products').send({ name: 'Glass', sku: 'AUD-1', price: usd(1000), cost: usd(400) }).expect(201)).body; // product.created
  await a.patch(`/api/products/${part.id}`).send({ version: part.version, price: usd(1100) }).expect(200); // product.updated
  await a.post(`/api/products/${part.id}/archive`).expect(200); // product.archived
  await a.post(`/api/products/${part.id}/restore`).expect(200); // product.restored
  const svc = (await a.post('/api/services').send({ name: 'Audit screen', price: usd(9900) }).expect(201)).body; // service.created
  await a.patch(`/api/services/${svc.id}`).send({ version: svc.version, price: usd(9500) }).expect(200); // service.updated
  await a.post(`/api/services/${svc.id}/archive`).expect(200); // service.archived
  await a.post(`/api/services/${svc.id}/restore`).expect(200); // service.restored
  const prev = await a.post('/api/services/import/preview').attach('file', Buffer.from('name,price\nImported,10\n'), { filename: 'p.csv', contentType: 'text/csv' }).expect(200);
  await a.post(`/api/services/import/${prev.body.previewId}/commit`).expect(200); // pricelist.imported
  const t3 = await checkInNew(a, { firstName: 'Quinn', lastName: 'Quote' });
  const added = await a.post(`/api/tickets/${t3.id}/items`).send({ itemsVersion: 0, item: { kind: 'SERVICE', serviceId: svc.id } }).expect(201);
  const lineId = added.body.items[0].id;
  const o = await a.patch(`/api/tickets/${t3.id}/items/${lineId}`).send({ itemsVersion: added.body.itemsVersion, priceOverride: { unitPriceMinor: 9000, reason: { code: 'PRICE_MATCH' } } }).expect(200); // ticket_item.price_overridden
  const d = await a.patch(`/api/tickets/${t3.id}/items/${lineId}`).send({ itemsVersion: o.body.itemsVersion, discount: { amountMinor: 500, reason: { code: 'GOODWILL' } } }).expect(200); // ticket_item.discounted
  const custom = await a.post(`/api/tickets/${t3.id}/items`).send({ itemsVersion: d.body.itemsVersion, item: { kind: 'CUSTOM', description: 'Custom audit', unitPrice: usd(1000) } }).expect(201);
  const customId = custom.body.items.find((i: { kind: string }) => i.kind === 'CUSTOM').id;
  const cp = await a.patch(`/api/tickets/${t3.id}/items/${customId}`).send({ itemsVersion: custom.body.itemsVersion, unitPriceMinor: 1200 }).expect(200); // ticket_item.price_changed
  await a.post(`/api/tickets/${t3.id}/quote/decision`).send({ itemsVersion: cp.body.itemsVersion, decision: 'APPROVED', channel: 'PHONE', note: 'Approved by phone' }).expect(201); // quote.decision_recorded
  const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#888' } }).png().toBuffer();
  const photo = (await a.post(`/api/tickets/${t3.id}/attachments`).attach('file', png, { filename: 'p.png', contentType: 'image/png' }).expect(201)).body;
  await a.delete(`/api/tickets/${t3.id}/attachments/${photo.id}`).send({}).expect(204); // attachment.deleted
  await a.post('/api/shop/logo').attach('file', png, { filename: 'l.png', contentType: 'image/png' }).expect(200); // shop.logo_updated
  const ps = (await a.get('/api/shop/print-settings').expect(200)).body;
  await a.patch('/api/shop/print-settings').send({ version: ps.version, receiptFooter: 'Thank you' }).expect(200); // shop.print_settings_updated
  await a.post('/api/shop/terms').send({ body: 'Audit terms v2' }).expect(201); // terms.published
  // Sprint 3 phase B (messaging/public): 3 actions.
  const ms = (await a.get('/api/shop/messaging-settings').expect(200)).body as { version: number };
  await a.patch('/api/shop/messaging-settings').send({ version: ms.version, quietStart: '20:30' }).expect(200); // shop.messaging_settings_updated
  await a.put('/api/notification-templates/general_update/SMS').send({ body: 'Hi {{customer.firstName}}, news on {{ticket.number}}: {{links.status}}' }).expect(200); // notification_template.updated
  const t4 = await checkInNew(a, { firstName: 'Linda', lastName: 'Link' });
  await a.post(`/api/tickets/${t4.id}/public-link/copy`).expect(200);
  await a.post(`/api/tickets/${t4.id}/public-link/reset`).expect(200); // public_link.revoked
  // Sprint 4 purchasing: 9 actions.
  const sup = (await a.post('/api/suppliers').send({ name: 'Audit Supplier' }).expect(201)).body; // supplier.created
  const sup2 = (await a.patch(`/api/suppliers/${sup.id}`).send({ version: sup.version, contactName: 'Ann' }).expect(200)).body; // supplier.updated
  const sup3 = (await a.post(`/api/suppliers/${sup.id}/archive`).send({ version: sup2.version }).expect(200)).body; // supplier.archived
  await a.post(`/api/suppliers/${sup.id}/restore`).send({ version: sup3.version }).expect(200); // supplier.restored
  const stocked = await adminDb.product.create({
    data: { shopId: owner.shopId, name: 'Audit stocked part', sku: 'AUD-PO-1', priceMinor: 1000, createdByUserId: owner.userId, searchText: 'audit stocked part' },
  });
  const po = (await a.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: stocked.id, qtyOrdered: 3, unitCost: usd(500) }] }).expect(201)).body; // purchase_order.created
  const ordered = (await a.post(`/api/purchase-orders/${po.id}/order`).send({ version: po.version }).expect(200)).body; // purchase_order.ordered
  const rec = (await a.post(`/api/purchase-orders/${po.id}/receipts`).send({ version: ordered.version, lines: [{ lineId: po.lines[0].id, quantity: 1 }] }).expect(201)).body; // purchase_order.received
  await a.post(`/api/purchase-orders/${po.id}/close`).send({ version: rec.purchaseOrder.version }).expect(200); // purchase_order.closed
  const po2 = (await a.post('/api/purchase-orders').send({ supplierId: sup.id, lines: [{ productId: stocked.id, qtyOrdered: 1 }] }).expect(201)).body;
  await a.post(`/api/purchase-orders/${po2.id}/cancel`).send({ version: po2.version }).expect(200); // purchase_order.cancelled
  // Sprint 4 inventory: 10 actions.
  const stockPart = (await a.post('/api/products').send({ name: 'Audit stock part', sku: 'AUD-INV-1', price: usd(1000) }).expect(201)).body;
  await a.post(`/api/products/${stockPart.id}/cost`).send({ version: stockPart.version, cost: usd(300), note: 'Supplier invoice' }).expect(200); // product.cost_changed
  const cat = (await a.post('/api/product-categories').send({ name: 'Audit screens' }).expect(201)).body; // product_category.created
  await a.patch(`/api/product-categories/${cat.id}`).send({ name: 'Audit glass' }).expect(200); // product_category.updated
  await a.delete(`/api/product-categories/${cat.id}`).expect(204); // product_category.deleted
  await a.post(`/api/products/${stockPart.id}/adjust`).send({ mode: 'ADD', quantity: 2, reason: 'FOUND' }).expect(200); // stock.adjusted
  await a.post(`/api/products/${stockPart.id}/receive`).send({ quantity: 3, unitCost: usd(250) }).expect(200); // stock.received_manual
  const count = (await a.post('/api/stock-counts').send({ scope: 'SELECTED', productIds: [stockPart.id] }).expect(201)).body;
  await a.put(`/api/stock-counts/${count.id}/lines/${stockPart.id}`).send({ countedQty: 4 }).expect(200);
  await a.post(`/api/stock-counts/${count.id}/post`).send({ version: count.version, setUncountedToZero: false }).expect(200); // stock_count.posted
  const count2 = (await a.post('/api/stock-counts').send({ scope: 'ALL' }).expect(201)).body;
  await a.post(`/api/stock-counts/${count2.id}/cancel`).send({ version: count2.version }).expect(200); // stock_count.cancelled
  const invSettings = (await a.get('/api/shop/inventory-settings').expect(200)).body;
  await a.patch('/api/shop/inventory-settings').send({ version: invSettings.version, preventNegativeStock: true }).expect(200); // shop.inventory_settings_updated
  await a.post('/api/shop/tax-mode-notice/dismiss').expect(204); // shop.tax_mode_notice_dismissed (tax mode flipped above)

  // Sprint 5 registers (apps/api/src/registers): sales settings, a register, a session with pay in/out, close and a note.
  const salesSettings = (await a.get('/api/shop/sales-settings').expect(200)).body;
  await a.patch('/api/shop/sales-settings').send({ version: salesSettings.version, defaultOpeningFloatMinor: 5000 }).expect(200); // shop.sales_settings_updated
  const till = (await a.post('/api/registers').send({ name: 'Audit till' }).expect(201)).body; // register.created
  await a.patch(`/api/registers/${till.id}`).send({ name: 'Audit till 2' }).expect(200); // register.updated
  await a.post(`/api/registers/${till.id}/archive`).expect(200); // register.archived
  await a.post(`/api/registers/${till.id}/restore`).expect(200); // register.restored
  const till2 = (await a.post(`/api/registers/${till.id}/sessions`).set('Idempotency-Key', randomUUID()).send({ openingFloatMinor: 5000 }).expect(201)).body; // register_session.opened
  const cash = (body: object) => a.post(`/api/register-sessions/${till2.id}/cash-movements`).set('Idempotency-Key', randomUUID()).send(body).expect(201);
  await cash({ kind: 'PAY_IN', amountMinor: 1000, reason: 'FLOAT_TOP_UP' }); // cash.paid_in
  await cash({ kind: 'PAY_OUT', amountMinor: 500, reason: 'SHOP_EXPENSE', note: 'Audit milk' }); // cash.paid_out
  await a.post(`/api/register-sessions/${till2.id}/close`).set('Idempotency-Key', randomUUID()).send({ countedCashMinor: 5500, leftInDrawerMinor: 5000 }).expect(200); // register_session.closed
  await a.post(`/api/register-sessions/${till2.id}/notes`).send({ body: 'Audit note' }).expect(201); // register_session.note_added

  // Sprint 5 sales (apps/api/src/sales): checkout, payments, deposits, refunds, void, collect unpaid.
  const s5 = await import('./s5');
  const sess = await s5.openSession(adminDb, a, owner.shopId);
  const saleT1 = await s5.ticketWithLine(a, 6000);
  const sale = (
    await s5.sell(a, sess, { ticketIds: [saleT1.id], orderDiscount: { amountMinor: 100, reason: { code: 'GOODWILL' } } }, {
      pay: () => [{ method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 }],
      extra: { leaveBalance: { reason: 'PAY_NEXT_VISIT' } },
      expect: 201,
    })
  ).body.invoice; // invoice.issued, invoice.issued_unpaid, invoice.discounted
  await a.post(`/api/invoices/${sale.id}/payments`).set('Idempotency-Key', randomUUID()).send({ sessionId: sess, tenders: [{ method: 'CARD', amountMinor: 1000 }] }).expect(201); // payment.recorded
  const refundable = (await a.get(`/api/invoices/${sale.id}/refundable`).expect(200)).body;
  await a
    .post(`/api/invoices/${sale.id}/refunds`)
    .set('Idempotency-Key', randomUUID())
    .send({ sessionId: sess, version: refundable.version, lines: [{ invoiceLineId: refundable.lines[0].invoiceLineId, amountMinor: 500, restock: false }], reason: 'PRICE_ADJUSTMENT', tenders: [] })
    .expect(201); // refund.issued (reduces the balance due)
  const saleT2 = await s5.ticketWithLine(a, 3000, { ready: false });
  await a.post(`/api/tickets/${saleT2.id}/deposits`).set('Idempotency-Key', randomUUID()).send({ sessionId: sess, tender: { method: 'CASH', amountMinor: 500, tenderedMinor: 500 } }).expect(201); // deposit.recorded
  await a.post(`/api/tickets/${saleT2.id}/deposits/refund`).set('Idempotency-Key', randomUUID()).send({ sessionId: sess, tenders: [{ method: 'CASH', amountMinor: 500 }] }).expect(201); // deposit.refunded
  const saleT3 = await s5.ticketWithLine(a, 2000);
  const sale3 = (await s5.sell(a, sess, { ticketIds: [saleT3.id] }, { expect: 201 })).body.invoice;
  await a.post(`/api/invoices/${sale3.id}/void`).set('Idempotency-Key', randomUUID()).send({ reason: 'WRONG_ITEMS' }).expect(200); // invoice.voided
  // Sprint 6 reports (apps/api/src/reports): a CSV export.
  await a.get(`/api/reports/sales/export.csv?${range}`).expect(200); // report.exported
  const saleT4 = await s5.ticketWithLine(a, 2500);
  const collected = await s5.setStatus(a, saleT4.id, 'Collected', { unpaid: { reason: 'BUSINESS_ACCOUNT', sessionId: sess } }, randomUUID());
  expect(collected.status).toBe(200); // ticket.collected_unpaid

  // Sprint 6 dashboard / tax (apps/api/src/dashboard-s6, shop-settings): G16 and F36.
  await a.post('/api/shop/tax-settings/reviewed').expect(200); // shop.tax_reviewed
  await a.post('/api/dashboard/getting-started/dismiss').expect(204); // shop.getting_started_dismissed
  await a.delete('/api/dashboard/getting-started/dismiss').expect(204); // shop.getting_started_restored
});
const sprint2 = {} as { ticket: TicketDetail; statusId: string };
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

/** Sprint 3 actions: phase A (16) and phase B (3, messaging/public). */
const SPRINT3_B_ACTIONS = ['notification_template.updated', 'shop.messaging_settings_updated', 'public_link.revoked'] as const;
const SPRINT3A_AUDIT_ACTIONS = SPRINT3_AUDIT_ACTIONS.filter((x) => !(SPRINT3_B_ACTIONS as readonly string[]).includes(x));
/** Sprint 4 actions written so far (the rest are still excluded below until their services exist). */
const SPRINT4_PURCHASING_ACTIONS = [
  'supplier.created',
  'supplier.updated',
  'supplier.archived',
  'supplier.restored',
  'purchase_order.created',
  'purchase_order.ordered',
  'purchase_order.received',
  'purchase_order.closed',
  'purchase_order.cancelled',
] as const;
/** Sprint 4 inventory actions written so far (the rest are still excluded below until their services exist). */
const SPRINT4_INVENTORY_ACTIONS = [
  'product.cost_changed',
  'product_category.created',
  'product_category.updated',
  'product_category.deleted',
  'stock.adjusted',
  'stock.received_manual',
  'stock_count.posted',
  'stock_count.cancelled',
  'shop.inventory_settings_updated',
  'shop.tax_mode_notice_dismissed',
] as const;
const SPRINT4_WRITTEN = [...SPRINT4_PURCHASING_ACTIONS, ...SPRINT4_INVENTORY_ACTIONS];
/** Sprint 5 actions written by the registers module (settings, registers, sessions, cash movements). */
const SPRINT5_REGISTER_ACTIONS = [
  'shop.sales_settings_updated',
  'register.created',
  'register.updated',
  'register.archived',
  'register.restored',
  'register_session.opened',
  'register_session.closed',
  'register_session.note_added',
  'cash.paid_in',
  'cash.paid_out',
] as const;
/** Sprint 5 actions written by the sales module (checkout, payments, deposits, refunds, void, collect unpaid). */
const SPRINT5_SALES_ACTIONS = [
  'invoice.issued',
  'invoice.issued_unpaid',
  'invoice.discounted',
  'invoice.voided',
  'payment.recorded',
  'deposit.recorded',
  'deposit.refunded',
  'refund.issued',
  'ticket.collected_unpaid',
] as const;
/** Sprint 6 actions written by the dashboard module and the Tax page (G16, F36). */
const SPRINT6_DASHBOARD_ACTIONS = ['shop.tax_reviewed', 'shop.getting_started_dismissed', 'shop.getting_started_restored'] as const;
/** Sprint 6 actions written by the reports module (plus Sprint 7 PERF-09's `report.export_started`). */
const SPRINT6_REPORTS_ACTIONS = ['report.exported', 'report.export_started'] as const;
/**
 * Sprint 6 billing actions: written by the billing module and asserted (entity, before/after, actor user or system)
 * in test/billing.test.ts and test/billing-stripe.test.ts; most have actor system (webhooks, daily job, support CLI),
 * so they are not in the per-action check below.
 */
const SPRINT6_BILLING_ACTIONS = [
  'billing.checkout_started',
  'billing.subscribed',
  'billing.status_changed',
  'billing.plan_changed',
  'billing.seats_changed',
  'billing.cancel_scheduled',
  'billing.resumed',
  'billing.sms_bundle_purchased',
  'billing.complimentary_set',
  'billing.trial_extended',
  'billing.sms_credits_adjusted',
  'billing.fake_ids_cleared',
] as const;
const WRITTEN_ACTIONS = [
  ...SPRINT1_AUDIT_ACTIONS,
  ...SPRINT2_AUDIT_ACTIONS,
  ...SPRINT3A_AUDIT_ACTIONS,
  ...SPRINT3_B_ACTIONS,
  ...SPRINT4_WRITTEN,
  ...SPRINT5_REGISTER_ACTIONS,
  ...SPRINT5_SALES_ACTIONS,
  ...SPRINT6_REPORTS_ACTIONS,
  ...SPRINT6_DASHBOARD_ACTIONS,
];

describe('every audit action (22 Sprint 1 + 12 Sprint 2 + 20 Sprint 3) writes an audit event', () => {
  it('covers all 54 actions', () => {
    expect(SPRINT1_AUDIT_ACTIONS).toHaveLength(22);
    expect(SPRINT3A_AUDIT_ACTIONS).toHaveLength(17);
    expect(WRITTEN_ACTIONS).toHaveLength(
      54 +
        SPRINT4_WRITTEN.length +
        SPRINT5_REGISTER_ACTIONS.length +
        SPRINT5_SALES_ACTIONS.length +
        SPRINT6_REPORTS_ACTIONS.length +
        SPRINT6_DASHBOARD_ACTIONS.length,
    );
    // Sprint 4 actions are declared in contracts (foundation); each moves into SPRINT4_WRITTEN when its service is
    // exercised here. Others (e.g. products.imported) and the system action `stock.integrity_mismatch` are covered by
    // their own tests (test/inventory-io.test.ts). Sprint 5 actions (19) are declared by the foundation; the sales
    // module moves each into WRITTEN_ACTIONS as its endpoint lands.
    expect(SPRINT5_AUDIT_ACTIONS).toHaveLength(19);
    // Sprint 6 actions (16: billing incl. the review-fix billing:clear-fake, report export, tax review, getting
    // started) are declared by the foundation; the billing / reports / dashboard modules write them and move them into
    // WRITTEN_ACTIONS.
    expect(SPRINT6_AUDIT_ACTIONS).toHaveLength(16);
    // Sprint 7 import / export-refusal actions are written and asserted in test/imports.test.ts and
    // test/customer-export.test.ts; the review's import.retried / cancelled / recovered in
    // test/sprint7-review-imports.test.ts.
    const notYet = [
      ...SPRINT4_AUDIT_ACTIONS,
      ...SPRINT4_SYSTEM_AUDIT_ACTIONS,
      ...SPRINT5_AUDIT_ACTIONS,
      ...SPRINT6_AUDIT_ACTIONS,
      ...SPRINT7_AUDIT_ACTIONS,
      ...SPRINT7_REVIEW_AUDIT_ACTIONS,
    ].filter(
      (x) =>
        !(SPRINT4_WRITTEN as readonly string[]).includes(x) &&
        !(SPRINT5_REGISTER_ACTIONS as readonly string[]).includes(x) &&
        !(SPRINT5_SALES_ACTIONS as readonly string[]).includes(x) &&
        !(SPRINT6_REPORTS_ACTIONS as readonly string[]).includes(x) &&
        !(SPRINT6_BILLING_ACTIONS as readonly string[]).includes(x) &&
        !(SPRINT6_DASHBOARD_ACTIONS as readonly string[]).includes(x),
    ) as readonly string[];
    // Sprint 7: `flags.changed` is written by the flags:set CLI (test/sprint7-beta.test.ts asserts the row).
    expect(SPRINT7_ACCOUNT_AUDIT_ACTIONS).toEqual(['flags.changed']);
    expect(new Set([...WRITTEN_ACTIONS, ...SPRINT6_BILLING_ACTIONS, ...SPRINT7_ACCOUNT_AUDIT_ACTIONS])).toEqual(
      new Set(AUDIT_ACTIONS.filter((x) => !notYet.includes(x))),
    );
    expect(AUDIT_ACTIONS.slice(0, 34)).toEqual(WRITTEN_ACTIONS.slice(0, 34));
  });

  it.each(WRITTEN_ACTIONS.map((a) => [a]))('%s', async (action) => {
    const events = await auditOf(adminDb, owner.shopId, action);
    expect(events.length, action).toBeGreaterThan(0);
    const e = events[0]!;
    expect(e.entityType).toBe(AUDIT_ACTION_META[action].entityType);
    expect(e.actorUserId).not.toBeNull();
    expect(e.before !== null || e.after !== null).toBe(true);
    // never tokens, hashes or links
    expect(JSON.stringify(e)).not.toMatch(/tokenHash|\/invite\/|[A-Za-z0-9_-]{43}/);
  });

  it('a failed change writes no audit event (same transaction)', async () => {
    const before = await adminDb.auditLog.count({ where: { shopId: owner.shopId } });
    const db = (await import('../src/prisma/prisma.service')).PrismaService;
    const prisma = app.get(db);
    const { writeAudit } = await import('../src/common/audit');
    await expect(
      prisma.forShop({ shopId: owner.shopId, userId: owner.userId }).tx(async (tx) => {
        await tx.shop.update({ where: { id: owner.shopId }, data: { name: 'Rolled back' } });
        await writeAudit(tx, { shopId: owner.shopId, actorUserId: owner.userId, action: 'shop.updated', entityId: owner.shopId, after: { name: 'Rolled back' } });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await adminDb.auditLog.count({ where: { shopId: owner.shopId } })).toBe(before);
    // and a rejected API call (LAST_TAX_RATE / validation) leaves no event either
    const archived = await owner.agent.post('/api/shop/tax-rates/does-not-exist/archive');
    expect(archived.status).toBe(404);
    expect(await adminDb.auditLog.count({ where: { shopId: owner.shopId } })).toBe(before);
  });
});

describe('Sprint 2 audit rows (A12)', () => {
  it('labels Customer/Device/Ticket/TicketStatus at read time ("Erased customer" after erasure); no PII or passcode', async () => {
    const page = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&limit=100`).expect(200)).body);
    const label = (action: string) => page.items.find((i) => i.action === action)?.entityLabel;
    for (const a of ['customer.archived', 'customer.restored', 'customer.exported', 'customer.erased']) expect(label(a), a).toBe('Erased customer');
    expect(label('device.passcode_viewed')).toBe('Apple iPhone 13');
    expect(label('device.passcode_changed')).toBe('Apple iPhone 13');
    expect(label('ticket.cancelled')).toBe(`R-${sprint2.ticket.number}`); // prefix resolved now
    expect(label('ticket_status.updated')).toBe('QC');
    expect(label('ticket_status.reordered')).toBe('Audit Shop 2');
    expect(label('shop.ticket_settings_updated')).toBe('Audit Shop 2');
    const all = JSON.stringify(await auditOf(adminDb, owner.shopId));
    for (const pii of ['Audrey', 'Audit Audit', sprint2.ticket.customer.phones[0]!.e164, sprint2.ticket.device.imei!]) expect(all).not.toContain(pii);
    // Sprint 7 BF2: the PIN as a whole token only: generated ids may contain the substring "5555".
    expect(all).not.toMatch(/(?<![A-Za-z0-9])5555(?![A-Za-z0-9])/);
    const settings = AuditEventDetail.parse(
      (await owner.agent.get(`/api/audit-events/${page.items.find((i) => i.action === 'shop.ticket_settings_updated')!.id}`).expect(200)).body,
    );
    expect(settings).toMatchObject({ before: { numberPrefix: 'T-', defaultTurnaroundDays: 2 }, after: { numberPrefix: 'R-', defaultTurnaroundDays: 3 } });
    const statusUpd = AuditEventDetail.parse((await owner.agent.get(`/api/audit-events/${page.items.find((i) => i.action === 'ticket_status.updated')!.id}`).expect(200)).body);
    expect(statusUpd).toMatchObject({ before: { name: 'Quality check', notifyCustomer: false }, after: { name: 'QC', notifyCustomer: true } });
    const groups = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&actionGroup=customers`).expect(200)).body);
    expect(new Set(groups.items.map((i) => i.action))).toEqual(
      // + Sprint 3 B: public_link.revoked is in the "Customers & privacy" group.
      new Set(['customer.archived', 'customer.restored', 'customer.exported', 'customer.erased', 'device.passcode_viewed', 'device.passcode_changed', 'public_link.revoked']),
    );
  });
});

describe('audit viewer API (AU1)', () => {
  it('lists newest first with actor names, entity labels, filters and cursor pagination', async () => {
    // The shop writes more than one 100-row page (Sprint 5 sales added events): read every page of 100.
    const page = { items: [] as AuditEventListResponse['items'] };
    let next: string | null = null;
    do {
      const res = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&limit=100${next ? `&cursor=${next}` : ''}`).expect(200)).body);
      page.items.push(...res.items);
      next = res.nextCursor;
    } while (next);
    expect(page.items.length).toBeGreaterThanOrEqual(22);
    const times = page.items.map((i) => i.createdAt);
    expect([...times].sort().reverse()).toEqual(times);

    const created = page.items.find((i) => i.action === 'shop.created')!;
    expect(created).toMatchObject({ actor: { userId: owner.userId, name: 'Audit Owner' }, entityType: 'Shop', entityLabel: 'Audit Shop 2' });
    expect(page.items.find((i) => i.action === 'member.role_changed')).toMatchObject({ entityLabel: 'Sam Lee' });
    expect(page.items.find((i) => i.action === 'tax_rate.created')).toMatchObject({ entityLabel: 'City' });
    expect(page.items.find((i) => i.action === 'invite.revoked')?.entityLabel).toMatch(/@test\.repairos\.dev$/);
    expect(page.items.find((i) => i.action === 'time_entry.deleted')).toMatchObject({ entityLabel: 'Sam Lee' });
    expect(page.items.find((i) => i.action === 'invite.accepted')?.actor?.name).toBe('Sam Lee');

    // pagination: 5 per page walks the whole list without gaps or repeats
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = AuditEventListResponse.parse(
        (await owner.agent.get(`/api/audit-events?${range}&limit=5${cursor ? `&cursor=${cursor}` : ''}`).expect(200)).body,
      );
      seen.push(...res.items.map((i) => i.id));
      cursor = res.nextCursor;
    } while (cursor);
    expect(seen).toEqual(page.items.map((i) => i.id));

    // filters
    const tax = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&actionGroup=tax`).expect(200)).body);
    expect(new Set(tax.items.map((i) => AUDIT_ACTION_META[i.action].group))).toEqual(new Set(['tax']));
    const one = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&action=invite.resent`).expect(200)).body);
    expect(one.items.map((i) => i.action)).toEqual(['invite.resent', 'invite.resent']);
    const none = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&action=invite.resent&actionGroup=tax`).expect(200)).body);
    expect(none.items).toEqual([]);
    const byJoiner = AuditEventListResponse.parse(
      (await owner.agent.get(`/api/audit-events?${range}&userId=${page.items.find((i) => i.action === 'invite.accepted')!.actor!.userId}`).expect(200)).body,
    );
    expect(byJoiner.items.map((i) => i.action)).toEqual(['invite.accepted']);
    const past = AuditEventListResponse.parse((await owner.agent.get('/api/audit-events?from=2020-01-01&to=2020-01-07').expect(200)).body);
    expect(past.items).toEqual([]);

    expect((await owner.agent.get('/api/audit-events?from=2025-01-01&to=2026-01-02')).status).toBe(400); // > 1 year
    expect((await owner.agent.get(`/api/audit-events?${range}&cursor=garbage`)).status).toBe(400);
    expect((await owner.agent.get(`/api/audit-events?${range}&action=nope`)).status).toBe(400);
    expect(today).toBeTruthy();
  });

  it('detail returns before/after (created = after only, deleted = before only); 404 for unknown', async () => {
    const page = AuditEventListResponse.parse((await owner.agent.get(`/api/audit-events?${range}&limit=100`).expect(200)).body);
    const roleChange = AuditEventDetail.parse(
      (await owner.agent.get(`/api/audit-events/${page.items.find((i) => i.action === 'member.role_changed')!.id}`).expect(200)).body,
    );
    expect(roleChange).toMatchObject({ before: { role: 'TECHNICIAN' }, after: { role: 'FRONT_DESK' } });
    const created = AuditEventDetail.parse(
      (await owner.agent.get(`/api/audit-events/${page.items.find((i) => i.action === 'tax_rate.created')!.id}`).expect(200)).body,
    );
    expect(created.before).toBeNull();
    expect(created.after).toEqual({ name: 'City', rateMilliPct: 4500, appliesTo: 'all' });
    const deleted = AuditEventDetail.parse(
      (await owner.agent.get(`/api/audit-events/${page.items.find((i) => i.action === 'time_entry.deleted')!.id}`).expect(200)).body,
    );
    expect(deleted.after).toBeNull();
    expect(deleted.before).toMatchObject({ reason: 'Duplicate' });
    expect((await owner.agent.get('/api/audit-events/nope')).status).toBe(404);
  });

  it('managers see owners\' events; other shops\' events are invisible', async () => {
    const manager = await addMember(app, adminDb, owner.shopId, 'MANAGER');
    const page = AuditEventListResponse.parse((await manager.agent.get(`/api/audit-events?${range}`).expect(200)).body);
    expect(page.items.some((i) => i.actor?.userId === owner.userId)).toBe(true);

    const other = await ownerWithShop(app);
    const theirs = AuditEventListResponse.parse((await other.agent.get(`/api/audit-events?${range}`).expect(200)).body);
    expect(theirs.items.map((i) => i.action)).toEqual(['shop.created']);
    expect((await other.agent.get(`/api/audit-events/${page.items[0]!.id}`)).status).toBe(404);
  });
});
