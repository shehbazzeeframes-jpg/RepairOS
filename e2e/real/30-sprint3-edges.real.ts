import { randomBytes } from 'node:crypto';
import { expect, request as pwRequest, test } from '@playwright/test';
import { apiAs, auditEvents, BASE, createShopApi, signInContext } from './support/stack';
import { call, checkIn, freshShop, ok, phone, setStatus, type Json } from './support/sprint2';
import {
  activateSms,
  addCustom,
  fixture,
  items,
  noQuietHours,
  postTwilio,
  publicApiUrl,
  sendQuote,
  setOnlyRate,
  shot3,
  sql,
  ticketMessages,
  twilioSignature,
} from './support/sprint3';

/** Sprint 3 edge cases and cross-checks not covered by 23–29. */

const tokenOf = (url: string) => /\/s\/([A-Za-z0-9_-]{22})/.exec(url)![1]!;

test('EDGE-01 totals identical on the ticket, receipt print-data and public page (UK inclusive, M1: Subtotal / Total, then "Includes VAT")', async ({ browser }) => {
  const uk = await apiAs('owner.uk@demo.test');
  const t = await checkIn(uk);
  await addCustom(uk, t.id, 'Screen', 12999, 'GBP');
  await addCustom(uk, t.id, 'Battery', 4550, 'GBP', { taxClass: 'GOODS' });
  const it = await items(uk, t.id);
  const sent = await sendQuote(uk, t.id, { copyOnly: true });
  const pd = await ok(uk, 'GET', `/api/tickets/${t.id}/print-data?document=intake_receipt`);
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const page = await (await pub.get(`/api/public/s/${tokenOf(sent.body.approvalUrl)}`)).json();
  await pub.dispose();
  expect(pd.quote.totals.totalMinor).toBe(it.totals.totalMinor);
  expect(page.quote.totals.totalMinor).toBe(it.totals.totalMinor);
  expect(page.quote.totals.taxTotalMinor).toBe(it.totals.taxTotalMinor);
  // 12999 → VAT 2166; 4550 → net 3791.67 → 3792, VAT 758 → total 17549, VAT 2924
  expect(it.totals).toMatchObject({ totalMinor: 17549, taxTotalMinor: 2924, grossSubtotalMinor: 17549 });
  expect(pd.quote.totals.grossSubtotalMinor).toBe(it.totals.grossSubtotalMinor);
  expect(page.quote.totals.grossSubtotalMinor).toBe(it.totals.grossSubtotalMinor);
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, baseURL: BASE });
  const p = await ctx.newPage();
  await p.goto(`/s/${tokenOf(sent.body.approvalUrl)}`);
  const quote = p.locator('#quote');
  await expect(p.getByText('£175.49').first()).toBeVisible();
  await expect(p.getByText(/Includes VAT/i).first()).toBeVisible();
  // Decision M1 (2026-12-09): inclusive shops show Subtotal (gross) / Discount / Total, then "Includes VAT …".
  const totals = quote.getByRole('region', { name: 'Totals' });
  await expect(totals.getByText('Subtotal', { exact: true })).toBeVisible();
  await expect(totals.getByText('£175.49')).toHaveCount(2); // Subtotal and Total (no discount)
  await p.screenshot({ path: shot3('edge-01-uk-public-quote-390'), fullPage: true });
  await ctx.close();
});

test('EDGE-02 expired quote: public page says expired, decision → 409 QUOTE_NOT_PENDING; a new revision clears "declined"', async ({ page }) => {
  const s = await freshShop('US', 'EDGE2');
  const t = await checkIn(s.owner.ctx);
  await addCustom(s.owner.ctx, t.id, 'Fix', 5000, 'USD');
  const q1 = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  const token = tokenOf(q1.body.approvalUrl);
  sql(`UPDATE quote_revisions SET "expiresAt" = now() AT TIME ZONE 'UTC' - interval '1 day' WHERE id='${q1.body.revision.id}'`);
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const pg = await (await pub.get(`/api/public/s/${token}`)).json();
  expect(pg.quote.state).toBe('EXPIRED');
  const d = await pub.post(`/api/public/s/${token}/quote/${q1.body.revision.id}/decision`, { headers: { origin: BASE, 'content-type': 'application/json' }, data: { decision: 'APPROVED', accept: true } });
  expect(d.status()).toBe(409);
  expect((await d.json()).code).toBe('QUOTE_NOT_PENDING');
  await page.goto(`${BASE}/s/${token}`);
  await expect(page.getByText(/expired on/i).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve quote' })).toHaveCount(0);

  // Declined → badge; a new revision clears it.
  const q2 = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect((await pub.post(`/api/public/s/${token}/quote/${q2.body.revision.id}/decision`, { headers: { origin: BASE, 'content-type': 'application/json' }, data: { decision: 'DECLINED', reason: 'no' } })).status()).toBe(200);
  expect((await items(s.owner.ctx, t.id)).quote.declinedAt).toBeTruthy();
  await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect((await items(s.owner.ctx, t.id)).quote.declinedAt).toBeNull();
  await pub.dispose();
});

test('EDGE-03 quote sent while Ready is not moved; approval while not in the quote-sent status leaves status alone', async () => {
  const s = await freshShop('US', 'EDGE3');
  const t = await checkIn(s.owner.ctx);
  await addCustom(s.owner.ctx, t.id, 'Fix', 5000, 'USD');
  await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id);
  const q = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect(q.body.movedToStatusId).toBeNull();
  const pub = await pwRequest.newContext({ baseURL: BASE });
  await pub.post(`/api/public/s/${tokenOf(q.body.approvalUrl)}/quote/${q.body.revision.id}/decision`, { headers: { origin: BASE, 'content-type': 'application/json' }, data: { decision: 'APPROVED', accept: true } });
  await pub.dispose();
  expect((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).status.name).toBe('Ready for pickup');
  // Closed ticket: nothing to approve.
  // Sprint 5: a priced ticket can't be collected before checkout (collect guard); cancel closes it instead.
  const cancelled = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/cancel`, { reason: 'CREATED_BY_MISTAKE', returnedConfirmed: true });
  expect(cancelled.status, JSON.stringify(cancelled.body)).toBeLessThan(300);
  const closedSend = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect(closedSend.status).toBe(409);
  expect(closedSend.body.code).toBe('TICKET_CLOSED');
});

test('EDGE-04 templates: unknown variable / links.approval outside Quote ready → 400 TEMPLATE_INVALID; > 4 segments refused; reset; audit', async () => {
  const s = await freshShop('US', 'EDGE4');
  const list = await ok(s.owner.ctx, 'GET', '/api/notification-templates');
  test.info().annotations.push({ type: 'templates', description: JSON.stringify(list).slice(0, 400) });
  const bad = await call(s.owner.ctx, 'PUT', '/api/notification-templates/general_update/SMS', { body: 'Hi {{customer.lastName}}' });
  expect(bad.status).toBe(400);
  expect(bad.body.code).toBe('TEMPLATE_INVALID');
  const unbalanced = await call(s.owner.ctx, 'PUT', '/api/notification-templates/general_update/SMS', { body: 'Hi {{customer.firstName' });
  expect(unbalanced.body.code).toBe('TEMPLATE_INVALID');
  const appr = await call(s.owner.ctx, 'PUT', '/api/notification-templates/general_update/SMS', { body: 'Approve: {{links.approval}}' });
  expect(appr.body.code).toBe('TEMPLATE_INVALID');
  const okQuote = await call(s.owner.ctx, 'PUT', '/api/notification-templates/quote_ready/SMS', { body: 'Hi {{customer.firstName}}, approve here: {{links.approval}}' });
  expect(okQuote.status, JSON.stringify(okQuote.body)).toBe(200);
  const long = await call(s.owner.ctx, 'PUT', '/api/notification-templates/general_update/SMS', { body: 'A'.repeat(620) });
  expect(long.status).toBe(400);
  expect(long.body.code).toBe('MESSAGE_TOO_LONG');
  const uni = await ok(s.owner.ctx, 'POST', '/api/notification-templates/preview', { body: 'Hi “there” 😀 {{customer.firstName}}', channel: 'SMS' });
  expect(uni.sms.encoding).toBe('UCS2');
  const gsm = await ok(s.owner.ctx, 'POST', '/api/notification-templates/preview', { body: 'A'.repeat(161), channel: 'SMS' });
  expect(gsm.sms).toMatchObject({ encoding: 'GSM7', segments: 2 });
  const ext = await ok(s.owner.ctx, 'POST', '/api/notification-templates/preview', { body: '€'.repeat(80) + 'A', channel: 'SMS' });
  expect(ext.sms.segments, 'GSM extended chars count 2').toBe(2);
  const reset = await call(s.owner.ctx, 'POST', '/api/notification-templates/quote_ready/SMS/reset');
  expect(reset.status).toBe(200);
  expect((await auditEvents(s.owner.ctx)).map((e) => e.action)).toContain('notification_template.updated');
});

test('EDGE-05 START re-enables SMS (service only); inbound reply lands on the ticket with a "New reply" flag; unknown sender → unmatched', async () => {
  const s = await freshShop('US', 'EDGE5');
  const acc = await activateSms(s, '+18885550177');
  await noQuietHours(s.owner.ctx);
  const t = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Rita', phones: [{ number: phone('US') }], preferredChannel: 'SMS' } });
  const c = await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`);
  const from = c.phones[0].e164 as string;
  const url = `${publicApiUrl()}/api/webhooks/twilio/${acc.webhookKey}/inbound`;
  const send = async (Body: string, From = from) => {
    const p = { AccountSid: acc.accountSid, MessageSid: `SM${randomBytes(16).toString('hex')}`, From, To: '+18885550177', Body, NumMedia: '0', SmsStatus: 'received' };
    return postTwilio(acc.webhookKey, 'inbound', p, twilioSignature(acc.authToken, url, p));
  };
  expect((await send('STOP')).status).toBe(200);
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`)).serviceOptOutSms).toBe(true);
  expect((await send('start')).status).toBe(200);
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`)).serviceOptOutSms).toBe(false);
  const ev = (await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}/consents`)).items as Json[];
  expect(ev.some((e) => e.purpose === 'SERVICE' && e.state === 'GRANTED' && e.source === 'INBOUND_KEYWORD')).toBe(true);
  expect(ev.filter((e) => e.purpose === 'MARKETING' && e.state === 'GRANTED').length, 'marketing is not re-granted').toBe(0);
  expect((await send('Yes go ahead please')).status).toBe(200);
  await expect.poll(async () => (await ticketMessages(s.owner.ctx, t.id)).some((m) => m.direction === 'INBOUND' && /go ahead/.test(m.body ?? ''))).toBe(true);
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  expect(tl.map((e) => e.type)).toContain('message_received');
  // The quote is NOT approved by an SMS "yes".
  expect((await items(s.owner.ctx, t.id)).quote.latestRevision).toBeNull();
  expect((await send('Who is this?', '+12125559876')).status).toBe(200);
  const um = await ok(s.owner.ctx, 'GET', '/api/messages/unmatched');
  expect(JSON.stringify(um)).toContain('Who is this?');
});

test('EDGE-06 US first SMS gets "Reply STOP to opt out." once; international mobile is never texted (B26)', async () => {
  const s = await freshShop('US', 'EDGE6');
  await activateSms(s, '+18885550166');
  await noQuietHours(s.owner.ctx);
  const t = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Una', phones: [{ number: phone('US') }], preferredChannel: 'SMS' } });
  const m1 = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { customBody: 'First message', channel: 'SMS', sendAt: 'now' });
  const m2 = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { customBody: 'Second message', channel: 'SMS', sendAt: 'now' });
  expect(m1.status).toBe(201);
  expect(m2.status).toBe(201);
  await expect.poll(async () => (await ticketMessages(s.owner.ctx, t.id)).filter((m) => m.trigger === 'MANUAL' && m.status === 'SENT').length, { timeout: 30_000 }).toBe(2);
  const msgs = (await ticketMessages(s.owner.ctx, t.id)).filter((m) => m.trigger === 'MANUAL');
  const stops = msgs.filter((m) => /Reply STOP to opt out\./.test(m.body));
  test.info().annotations.push({ type: 'bodies', description: msgs.map((m) => m.body).join(' || ') });
  expect(stops.length).toBe(1);
  // A UK mobile on a US shop: SMS excluded.
  const intl = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Ian', phones: [{ number: '+44 7400 900123' }], email: `ian.${Date.now()}@qa.test`, preferredChannel: 'SMS' } });
  const comp = await ok(s.owner.ctx, 'GET', `/api/tickets/${intl.id}/messages/compose`);
  expect((comp.channels as Json[]).map((c) => c.channel)).not.toContain('SMS');
  expect((comp.excluded as Json[]).find((e) => e.channel === 'SMS')).toBeTruthy();
});

test('EDGE-07 PK receipt prints NTN and STRN; PKR amounts in whole rupees on the receipt', async ({ page }) => {
  const pk = await freshShop('PK', 'EDGE7');
  const ps = await ok(pk.owner.ctx, 'GET', '/api/shop/print-settings');
  const upd = await call(pk.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: ps.version, ntn: '1234567-8', strn: '1234567890123' });
  expect(upd.status, JSON.stringify(upd.body)).toBe(200);
  const badVat = await call(pk.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: upd.body.version, vatNumber: 'GB123456789' });
  expect(badVat.status).toBe(400);
  const t = await checkIn(pk.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Bilal', phones: [{ number: phone('PK') }] } });
  await addCustom(pk.owner.ctx, t.id, 'Screen', 499900, 'PKR');
  await signInContext(page, pk.owner.email);
  await page.addInitScript(() => {
    window.print = () => undefined;
  });
  await page.goto(`/print/tickets/${t.id}/intake_receipt?format=A4`);
  const frame = page.locator('iframe[title$="preview"]');
  await expect.poll(async () => ((await frame.getAttribute('srcdoc')) ?? '').length, { timeout: 20_000 }).toBeGreaterThan(500);
  const html = (await frame.getAttribute('srcdoc'))!;
  expect(html).toContain('@page{size:A4;margin:0}');
  expect(html).toMatch(/NTN 1234567-?8/);
  expect(html).toMatch(/STRN 1234567890123/);
  expect(html).not.toMatch(/Rs\.?\s?[\d,]+\.\d\d/);
});

test('EDGE-08 stale tab: photo upload and line add with the old X-Shop-Id → 409 ACTIVE_SHOP_CHANGED, nothing stored; decisions limited to 5/min per token', async () => {
  const a = await freshShop('US', 'EDGE8');
  const t = await checkIn(a.owner.ctx);
  await addCustom(a.owner.ctx, t.id, 'Fix', 1000, 'USD');
  const before = sql(`SELECT count(*) FROM attachments WHERE "ticketId"='${t.id}'`);
  await createShopApi(a.owner.ctx, `QA EDGE8 B ${Date.now().toString(36)}`, 'GB'); // becomes the active shop
  const up = await a.owner.ctx.post(`/api/tickets/${t.id}/attachments`, {
    headers: { origin: BASE, 'X-Shop-Id': a.shop.id },
    multipart: { file: { name: 'p.png', mimeType: 'image/png', buffer: fixture('small.png') } },
  });
  expect(up.status()).toBe(409);
  expect((await up.json()).code).toBe('ACTIVE_SHOP_CHANGED');
  expect(sql(`SELECT count(*) FROM attachments WHERE "ticketId"='${t.id}'`)).toBe(before);
  const line = await call(
    a.owner.ctx,
    'POST',
    `/api/tickets/${t.id}/items`,
    { itemsVersion: 1, item: { kind: 'CUSTOM', description: 'x', unitPrice: { amountMinor: 100, currency: 'USD' } } },
    { 'X-Shop-Id': a.shop.id },
  );
  expect(line.status).toBe(409);
  expect(line.body.code).toBe('ACTIVE_SHOP_CHANGED');

  // Decision rate limit (SEC2.2: 5/min per token).
  await ok(a.owner.ctx, 'POST', '/api/me/active-shop', { shopId: a.shop.id });
  const q = await sendQuote(a.owner.ctx, t.id, { copyOnly: true });
  const token = tokenOf(q.body.approvalUrl);
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const codes: number[] = [];
  for (let i = 0; i < 7; i++) {
    const r = await pub.post(`/api/public/s/${token}/quote/${q.body.revision.id}/decision`, {
      headers: { origin: BASE, 'content-type': 'application/json' },
      data: { decision: 'APPROVED', accept: true },
    });
    codes.push(r.status());
  }
  await pub.dispose();
  test.info().annotations.push({ type: 'decision statuses', description: codes.join(',') });
  expect(codes.slice(0, 5).every((c) => c === 200)).toBe(true);
  expect(codes.at(-1)).toBe(429);
});
