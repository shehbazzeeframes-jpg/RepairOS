import { randomBytes } from 'node:crypto';
import { expect, request as pwRequest, test } from '@playwright/test';
import { apiAs, BASE, signInContext } from './support/stack';
import { call, checkIn, freshShop, ok, phone, setStatus, type Json, type Shop2 } from './support/sprint2';
import {
  activateSms,
  graceSeconds,
  noQuietHours,
  outbox,
  patchMessaging,
  postTwilio,
  publicApiUrl,
  shot3,
  sql,
  ticketMessages,
  twilioSignature,
  waitMessage,
  waitOutbox,
} from './support/sprint3';

/**
 * Sprint 3 §6 notifications on the real stack (worker + scheduler + outbox providers). The grace delay is
 * NOTIFICATION_GRACE_SECONDS (the QA how-to runs the stack with 5 s; product default 60 s) and the scheduler ticks
 * every 15 s, so tests poll for grace + two ticks; NT-01 runs several scenarios against one wait.
 */
const GRACE_MS = graceSeconds() * 1000;

const PASS = 'Password123!';
void PASS;

async function usSmsShop(label: string) {
  const s = await freshShop('US', label);
  const acc = await activateSms(s, '+18885550199');
  await noQuietHours(s.owner.ctx);
  return { s, acc };
}

async function smsCustomerTicket(s: Shop2, firstName: string, extra: Json = {}) {
  const t = await checkIn(s.owner.ctx, {
    newCustomer: {
      kind: 'PERSON',
      firstName,
      lastName: 'Notify',
      phones: [{ number: phone('US') }],
      email: `${firstName.toLowerCase()}.${randomBytes(3).toString('hex')}@qa.test`,
      preferredChannel: 'SMS',
      ...extra,
    },
  });
  const c = await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`);
  return { t, c, e164: c.phones[0].e164 as string, email: c.email as string };
}

function nyHHMM(offsetMin: number): string {
  const d = new Date(Date.now() + offsetMin * 60_000);
  const s = new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).format(d);
  return s.replace(/^24/, '00');
}

test('NT-01 automatic updates: grace delay send to the preferred channel, quick revert skipped, quiet hours scheduled, STOP opts out (signed webhook) and the next update skips SMS, PK click-to-chat', async () => {
  test.setTimeout(240_000);
  // A: normal; B: revert inside the delay; C: replies STOP first.
  const { s, acc } = await usSmsShop('NT1');
  const A = await smsCustomerTicket(s, 'Anna');
  const B = await smsCustomerTicket(s, 'Bert');
  const C = await smsCustomerTicket(s, 'Cara');

  // C replies STOP through a correctly signed Twilio inbound webhook.
  const url = `${publicApiUrl()}/api/webhooks/twilio/${acc.webhookKey}/inbound`;
  const stop = { AccountSid: acc.accountSid, MessageSid: `SM${randomBytes(16).toString('hex')}`, From: C.e164, To: '+18885550199', Body: ' stop ', NumMedia: '0', SmsStatus: 'received' };
  const unsigned = await postTwilio(acc.webhookKey, 'inbound', stop, null);
  expect(unsigned.status, 'unsigned webhook').toBe(403);
  const badSig = await postTwilio(acc.webhookKey, 'inbound', stop, twilioSignature('wrong-token', url, stop));
  expect(badSig.status, 'wrong signature').toBe(403);
  const unknownKey = await postTwilio('A'.repeat(22), 'inbound', stop, twilioSignature(acc.authToken, url, stop));
  expect(unknownKey.status).toBe(404);
  const signed = await postTwilio(acc.webhookKey, 'inbound', stop, twilioSignature(acc.authToken, url, stop));
  expect(signed.status, signed.text).toBe(200);
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/customers/${C.c.id}`)).serviceOptOutSms).toBe(true);
  const consents = (await ok(s.owner.ctx, 'GET', `/api/customers/${C.c.id}/consents`)).items as Json[];
  expect(consents.some((e) => e.purpose === 'SERVICE' && e.state === 'WITHDRAWN' && e.source === 'INBOUND_KEYWORD')).toBe(true);
  expect(consents.some((e) => e.purpose === 'MARKETING' && e.state === 'WITHDRAWN' && e.source === 'INBOUND_KEYWORD')).toBe(true);
  // Replay of the same webhook is idempotent (no extra consent events).
  await postTwilio(acc.webhookKey, 'inbound', stop, twilioSignature(acc.authToken, url, stop));
  expect(((await ok(s.owner.ctx, 'GET', `/api/customers/${C.c.id}/consents`)).items as Json[]).length).toBe(consents.length);
  // HELP → auto-reply.
  const help = { ...stop, MessageSid: `SM${randomBytes(16).toString('hex')}`, From: A.e164, Body: 'HELP' };
  expect((await postTwilio(acc.webhookKey, 'inbound', help, twilioSignature(acc.authToken, url, help))).status).toBe(200);

  // Quiet-hours shop: quiet hours cover now.
  const q = await freshShop('US', 'NT1q');
  await activateSms(q, '+18885550198');
  const quietEnd = nyHHMM(120);
  await patchMessaging(q.owner.ctx, { quietHoursEnabled: true, quietStart: nyHHMM(-60), quietEnd });
  const Q = await smsCustomerTicket(q, 'Quinn');

  // PK shop: WhatsApp click-to-chat + email, no SMS.
  const pk = await freshShop('PK', 'NT1pk');
  const P = await checkIn(pk.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Imran', lastName: 'Notify', phones: [{ number: phone('PK'), isWhatsapp: true }], email: `imran.${randomBytes(3).toString('hex')}@qa.test` },
  });

  const ready = s.statuses['Ready for pickup'].id;
  expect((await setStatus(s.owner.ctx, A.t.id, ready)).status).toBe(200);
  expect((await setStatus(s.owner.ctx, B.t.id, ready)).status).toBe(200);
  expect((await setStatus(s.owner.ctx, C.t.id, ready)).status).toBe(200);
  expect((await setStatus(q.owner.ctx, Q.t.id, q.statuses['Ready for pickup'].id)).status).toBe(200);
  expect((await setStatus(pk.owner.ctx, P.id, pk.statuses['Ready for pickup'].id)).status).toBe(200);
  // B: mis-click, back to Received within the delay.
  expect((await setStatus(s.owner.ctx, B.t.id, s.statuses['Received'].id)).status).toBe(200);
  // The worker plans the message from the status_changed event on its next tick (≤ 15 s).
  const plannedA = await waitMessage(s.owner.ctx, A.t.id, (m) => m.templateName === 'Ready for pickup', 35_000, 'A planned (planned by the scheduler tick from the status event)');
  // With a short grace delay the message may already be out by the time it is listed; with 60 s it is still planned.
  if (GRACE_MS >= 30_000) expect(plannedA.status, 'planned during the grace delay').toBe('PLANNED');

  // A → SMS goes out after the delay to the preferred channel.
  const sentA = await waitMessage(s.owner.ctx, A.t.id, (m) => m.templateName === 'Ready for pickup' && ['SENT', 'DELIVERED', 'QUEUED'].includes(m.status), GRACE_MS + 50_000, 'A ready SMS');
  expect(sentA.channel).toBe('SMS');
  const smsA = await waitOutbox((m) => m.channel === 'sms' && m.to === A.e164 && /ready/i.test(m.text), 30_000, 'A ready SMS in outbox');
  expect(smsA.text).toMatch(/\/s\/[A-Za-z0-9_-]{22}/);
  const sentAt = Date.parse(sentA.sentAt ?? sentA.createdAt);
  expect(sentAt - Date.parse(plannedA.createdAt), 'not before the grace delay').toBeGreaterThanOrEqual(GRACE_MS - 1_000);

  // B → skipped, nothing in the outbox for the Ready template.
  const bMsgs = await ticketMessages(s.owner.ctx, B.t.id);
  const bReady = bMsgs.find((m) => m.templateName === 'Ready for pickup');
  expect(bReady).toMatchObject({ status: 'SKIPPED', skipReason: 'STATUS_CHANGED' });
  expect((await outbox()).some((m) => m.to === B.e164 && /ready/i.test(m.text))).toBe(false);

  // C → opted out of SMS: the update goes by email (fallback), never SMS.
  const cMsg = await waitMessage(s.owner.ctx, C.t.id, (m) => m.templateName === 'Ready for pickup' && m.status !== 'PLANNED', 60_000, 'C ready message');
  expect(cMsg.channel, JSON.stringify(cMsg)).toBe('EMAIL');
  expect((await outbox()).some((m) => m.channel === 'sms' && m.to === C.e164 && /ready/i.test(m.text))).toBe(false);

  // HELP auto-reply went out by SMS.
  expect((await outbox()).some((m) => m.channel === 'sms' && m.to === A.e164 && /Reply STOP to opt out/.test(m.text) && /repair updates/i.test(m.text))).toBe(true);

  // Quiet hours → SCHEDULED for the end of quiet hours.
  const qMsg = await waitMessage(q.owner.ctx, Q.t.id, (m) => m.templateName === 'Ready for pickup' && m.status !== 'PLANNED', 60_000, 'Q scheduled');
  expect(qMsg.status).toBe('SCHEDULED');
  const end = new Date(qMsg.scheduledFor);
  expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false }).format(end)).toBe(quietEnd);
  expect((await outbox()).some((m) => m.to === Q.c.phones[0].e164 && /ready/i.test(m.text))).toBe(false);

  // PK → WhatsApp click-to-chat task (TO_SEND with a wa.me link), no SMS.
  const pMsg = await waitMessage(pk.owner.ctx, P.id, (m) => m.templateName === 'Ready for pickup' && m.status !== 'PLANNED', 60_000, 'PK to-send');
  expect(pMsg).toMatchObject({ channel: 'WHATSAPP', status: 'TO_SEND' });
  expect(pMsg.manualSendUrl).toMatch(/^https:\/\/wa\.me\/92\d+\?text=/);
  const toSend = (await ok(pk.owner.ctx, 'GET', '/api/messages/to-send')).items as Json[];
  expect(toSend.map((m) => m.id ?? m.message?.id)).toContain(pMsg.id);
  const marked = await call(pk.owner.ctx, 'POST', `/api/messages/${pMsg.id}/mark-sent`, {});
  expect(marked.status).toBeLessThan(300);
  const after = (await ticketMessages(pk.owner.ctx, P.id)).find((m) => m.id === pMsg.id)!;
  expect(after.status).toBe('SENT_MANUALLY');
});

test('NT-02 Send update manually: compose shows SMS segments; custom message sends now; UI dialog', async ({ page }) => {
  const { s } = await usSmsShop('NT2');
  const A = await smsCustomerTicket(s, 'Mona');
  const comp = await ok(s.owner.ctx, 'GET', `/api/tickets/${A.t.id}/messages/compose`);
  expect(comp.defaultChannel).toBe('SMS');
  expect(comp.preview.sms).toMatchObject({ encoding: expect.any(String) });
  expect(comp.preview.sms.segments).toBeGreaterThanOrEqual(1);
  const long = 'Your repair is going well. '.repeat(7).trim(); // 188 GSM-7 chars → 2 segments
  const sent = await call(s.owner.ctx, 'POST', `/api/tickets/${A.t.id}/messages`, { customBody: long, channel: 'SMS', sendAt: 'now' });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  expect(sent.body.segments).toBeGreaterThanOrEqual(2);
  await waitOutbox((m) => m.channel === 'sms' && m.to === A.e164 && m.text.includes('going well'), 40_000, 'manual SMS');
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${A.t.id}/timeline`)).items as Json[];
  expect(tl.map((e) => e.type)).toContain('message_sent');
  const tooLong = await call(s.owner.ctx, 'POST', `/api/tickets/${A.t.id}/messages`, { customBody: 'x'.repeat(641), channel: 'SMS' });
  expect(tooLong.status).toBe(400);

  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${A.t.id}`);
  await page.getByRole('button', { name: 'Send update' }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText(/1 SMS/).first()).toBeVisible();
  await expect(dlg.getByText(/GSM-7/).first()).toBeVisible();
  await page.screenshot({ path: shot3('nt-02-send-update') });
});

test('NT-03 PK shop: no SMS (request → 409, SMS excluded with a reason), WhatsApp click-to-chat and email offered', async () => {
  const pk = await freshShop('PK', 'NT3');
  const req = await call(pk.owner.ctx, 'POST', '/api/shop/messaging-accounts/request', {
    channel: 'SMS',
    businessDetails: { legalName: 'X', contactName: 'Y', contactEmail: pk.owner.email },
  });
  expect(req.status).toBe(409);
  expect(req.body.code).toBe('CHANNEL_NOT_AVAILABLE');
  expect((await ok(pk.owner.ctx, 'GET', '/api/shop/messaging-accounts')).smsOffered).toBe(false);
  expect((await ok(pk.owner.ctx, 'GET', '/api/shop/messaging-settings')).whatsappMode).toBe('CLICK_TO_CHAT');
  const t = await checkIn(pk.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Sana', phones: [{ number: phone('PK'), isWhatsapp: true }], email: `sana.${Date.now()}@qa.test`, preferredChannel: 'SMS' },
  });
  const comp = await ok(pk.owner.ctx, 'GET', `/api/tickets/${t.id}/messages/compose`);
  const usable = (comp.channels as Json[]).map((c) => c.channel);
  expect(usable[0]).toBe('WHATSAPP');
  expect(usable).toContain('EMAIL');
  expect(usable).not.toContain('SMS');
  expect((comp.channels as Json[]).find((c) => c.channel === 'WHATSAPP')!.delivery).toBe('MANUAL');
  const sms = await call(pk.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { templateKey: 'general_update', channel: 'SMS' });
  expect(sms.status).toBe(409);
  const wa = await call(pk.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { customBody: 'Aap ka phone tayyar hai', channel: 'WHATSAPP' });
  expect(wa.status, JSON.stringify(wa.body)).toBe(201);
  expect(wa.body).toMatchObject({ status: 'TO_SEND' });
  expect(wa.body.manualSendUrl).toMatch(/^https:\/\/wa\.me\/92/);
});

test('NT-04 SMS quota counts segments; at 100% manual SMS allowed up to the overflow, then 409 SMS_QUOTA_EXCEEDED', async () => {
  const { s } = await usSmsShop('NT4');
  sql(`UPDATE shop_messaging_settings SET "smsMonthlyAllowance"=3, "smsOverflowAllowance"=2 WHERE "shopId"='${s.shop.id}'`);
  const A = await smsCustomerTicket(s, 'Quota');
  const two = 'Segment test message for quota counting. '.repeat(4).trim(); // > 160 → 2 segments
  const r1 = await call(s.owner.ctx, 'POST', `/api/tickets/${A.t.id}/messages`, { customBody: two, channel: 'SMS', sendAt: 'now' });
  expect(r1.status, JSON.stringify(r1.body)).toBe(201);
  const segs1 = r1.body.segments as number;
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', '/api/shop/sms-usage')).used, { timeout: 40_000 }).toBeGreaterThanOrEqual(segs1);
  const usage1 = await ok(s.owner.ctx, 'GET', '/api/shop/sms-usage');
  expect(usage1.allowance).toBe(3);
  const r2 = await call(s.owner.ctx, 'POST', `/api/tickets/${A.t.id}/messages`, { customBody: two, channel: 'SMS', sendAt: 'now' });
  expect(r2.status).toBe(201);
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', '/api/shop/sms-usage')).used + ((await ok(s.owner.ctx, 'GET', '/api/shop/sms-usage')).overflowUsed ?? 0), { timeout: 40_000 }).toBeGreaterThanOrEqual(4);
  const comp = await ok(s.owner.ctx, 'GET', `/api/tickets/${A.t.id}/messages/compose`);
  test.info().annotations.push({ type: 'quota', description: JSON.stringify(comp.smsQuota) });
  expect(comp.smsQuota.level).not.toBe('OK');
  const r3 = await call(s.owner.ctx, 'POST', `/api/tickets/${A.t.id}/messages`, { customBody: two, channel: 'SMS', sendAt: 'now' });
  expect(r3.status, JSON.stringify(r3.body)).toBe(409);
  expect(r3.body.code).toBe('SMS_QUOTA_EXCEEDED');
});

test('NT-05 email unsubscribe link (List-Unsubscribe one-click POST) sets the email opt-out', async ({ page }) => {
  const s = await freshShop('US', 'NT5');
  await noQuietHours(s.owner.ctx);
  const email = `eve.${randomBytes(3).toString('hex')}@qa.test`;
  const t = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Eve', email, phones: [], preferredChannel: 'EMAIL' } });
  const r = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { templateKey: 'general_update', channel: 'EMAIL', sendAt: 'now' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const mail = await waitOutbox((m) => m.channel === 'email' && m.to === email, 40_000, 'update email');
  const unsub = /https?:\/\/[^\s"<>]+\/u\/[A-Za-z0-9_-]{22}/.exec(mail.text + mail.html)?.[0];
  expect(unsub, mail.text).toBeTruthy();
  expect(mail.text + mail.html).toMatch(/Stop repair updates by email/i);
  // The page shows a confirm button (GET never opts out); clicking it POSTs.
  await page.goto(unsub!.replace(/^https?:\/\/[^/]+/, BASE));
  expect((await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`)).serviceOptOutEmail).toBe(false);
  await page.getByRole('button', { name: /Stop|Unsubscribe/i }).first().click();
  await expect(page.getByText(/won.t get|stopped|unsubscribed/i).first()).toBeVisible();
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`)).serviceOptOutEmail).toBe(true);
  // One-click RFC 8058 POST on the API link is accepted too (idempotent).
  const token = unsub!.split('/u/')[1]!;
  const api = await pwRequest.newContext({ baseURL: BASE });
  const one = await api.post(`/api/public/unsubscribe/${token}`, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, data: 'List-Unsubscribe=One-Click' });
  expect(one.status()).toBeLessThan(300);
  await api.dispose();
  const again = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { templateKey: 'general_update', channel: 'EMAIL' });
  expect(again.status).toBe(409);
  void apiAs;
});
