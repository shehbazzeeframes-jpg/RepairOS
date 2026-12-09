import { devices, expect, request as pwRequest, test, type Browser } from '@playwright/test';
import { auditEvents, BASE, signInContext } from './support/stack';
import { call, checkIn, freshShop, ok, phone, type Json, type Shop2 } from './support/sprint2';
import { activateSms, addCustom, items, noQuietHours, sendQuote, setOnlyRate, shot3, waitOutbox } from './support/sprint3';

/**
 * Sprint 3 §2.3 quote approval end to end (QA1–QA4, R8) on the real stack: Send quote by SMS (outbox provider) →
 * the SMS lands in the dev outbox with the approval link → an anonymous phone-sized browser approves/declines →
 * the ticket status follows the quote settings and the timeline shows it.
 */

async function smsShop(label: string): Promise<Shop2> {
  const s = await freshShop('US', label);
  await setOnlyRate(s.owner.ctx, 8875);
  await activateSms(s, '+18885550123');
  await noQuietHours(s.owner.ctx);
  return s;
}

async function smsTicket(s: Shop2, firstName: string) {
  const mobile = phone('US');
  const t = await checkIn(s.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName, lastName: 'Quintana', phones: [{ number: mobile }], email: `${firstName.toLowerCase()}.${Date.now()}@qa.test`, preferredChannel: 'SMS' },
  });
  const c = await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`);
  return { t, e164: c.phones[0].e164 as string };
}

async function phoneContext(browser: Browser) {
  return browser.newContext({ ...devices['iPhone 13'], viewport: { width: 390, height: 844 }, baseURL: BASE, defaultBrowserType: undefined } as never);
}

test('QAP-01 send quote by SMS → outbox has the approval link → customer approves on a phone → In repair + timeline', async ({ page, browser }) => {
  test.setTimeout(150_000);
  const s = await smsShop('QAP1');
  const { t, e164 } = await smsTicket(s, 'Rosa');
  await addCustom(s.owner.ctx, t.id, 'Screen replacement', 12999, 'USD');

  // Staff sends the quote from the Quote panel.
  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  const quote = page.getByRole('region', { name: 'Quote' });
  await quote.getByRole('button', { name: /^Send quote/ }).click();
  const dlg = page.getByRole('dialog');
  await expect(dlg).toBeVisible();
  await expect(dlg.getByText(/Valid until/)).toBeVisible();
  await expect(dlg.getByText('$141.53').first()).toBeVisible(); // 12999 + 1154
  await page.screenshot({ path: shot3('qap-01-send-quote-dialog') });
  await dlg.getByRole('button', { name: /^Send/ }).last().click();
  await expect(dlg).toBeHidden();

  const sms = await waitOutbox((m) => m.channel === 'sms' && m.to === e164, 90_000, `quote SMS to ${e164}`);
  const link = /https?:\/\/[^\s]+\/s\/[A-Za-z0-9_-]{22}[^\s]*/.exec(sms.text)?.[0];
  expect(link, sms.text).toBeTruthy();
  expect(link).toContain('#quote');
  expect(sms.text).toMatch(/Reply STOP to opt out\./); // US first SMS (B29)
  // Ticket moved to "Awaiting approval" (default quoteSentStatusId) with a system status change.
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).status.name).toBe('Awaiting approval');

  // Anonymous phone-sized browser approves.
  const ctx = await phoneContext(browser);
  const ph = await ctx.newPage();
  await ph.goto(link!.replace(/^https?:\/\/[^/]+/, BASE));
  await expect(ph.getByText(/Hi Rosa/)).toBeVisible();
  await expect(ph.getByText('Quintana')).toHaveCount(0);
  await expect(ph.getByText('$141.53').first()).toBeVisible();
  await ph.screenshot({ path: shot3('qap-01-public-quote-390'), fullPage: true });
  await ph.getByRole('button', { name: 'Approve quote' }).click();
  await ph.getByRole('checkbox', { name: /I approve this repair for \$141\.53/ }).check();
  await ph.getByRole('textbox', { name: /Your name/ }).fill('Rosa Q');
  await ph.getByRole('button', { name: /^(Approve|Confirm)/ }).last().click();
  await expect(ph.getByText(/has been told/)).toBeVisible();
  await ph.screenshot({ path: shot3('qap-01-public-approved-390'), fullPage: true });
  await ctx.close();

  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).status.name).toBe('In repair');
  const revs = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/quote/revisions`)).items as Json[];
  expect(revs[0]).toMatchObject({ number: 1, state: 'APPROVED', sentVia: 'SMS' });
  expect(revs[0]!.decision).toMatchObject({ decision: 'APPROVED', channel: 'LINK', via: 'SMS', signerName: 'Rosa Q' });
  expect(revs[0]!.decision.ip).toBeTruthy();
  expect(revs[0]!.decision.userAgent).toMatch(/iPhone|Mobile/);
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  const types = tl.map((e) => e.type);
  for (const k of ['approval_requested', 'approval_decided', 'message_sent', 'status_changed']) expect(types).toContain(k);
  await page.reload();
  await expect(page.getByText(/approved by link/i).first()).toBeVisible();
  await page.screenshot({ path: shot3('qap-01-ticket-after-approval'), fullPage: true });
});

test('QAP-02 decline with a reason: status unchanged by default, "Quote declined" badge, filter', async ({ browser }) => {
  const s = await smsShop('QAP2');
  const { t } = await smsTicket(s, 'Dora');
  await addCustom(s.owner.ctx, t.id, 'Board repair', 25000, 'USD');
  const sent = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  const url = sent.body.approvalUrl as string;
  const ctx = await phoneContext(browser);
  const ph = await ctx.newPage();
  await ph.goto(url.replace(/^https?:\/\/[^/]+/, BASE));
  await ph.getByRole('button', { name: 'Decline' }).first().click();
  await ph.getByRole('textbox', { name: /Why are you declining/ }).fill('Too expensive, will buy a new one');
  await ph.getByRole('button', { name: 'Decline quote' }).click();
  await expect(ph.getByText(/has been told/)).toBeVisible();
  await ctx.close();
  const d = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`);
  expect(d.status.name).toBe('Awaiting approval');
  const it = await items(s.owner.ctx, t.id);
  expect(it.quote.declinedAt).toBeTruthy();
  expect(it.quote.latestRevision.decision).toMatchObject({ decision: 'DECLINED', reason: 'Too expensive, will buy a new one', via: 'COPIED' });
  const list = (await ok(s.owner.ctx, 'GET', '/api/tickets?quote=declined')).items as Json[];
  expect(list.map((x) => x.id)).toEqual([t.id]);
  expect(list[0]!.quoteDeclined).toBe(true);
});

test('QAP-03 superseded revision link shows the latest with a note; old decision → 409; approve twice idempotent; cross-origin → 403', async ({ browser }) => {
  const s = await smsShop('QAP3');
  const { t } = await smsTicket(s, 'Lena');
  await addCustom(s.owner.ctx, t.id, 'Port repair', 6000, 'USD');
  const q1 = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect(q1.status).toBe(201);
  await addCustom(s.owner.ctx, t.id, 'Extra part', 2000, 'USD');
  const q2 = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  expect(q2.status).toBe(201);
  expect(q2.body.revision.number).toBe(2);
  const oldUrl = (q1.body.approvalUrl as string).replace(/^https?:\/\/[^/]+/, BASE);
  expect(oldUrl).toContain('q=1');
  const token = /\/s\/([A-Za-z0-9_-]{22})/.exec(oldUrl)![1]!;

  const ctx = await phoneContext(browser);
  const ph = await ctx.newPage();
  await ph.goto(oldUrl);
  await expect(ph.getByText(/updated your quote|quote 2|latest/i).first()).toBeVisible();
  await expect(ph.getByText('$87.11').first()).toBeVisible(); // 6000 → tax 532.5 → 533; 2000 → 177.5 → 178; total 8711
  await ph.screenshot({ path: shot3('qap-03-superseded-390'), fullPage: true });
  await ctx.close();

  const pub = await pwRequest.newContext({ baseURL: BASE });
  const page1 = await (await pub.get(`/api/public/s/${token}?q=1`)).json();
  expect(page1.quote).toMatchObject({ label: 'Q2', state: 'PENDING', linkedRevisionSuperseded: true });
  const old = await pub.post(`/api/public/s/${token}/quote/${q1.body.revision.id}/decision`, {
    headers: { origin: BASE, 'content-type': 'application/json' },
    data: { decision: 'APPROVED', accept: true },
  });
  expect(old.status()).toBe(409);
  expect((await old.json()).code).toMatch(/QUOTE_REVISION_SUPERSEDED|QUOTE_NOT_PENDING/);
  const csrf = await pub.post(`/api/public/s/${token}/quote/${q2.body.revision.id}/decision`, {
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    data: { decision: 'APPROVED', accept: true },
  });
  expect(csrf.status(), 'cross-origin decision').toBe(403);
  const noTick = await pub.post(`/api/public/s/${token}/quote/${q2.body.revision.id}/decision`, {
    headers: { origin: BASE, 'content-type': 'application/json' },
    data: { decision: 'APPROVED' },
  });
  expect(noTick.status()).toBe(400);
  const a1 = await pub.post(`/api/public/s/${token}/quote/${q2.body.revision.id}/decision`, {
    headers: { origin: BASE, 'content-type': 'application/json' },
    data: { decision: 'APPROVED', accept: true, name: 'Lena' },
  });
  expect(a1.status()).toBe(200);
  const a2 = await pub.post(`/api/public/s/${token}/quote/${q2.body.revision.id}/decision`, {
    headers: { origin: BASE, 'content-type': 'application/json' },
    data: { decision: 'APPROVED', accept: true, name: 'Lena' },
  });
  expect(a2.status()).toBe(200);
  expect((await a2.json()).alreadyDecided).toBe(true);
  const decided = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/quote/revisions`)).items as Json[];
  expect(decided.filter((r) => r.decision).length).toBe(1);
  // A new revision after a decision: the decided one can't be decided again.
  await pub.dispose();
});

test('QAP-04 record a phone approval (QA3): note required, audited, no IP; status moves per settings', async () => {
  const s = await smsShop('QAP4');
  const { t } = await smsTicket(s, 'Pia');
  await addCustom(s.owner.ctx, t.id, 'Battery', 7000, 'USD');
  const v = (await items(s.owner.ctx, t.id)).itemsVersion;
  const short = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/quote/decision`, { itemsVersion: v, decision: 'APPROVED', channel: 'PHONE', note: 'ok' });
  expect(short.status).toBe(400);
  const r = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/quote/decision`, { itemsVersion: v, decision: 'APPROVED', channel: 'PHONE', note: 'Called, said go ahead' });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.revision.decision).toMatchObject({ channel: 'PHONE', ip: null, reason: 'Called, said go ahead' });
  expect(r.body.revision.sentVia).toBe('NONE');
  expect((await auditEvents(s.owner.ctx)).map((e) => e.action)).toContain('quote.decision_recorded');
  // Ticket was in Received (not the "quote sent" status), so the approval doesn't move it (QA2.4).
  expect((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).status.name).toBe('Received');
});
