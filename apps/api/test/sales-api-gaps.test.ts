/**
 * Sprint 5 API gaps found by the web build (real Postgres, app role + RLS):
 *  1. checkout's Mark as collected takes the PICKUP signature inline (`collect.pickupSignature`, a staged upload, as
 *     the status route's Collect), so a shop with pickup signature REQUIRED can collect at the till;
 *  2. invoice detail lists (payments, deposits applied) come back in (createdAt, id) order;
 *  3. `GET /api/register-sessions/:id/print-data` honours `live`: X-report of an open session only with `live=1`
 *     (409 REGISTER_SESSION_OPEN without it); a closed session always returns its Z-report;
 *  4. read-after-write: the 201 of `POST /registers/:id/sessions` is sent after the commit, so an immediate
 *     `GET /api/registers` shows the open session.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { CheckoutResponse, InvoiceDetail, RegisterListResponse, StagedUpload, type TermsVersion, TicketDetail, type ZReportPrintData } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor } from '../src/auth/auth-context';
import { PaymentsService } from '../src/sales/payments.service';
import { createTestApp } from './helpers';
import { checkInExisting } from './s2';
import { addItem, type ShopTeam, shopTeam, signaturePng, stage } from './s3a';
import { key, openSession, sell, setStatus, ticketWithLine } from './s5';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let team: ShopTeam;
let session: string;
let terms: TermsVersion;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  team = await shopTeam(app, adminDb, 'US', 'S5 API Gaps');
  session = await openSession(adminDb, team.owner.agent, team.owner.shopId, 20_000);
  terms = (await team.owner.agent.get('/api/shop/terms').expect(200)).body as TermsVersion;
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

const pickupMode = (mode: 'OFF' | 'OPTIONAL' | 'REQUIRED') => team.owner.agent.patch('/api/shop/quote-settings').send({ pickupSignature: mode }).expect(200);
const stagedSignature = async () => StagedUpload.parse((await stage(team.frontDesk.agent, await signaturePng(), 'SIGNATURE').expect(201)).body);
const ticket = async (id: string) => TicketDetail.parse((await team.owner.agent.get(`/api/tickets/${id}`).expect(200)).body);

describe('1. pickup signature at checkout (collect.pickupSignature)', () => {
  it('REQUIRED: checkout that collects without a signature is 400 SIGNATURE_REQUIRED; with one it collects and stores PICKUP', async () => {
    await pickupMode('REQUIRED');
    try {
      const t = await ticketWithLine(team.frontDesk.agent, 4000);
      const none = await sell(team.frontDesk.agent, session, { ticketIds: [t.id] }, { extra: { collect: { ticketIds: [t.id] } } });
      expect(none.res.status).toBe(400);
      expect(none.res.body.code).toBe('SIGNATURE_REQUIRED');

      // Paying without collecting needs no signature (the ticket stays Ready, badge Paid).
      const sig = await stagedSignature();
      const done = await sell(team.frontDesk.agent, session, { ticketIds: [t.id] }, {
        extra: { collect: { ticketIds: [t.id], pickupSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ana Lopez' } } },
        expect: 201,
      });
      expect(CheckoutResponse.parse(done.body).collectedTicketIds).toEqual([t.id]);
      const after = await ticket(t.id);
      expect(after.status.systemRole).toBe('COLLECTED');
      expect(after.signatures).toEqual([{ attachmentId: expect.any(String), context: 'PICKUP', signerName: 'Ana Lopez', termsVersionNumber: terms.number, createdAt: expect.any(String) }]);
      // The staged upload was claimed; its file is the attachment's (no orphan guard left behind).
      expect(await adminDb.stagedUpload.count({ where: { id: sig.stagedId } })).toBe(0);
      const att = await adminDb.attachment.findFirstOrThrow({ where: { ticketId: t.id, kind: 'SIGNATURE' } });
      expect(att).toMatchObject({ signatureContext: 'PICKUP', termsVersionId: terms.id });
      expect(await adminDb.storageCleanup.count({ where: { key: att.storageKey, reason: 'ORPHAN_GUARD' } })).toBe(0);
    } finally {
      await pickupMode('OFF');
    }
  });

  it('one signature covers every ticket collected in the sale; a signature without collecting is 400; another user’s upload is 404', async () => {
    await pickupMode('OPTIONAL');
    try {
      const a = await ticketWithLine(team.frontDesk.agent, 1500);
      // A second ticket of the same customer and device (checkout sells one customer's tickets).
      const b0 = await checkInExisting(team.frontDesk.agent, a.customer.id, a.device.id);
      await addItem(team.frontDesk.agent, b0.id, { item: { kind: 'CUSTOM', description: 'Battery', unitPrice: { amountMinor: 2500, currency: 'USD' }, taxClass: 'SERVICES' }, quantity: 1 });
      expect((await setStatus(team.frontDesk.agent, b0.id, 'Ready for pickup')).status).toBe(200);
      const b = await ticket(b0.id);

      const sig = await stagedSignature();
      const noCollect = await sell(team.frontDesk.agent, session, { ticketIds: [a.id] }, {
        extra: { collect: { ticketIds: [], pickupSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ana' } } },
      });
      expect(noCollect.res.status).toBe(400);
      expect(noCollect.res.body.code).toBe('VALIDATION_FAILED');

      const others = StagedUpload.parse((await stage(team.manager.agent, await signaturePng(), 'SIGNATURE').expect(201)).body);
      const foreign = await sell(team.frontDesk.agent, session, { ticketIds: [a.id] }, {
        extra: { collect: { ticketIds: [a.id], pickupSignature: { stagedId: others.stagedId, termsVersionId: terms.id, signerName: 'Ana' } } },
      });
      expect(foreign.res.status).toBe(404);
      expect((await ticket(a.id)).status.systemRole).not.toBe('COLLECTED');

      const both = await sell(team.frontDesk.agent, session, { ticketIds: [a.id, b.id] }, {
        extra: { collect: { ticketIds: [a.id, b.id], pickupSignature: { stagedId: sig.stagedId, termsVersionId: terms.id, signerName: 'Ana' } } },
        expect: 201,
      });
      expect([...both.body.collectedTicketIds].sort()).toEqual([a.id, b.id].sort());
      for (const id of [a.id, b.id]) expect((await ticket(id)).signatures.map((s) => s.context)).toEqual(['PICKUP']);
      expect(await adminDb.attachment.count({ where: { ticketId: { in: [a.id, b.id] }, kind: 'SIGNATURE' } })).toBe(2);
    } finally {
      await pickupMode('OFF');
    }
  });

  it('the old `signatureAttachmentId` field is refused (400): an INTAKE signature can no longer stand in for pickup', async () => {
    const t = await ticketWithLine(team.frontDesk.agent, 1000);
    const res = await sell(team.frontDesk.agent, session, { ticketIds: [t.id] }, { extra: { collect: { ticketIds: [t.id], signatureAttachmentId: 'att_x' } } });
    expect(res.res.status).toBe(400);
  });
});

describe('2. invoice detail list order', () => {
  it('payments and deposits applied are in (createdAt, id) order, ties broken by id', async () => {
    const actor: Actor = { userId: team.owner.userId, shopId: team.owner.shopId, role: 'OWNER', name: 'Owner', email: 'owner@example.test' };
    const payments = app.get(PaymentsService);
    const at = new Date(Date.now() - 60_000);
    // Two deposits with the SAME createdAt, the first one inserted having the larger id (so insertion order ≠ id order).
    let t: TicketDetail | null = null;
    let ids: string[] = [];
    for (let i = 0; i < 16 && !t; i++) {
      const c = await ticketWithLine(team.owner.agent, 6000);
      const d1 = await payments.takeDeposit(actor, c.id, { sessionId: session, tender: { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 } }, key(), at);
      const d2 = await payments.takeDeposit(actor, c.id, { sessionId: session, tender: { method: 'CARD', amountMinor: 1000 } }, key(), at);
      const first = d1.body.payment.id;
      const second = d2.body.payment.id;
      if (first > second) {
        t = c;
        ids = [second, first];
      }
    }
    expect(t, 'could not create two tied deposits in reverse id order').not.toBeNull();
    const sold = await sell(team.owner.agent, session, { ticketIds: [t!.id] }, {
      pay: (due) => [
        { method: 'CARD', amountMinor: due - 1000 },
        { method: 'CASH', amountMinor: 1000, tenderedMinor: 1000 },
      ],
      expect: 201,
    });
    const inv = InvoiceDetail.parse((await team.owner.agent.get(`/api/invoices/${sold.body.invoice.id}`).expect(200)).body);
    expect(inv.depositsApplied.map((d) => d.paymentId)).toEqual(ids);
    const sorted = [...inv.payments].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || (a.id < b.id ? -1 : 1));
    expect(inv.payments.map((p) => p.id)).toEqual(sorted.map((p) => p.id));
    expect(inv.payments).toHaveLength(2);
  });
});

let gapRegister = '';
const openOn = (k = key()) => team.owner.agent.post(`/api/registers/${gapRegister}/sessions`).set('Idempotency-Key', k).send({ openingFloatMinor: 1000 });
async function closeSession(sid: string): Promise<void> {
  await team.owner.agent.post(`/api/register-sessions/${sid}/close/check`).send({ countedCashMinor: 1000 }).expect(200);
  const res = await team.owner.agent.post(`/api/register-sessions/${sid}/close`).set('Idempotency-Key', key()).send({ countedCashMinor: 1000, leftInDrawerMinor: 1000 });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
}

describe('3. register session print-data honours live', () => {
  beforeAll(async () => {
    gapRegister = (await team.owner.agent.post('/api/registers').send({ name: 'Gap register' }).expect(201)).body.id as string;
  });

  it('open session: X-report only with live=1 (409 without); closed: Z-report with or without live', async () => {
    const sid = (await openOn().expect(201)).body.id as string;
    const plain = await team.owner.agent.get(`/api/register-sessions/${sid}/print-data`);
    expect(plain.status).toBe(409);
    expect(plain.body.code).toBe('REGISTER_SESSION_OPEN');
    expect((await team.owner.agent.get(`/api/register-sessions/${sid}/print-data?live=0`)).status).toBe(409);
    const x = (await team.owner.agent.get(`/api/register-sessions/${sid}/print-data?live=1`).expect(200)).body as ZReportPrintData;
    expect(x).toMatchObject({ document: 'z_report', live: true, title: 'X-report (not closed)' });
    // The X-report needs reports.view: front desk is 403 either way (permission first, then the live rule).
    await team.frontDesk.agent.get(`/api/register-sessions/${sid}/print-data?live=1`).expect(403);
    await team.frontDesk.agent.get(`/api/register-sessions/${sid}/print-data`).expect(403);

    await closeSession(sid);
    for (const q of ['', '?live=1', '?live=0']) {
      const z = (await team.owner.agent.get(`/api/register-sessions/${sid}/print-data${q}`).expect(200)).body as ZReportPrintData;
      expect(z).toMatchObject({ live: false, title: 'Z-report' });
    }
  });
});

describe('4. read-after-write on register open', () => {
  it('GET /api/registers right after the 201 shows the open session; a replay after the close answers the closed session', async () => {
    for (let i = 0; i < 5; i++) {
      const k = key();
      const res = await openOn(k).expect(201);
      // Another user's request, sent the moment the 201 arrived.
      const list = RegisterListResponse.parse((await team.frontDesk.agent.get('/api/registers').expect(200)).body);
      expect(list.items.find((r) => r.id === gapRegister)?.openSession?.id).toBe(res.body.id);
      const replay = await openOn(k).expect(201);
      expect(replay.body).toMatchObject({ id: res.body.id, status: 'OPEN' });
      await closeSession(res.body.id as string);
      // The only way to get a 201 while the register shows no open session: replaying an old key. The body says so.
      const late = await openOn(k).expect(201);
      expect(late.body).toMatchObject({ id: res.body.id, status: 'CLOSED' });
      const after = RegisterListResponse.parse((await team.owner.agent.get('/api/registers').expect(200)).body);
      expect(after.items.find((r) => r.id === gapRegister)?.openSession).toBeNull();
    }
  });
});
