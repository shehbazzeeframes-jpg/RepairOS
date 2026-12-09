/**
 * Sprint 3 merge (phase A ↔ phase B): a quote send through A's API is delivered by the messaging side
 * (`approval_requested` → "Quote ready" message right after the commit), the revision gets sentVia/sentAt/messageId,
 * the approval URL and receipt QR are real public links, the customer approves on the public page (A's decision rules
 * and status move), explicit channels are checked, send-preview works, and the export ZIP / erase preview see messages.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { QuoteSendPreview, SendQuoteResponse, TicketMessage } from '@repairos/contracts';
import { PrismaClient } from '@repairos/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { readZip } from '../src/common/zip';
import { agentFor, APP_URL, createTestApp } from './helpers';
import { statuses, usPhone } from './s2';
import { activateAccount, checkIn, patchSettings, quiesce, smsOutboxTo } from './s3b';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let shop: OwnerWithShop;

beforeAll(async () => {
  app = await createTestApp();
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  await quiesce(adminDb);
  shop = await ownerWithShop(app, { shopName: 'Quote Shop' });
  await activateAccount(adminDb, app, shop.shopId);
  await patchSettings(shop.agent, { quietHoursEnabled: false });
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

async function ticketWithLine(customer: Parameters<typeof checkIn>[1] = {}) {
  const t = await checkIn(shop.agent, customer);
  const items = (await shop.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: 0, item: { kind: 'CUSTOM', description: 'Screen replacement', unitPrice: { amountMinor: 12000, currency: 'USD' } } }).expect(201)).body;
  return { t, itemsVersion: items.itemsVersion as number };
}

describe('quote send → message (hand-off through approval_requested)', () => {
  it('plans and sends "Quote ready" at once, fills the revision, gives a real approval URL; the customer approves by link', async () => {
    const phone = usPhone();
    const { t, itemsVersion } = await ticketWithLine({ phone });
    const preview = (await shop.agent.get(`/api/tickets/${t.id}/quote/send-preview`).expect(200)).body as QuoteSendPreview;
    expect(preview).toMatchObject({ itemsVersion, source: 'lines', canSend: true, blockedBy: null, compose: { defaultChannel: 'SMS' } });
    expect(preview.compose.templates.map((x) => x.key)).toContain('quote_ready');
    expect(preview.compose.preview?.text, preview.compose.preview?.text).toMatch(/your quote for Apple iPhone 13 \(T-\d+\) is \$120\.00\. Approve or decline: http:\/\/localhost:3000\/s\//);

    const sent = (await shop.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion, channel: 'SMS' }).expect(201)).body as SendQuoteResponse;
    expect(sent.approvalUrl).toMatch(/^http:\/\/localhost:3000\/s\/[A-Za-z0-9_-]{22}\?v=c&q=1#quote$/);
    expect(sent.messageId).toBeTruthy();
    const msgs = (await shop.agent.get(`/api/tickets/${t.id}/messages`).expect(200)).body.items as TicketMessage[];
    const quoteMsg = msgs.find((m) => m.trigger === 'QUOTE')!;
    expect(quoteMsg).toMatchObject({ id: sent.messageId, status: 'SENT', channel: 'SMS', templateName: 'Quote ready' });
    const sms = (await smsOutboxTo(phone)).find((s) => /your quote/.test(s.text))!;
    expect(sms.text).toMatch(/is \$120\.00\. Approve or decline: http:\/\/localhost:3000\/s\/[A-Za-z0-9_-]{22}\?v=s&q=1#quote/);
    const rev = await adminDb.quoteRevision.findFirstOrThrow({ where: { ticketId: t.id } });
    expect(rev).toMatchObject({ sentVia: 'SMS', messageId: quoteMsg.id });
    expect(rev.sentAt).not.toBeNull();
    // The status message of the "quote sent" move (Awaiting approval notifies) is superseded by the quote message.
    const st = await statuses(shop.agent);
    const statusMsgs = await adminDb.message.findMany({ where: { ticketId: t.id, statusId: st['Awaiting approval']!.id } });
    expect(statusMsgs.every((m) => m.status === 'SKIPPED' && m.skipReason === 'SUPERSEDED')).toBe(true);

    // Customer approves on the public page: A's decision row + status move (Awaiting approval → In repair).
    const token = sent.approvalUrl.match(/\/s\/([A-Za-z0-9_-]{22})/)![1]!;
    const page = (await agentFor(app).get(`/api/public/s/${token}?q=1`).expect(200)).body;
    expect(page.quote).toMatchObject({ revisionId: rev.id, label: 'Q1', state: 'PENDING', linkedRevisionSuperseded: false, totals: { totalMinor: 12000 } });
    await agentFor(app).post(`/api/public/s/${token}/quote/${rev.id}/decision`).set('Origin', APP_URL).send({ decision: 'APPROVED', accept: true, name: 'Ana', via: 's' }).expect(200);
    const decision = await adminDb.quoteDecision.findFirstOrThrow({ where: { revisionId: rev.id } });
    expect(decision).toMatchObject({ decision: 'APPROVED', channel: 'LINK', via: 'SMS', signerName: 'Ana', recordedByUserId: null });
    expect(decision.ip).toBeTruthy();
    const detail = (await shop.agent.get(`/api/tickets/${t.id}`).expect(200)).body;
    expect(detail.status.name).toBe('In repair');
    expect((await agentFor(app).get(`/api/public/s/${token}`).expect(200)).body.quote).toMatchObject({ state: 'APPROVED' });

    // A newer revision makes the old one superseded on the public page (409).
    const items = (await shop.agent.get(`/api/tickets/${t.id}/items`).expect(200)).body;
    await shop.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: items.itemsVersion, item: { kind: 'CUSTOM', description: 'Battery', unitPrice: { amountMinor: 3000, currency: 'USD' } } }).expect(201);
    const items2 = (await shop.agent.get(`/api/tickets/${t.id}/items`).expect(200)).body;
    await shop.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: items2.itemsVersion, copyOnly: true }).expect(201);
    const r = await agentFor(app).post(`/api/public/s/${token}/quote/${rev.id}/decision`).set('Origin', APP_URL).send({ decision: 'APPROVED', accept: true }).expect(409);
    expect(r.body.code).toBe('QUOTE_REVISION_SUPERSEDED');
  });

  it('explicit channels are checked before a send (opted out → 409, nothing created); copy-only sends no message', async () => {
    const { t, itemsVersion } = await ticketWithLine();
    const c = (await shop.agent.get(`/api/customers/${t.customer.id}`).expect(200)).body;
    await shop.agent.patch(`/api/customers/${t.customer.id}`).send({ version: c.version, serviceOptOutSms: true }).expect(200);
    const r = await shop.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion, channel: 'SMS' }).expect(409);
    expect(r.body.code).toBe('CUSTOMER_OPTED_OUT');
    expect(await adminDb.quoteRevision.count({ where: { ticketId: t.id } })).toBe(0);
    expect((await shop.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion, channel: 'WHATSAPP' }).expect(409)).body.code).toBe('CHANNEL_NOT_AVAILABLE');
    const copy = (await shop.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion, copyOnly: true }).expect(201)).body as SendQuoteResponse;
    expect(copy.messageId).toBeNull();
    expect(await adminDb.message.count({ where: { ticketId: t.id, trigger: 'QUOTE' } })).toBe(0);
  });

  it('PK click-to-chat: the quote becomes a To send task with manualSendUrl on GET messages', async () => {
    const pk = await ownerWithShop(app, { shopName: 'PK quotes', country: 'PK' });
    const t = await checkIn(pk.agent, { phone: '03331234567' });
    const items = (await pk.agent.post(`/api/tickets/${t.id}/items`).send({ itemsVersion: 0, item: { kind: 'CUSTOM', description: 'Screen', unitPrice: { amountMinor: 480000, currency: 'PKR' } } }).expect(201)).body;
    const sent = (await pk.agent.post(`/api/tickets/${t.id}/quote/send`).send({ itemsVersion: items.itemsVersion }).expect(201)).body as SendQuoteResponse;
    const m = ((await pk.agent.get(`/api/tickets/${t.id}/messages`).expect(200)).body.items as TicketMessage[]).find((x) => x.trigger === 'QUOTE')!;
    expect(m).toMatchObject({ id: sent.messageId, status: 'TO_SEND', channel: 'WHATSAPP', manualSendUrl: expect.stringMatching(/^https:\/\/wa\.me\/923331234567\?text=/) });
    await pk.agent.post(`/api/messages/${m.id}/mark-sent`).expect(200);
  });
});

describe('phase A seams: receipt QR link, export ZIP and erase preview', () => {
  it('print data carries the real status URL; erase preview counts messages and links', async () => {
    const t = await checkIn(shop.agent, { phone: usPhone() });
    const print = (await shop.agent.get(`/api/tickets/${t.id}/print-data?document=intake_receipt`).expect(200)).body;
    expect(JSON.stringify(print)).toMatch(/http:\/\/localhost:3000\/s\/[A-Za-z0-9_-]{22}\?v=p/);
    await shop.agent.post(`/api/tickets/${t.id}/messages`).send({ templateKey: 'general_update' }).expect(201);
    await shop.agent.post(`/api/tickets/${t.id}/cancel`).send({ reason: 'CREATED_BY_MISTAKE' }).expect(200);
    const prev = (await shop.agent.get(`/api/customers/${t.customer.id}/erase-preview`).expect(200)).body;
    expect(prev.messages).toBeGreaterThanOrEqual(1);
    expect(prev.activePublicLinks).toBe(1);
    const res = await shop.agent
      .get(`/api/customers/${t.customer.id}/export`)
      .buffer(true)
      .parse((r, cb) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const files = await readZip(res.body as Buffer);
    const json = JSON.parse(files.get('customer.json')!.toString('utf8'));
    expect(json.messages).toEqual(expect.arrayContaining([expect.objectContaining({ direction: 'OUTBOUND', channel: 'SMS', status: 'SENT', ticketNumber: t.numberLabel })]));
    const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8'));
    expect(manifest.counts.messages).toBe(json.messages.length);
  });
});
