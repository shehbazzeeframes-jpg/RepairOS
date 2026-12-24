import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, request as pwRequest, test } from '@playwright/test';
import { apiAs, BASE, signInContext } from './support/stack';
import { call, checkIn, freshShop, member, ok, phone, setStatus, type Json } from './support/sprint2';
import { addCustom, createProduct, createService, items, jpeg, price, sendQuote, shot3, sql, stage, fixture, uploadPhoto } from './support/sprint3';

/**
 * Sprint 3 §6.10 public status page (PS1/PS2, SEC1, SEC2), §3 PH6 export ZIP / erase, permissions per role for the new
 * screens, and tenant isolation of every new endpoint, on the real stack.
 */

const tokenOf = (url: string) => /\/s\/([A-Za-z0-9_-]{22})/.exec(url)![1]!;

async function publicTicket(label: string) {
  const s = await freshShop('US', label);
  const t = await checkIn(s.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Petra', lastName: 'Secretlastname', phones: [{ number: phone('US') }], email: `petra.${Date.now()}@qa.test` },
    newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13', imei: '356938035643809', passcode: { lockType: 'PIN', value: '864209' } },
  });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/notes`, { body: 'INTERNAL-NOTE-do-not-show', visibility: 'INTERNAL' });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/notes`, { body: 'We ordered your screen', visibility: 'CUSTOMER' });
  const internal = await uploadPhoto(s.owner.ctx, t.id, jpeg(), { caption: 'INTERNAL-PHOTO-caption' });
  expect(internal.status).toBe(201);
  const link = await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/public-link/copy`);
  return { s, t, url: link.url as string, token: tokenOf(link.url) };
}

test('PS-01 public page shows first name, status, customer notes; never last name, phone, email, IMEI, passcode, internal notes/photos or other customers', async ({ browser }) => {
  const { s, t, token } = await publicTicket('PS1');
  const other = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Othercustomer', phones: [{ number: phone('US') }] } });
  void other;
  const c = await ok(s.owner.ctx, 'GET', `/api/customers/${t.customer.id}`);
  const forbidden = ['Secretlastname', c.phones[0].e164, c.phones[0].e164.slice(2), c.email, '356938035643809', '864209', 'INTERNAL-NOTE-do-not-show', 'INTERNAL-PHOTO-caption', 'Othercustomer', s.shop.id, t.customer.id];
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const api = await pub.get(`/api/public/s/${token}`);
  expect(api.status()).toBe(200);
  const body = await api.text();
  for (const f of forbidden) expect(body, `API must not contain ${f}`).not.toContain(f);
  const json = JSON.parse(body);
  expect(json.greetingName).toBe('Petra');
  expect(json.notes.map((n: Json) => n.body)).toEqual(['We ordered your screen']);
  expect(json.photos).toEqual([]);
  // Headers on the API and the page (SEC1.5).
  for (const res of [api, await pub.get(`/s/${token}`)]) {
    const h = res.headers();
    expect(h['cache-control'], res.url()).toMatch(/no-store/);
    expect(h['referrer-policy']).toBe('no-referrer');
    expect(h['x-robots-tag']).toMatch(/noindex/);
  }
  await pub.dispose();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, baseURL: BASE });
  const page = await ctx.newPage();
  await page.goto(`/s/${token}`);
  await expect(page.getByText(/Hi Petra/)).toBeVisible();
  await expect(page.getByText('We ordered your screen')).toBeVisible();
  const html = await page.content();
  for (const f of forbidden) expect(html, `page must not contain ${f}`).not.toContain(f);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
  await page.screenshot({ path: shot3('ps-01-public-page-390'), fullPage: true });
  await ctx.close();
  // No token in the API log (SEC1.6).
  const log = readFileSync(`${process.env.REAL_API_LOG ?? '/dev/null'}`, 'utf8');
  if (process.env.REAL_API_LOG) expect(log).not.toContain(token);
});

test('PS-02 rate limits: 30/min per token → 429 with Retry-After; 20 invalid tokens per IP → 429', async () => {
  const { token } = await publicTicket('PS2');
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const statuses: number[] = [];
  let retryAfter: string | undefined;
  for (let i = 0; i < 32; i++) {
    const r = await pub.get(`/api/public/s/${token}`, { headers: { 'x-forwarded-for': `198.51.100.${(i % 200) + 1}` } });
    statuses.push(r.status());
    if (r.status() === 429) retryAfter = r.headers()['retry-after'];
  }
  test.info().annotations.push({ type: 'statuses', description: statuses.join(',') });
  expect(statuses.slice(0, 30).every((x) => x === 200)).toBe(true);
  expect(statuses.at(-1)).toBe(429);
  expect(Number(retryAfter)).toBeGreaterThan(0);
  // Enumeration guard: one IP, 21 random tokens.
  const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
  const bad: number[] = [];
  for (let i = 0; i < 22; i++) {
    const fake = Buffer.from(`${Date.now()}-${i}-qa-enum`).toString('base64url').slice(0, 22).padEnd(22, 'A');
    bad.push((await pub.get(`/api/public/s/${fake}`, { headers: { 'x-forwarded-for': ip } })).status());
  }
  test.info().annotations.push({ type: 'invalid', description: bad.join(',') });
  expect(bad.slice(0, 20).every((x) => x === 404)).toBe(true);
  expect(bad.at(-1)).toBe(429);
  await pub.dispose();
});

test('PS-03 reset link (customers.manage) invalidates the old link; technician cannot reset; closed > 30 days → expired', async ({ page }) => {
  const { s, t, token } = await publicTicket('PS3');
  const tech = await member(s, 'TECHNICIAN');
  const fd = await member(s, 'FRONT_DESK');
  expect((await call(tech.ctx, 'POST', `/api/tickets/${t.id}/public-link/reset`)).status).toBe(403);
  expect((await call(fd.ctx, 'POST', `/api/tickets/${t.id}/public-link/reset`)).status).toBeLessThan(300);
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const old = await pub.get(`/api/public/s/${token}`);
  expect(old.status()).toBe(404);
  expect((await old.json()).code).toBe('PUBLIC_LINK_NOT_FOUND');
  await page.goto(`${BASE}/s/${token}`);
  await expect(page.getByText(/no longer valid/i)).toBeVisible();
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  expect(tl.map((e) => e.type)).toContain('public_link_revoked');
  const fresh = await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/public-link/copy`);
  const tok2 = tokenOf(fresh.url);
  expect(tok2).not.toBe(token);

  // Close, then age the close by 31 days.
  await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id);
  await setStatus(s.owner.ctx, t.id, s.statuses['Collected'].id);
  const closed = await (await pub.get(`/api/public/s/${tok2}`)).json();
  expect(closed.ticket.closed.step).toBe('COLLECTED');
  expect(closed.linkExpiresAt).toBeTruthy();
  sql(`UPDATE tickets SET "closedAt" = now() AT TIME ZONE 'UTC' - interval '31 days' WHERE id='${t.id}'`);
  const exp = await pub.get(`/api/public/s/${tok2}`);
  expect(exp.status()).toBe(404);
  await page.goto(`${BASE}/s/${tok2}`);
  await expect(page.getByText(/expired|no longer valid/i).first()).toBeVisible();
  await page.screenshot({ path: shot3('ps-03-expired-link'), fullPage: true });
  await pub.dispose();
});

test('EX-01 export ZIP has customer.json, photos, signatures, messages; erase deletes signatures + flagged photos, revokes the link, redacts messages', async () => {
  test.setTimeout(120_000);
  const s = await freshShop('US', 'EX1');
  const terms = await ok(s.owner.ctx, 'GET', '/api/shop/terms');
  const sig = await stage(s.owner.ctx, 'SIGNATURE', { name: 's.png', mimeType: 'image/png', buffer: fixture('signature.png') });
  const t = await checkIn(s.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Xena', lastName: 'Export', phones: [], email: `xena.${Date.now()}@qa.test`, preferredChannel: 'EMAIL' },
    intakeSignature: { stagedId: sig.body.stagedId, termsVersionId: terms.id, signerName: 'Xena Export' },
  });
  const face = await uploadPhoto(s.owner.ctx, t.id, jpeg(), { containsPersonalData: 'true', caption: 'Face' });
  const device = await uploadPhoto(s.owner.ctx, t.id, jpeg(), { caption: 'Back cover' });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { customBody: 'Your phone is ready, Xena', channel: 'EMAIL', sendAt: 'now' });
  await addCustom(s.owner.ctx, t.id, 'Fix', 1000, 'USD');
  const sent = await sendQuote(s.owner.ctx, t.id, { copyOnly: true });
  const token = tokenOf(sent.body.approvalUrl);
  const pub = await pwRequest.newContext({ baseURL: BASE });
  expect((await pub.post(`/api/public/s/${token}/quote/${sent.body.revision.id}/decision`, { headers: { origin: BASE, 'content-type': 'application/json' }, data: { decision: 'APPROVED', accept: true } })).status()).toBe(200);

  const res = await s.owner.ctx.get(`/api/customers/${t.customer.id}/export`);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toMatch(/zip/);
  const dir = new URL('../test-results/ex-01/', import.meta.url).pathname;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}export.zip`, await res.body());
  const listing = execFileSync('unzip', ['-l', `${dir}export.zip`], { encoding: 'utf8' });
  test.info().annotations.push({ type: 'zip', description: listing });
  expect(listing).toContain('customer.json');
  const files = listing.split('\n').filter((l) => /files\//.test(l));
  expect(files.length, 'two photos + one signature').toBe(3);
  const json = JSON.parse(execFileSync('unzip', ['-p', `${dir}export.zip`, 'customer.json'], { encoding: 'utf8' }));
  const text = JSON.stringify(json);
  expect(text).toContain('Your phone is ready, Xena');
  expect(json.attachments?.length ?? 0).toBeGreaterThanOrEqual(3);
  expect(text).toMatch(/"ip":"[^"]+"/);

  // Erase needs the ticket closed.
  await setStatus(s.owner.ctx, t.id, s.statuses['Ready for pickup'].id);
  // Sprint 5: collecting a priced ticket needs a checkout (collect guard); cancelling closes it just as well here.
  const cancelled = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/cancel`, { reason: 'CREATED_BY_MISTAKE', returnedConfirmed: true });
  expect(cancelled.status, JSON.stringify(cancelled.body)).toBeLessThan(300);
  const er = await call(s.owner.ctx, 'POST', `/api/customers/${t.customer.id}/erase`, { confirm: 'ERASE' });
  expect(er.status, JSON.stringify(er.body)).toBeLessThan(300);
  const left = sql(`SELECT kind || ':' || (CASE WHEN "deletedAt" IS NULL THEN 'live' ELSE 'deleted' END) FROM attachments WHERE "ticketId"='${t.id}' ORDER BY kind, "createdAt"`).split('\n');
  test.info().annotations.push({ type: 'attachments after erase', description: left.join(', ') });
  expect(sql(`SELECT "deletedAt" IS NOT NULL FROM attachments WHERE id='${face.body.id}'`)).toBe('t');
  expect(sql(`SELECT "deletedAt" IS NULL FROM attachments WHERE id='${device.body.id}'`), 'unflagged device photo kept').toBe('t');
  expect(sql(`SELECT count(*) FROM attachments WHERE "ticketId"='${t.id}' AND kind='SIGNATURE' AND "deletedAt" IS NULL`)).toBe('0');
  expect(sql(`SELECT count(*) FROM messages WHERE "ticketId"='${t.id}' AND (body <> '[erased]' OR coalesce("to",'[erased]') <> '[erased]') AND direction='OUTBOUND'`)).toBe('0');
  expect(sql(`SELECT coalesce(ip::text,'') || '|' || coalesce("userAgent",'') FROM quote_decisions WHERE "ticketId"='${t.id}'`)).toBe('|');
  expect((await pub.get(`/api/public/s/${token}`)).status()).toBe(404);
  await pub.dispose();
});

test('ROLE-01 new settings screens per role: nav and direct URL; API 403 for FD/T', async ({ page }) => {
  const s = await freshShop('US', 'ROLE1');
  const mgr = await member(s, 'MANAGER');
  const fd = await member(s, 'FRONT_DESK');
  const tech = await member(s, 'TECHNICIAN');
  const screens = [
    { path: '/settings/price-list', name: 'Price list', api: '/api/services/export.csv' },
    { path: '/settings/printing', name: 'Receipts & printing', api: null },
    { path: '/settings/notifications', name: 'Notifications', api: '/api/shop/messaging-settings' },
  ];
  for (const u of [mgr, fd, tech]) {
    const allowed = u === mgr;
    await page.context().clearCookies();
    await signInContext(page, u.email);
    await page.goto('/settings');
    for (const sc of screens) {
      await expect(page.getByRole('navigation', { name: 'Settings' }).getByRole('link', { name: sc.name }), `${u.email} nav ${sc.name}`).toHaveCount(allowed ? 1 : 0);
      if (sc.api) expect((await call(u.ctx, 'GET', sc.api)).status, `${u.email} ${sc.api}`).toBe(allowed ? 200 : 403);
    }
    for (const sc of screens) {
      await page.goto(sc.path);
      if (allowed) await expect(page.getByRole('heading', { level: 1, name: sc.name })).toBeVisible();
      else await expect(page.getByText(/don.t have access|not allowed|no access|permission/i).first(), `${u.email} ${sc.path}`).toBeVisible();
    }
  }
  const ps = await ok(s.owner.ctx, 'GET', '/api/shop/print-settings');
  expect((await call(fd.ctx, 'PATCH', '/api/shop/print-settings', { version: ps.version, showQrCode: false })).status).toBe(403);
  expect((await call(fd.ctx, 'POST', '/api/shop/terms', { body: 'x' })).status).toBe(403);
  expect((await call(tech.ctx, 'PUT', '/api/notification-templates/general_update/SMS', { body: 'Hi' })).status).toBe(403);
  // Technician cannot capture the intake signature at check-in (no tickets.create).
  expect((await call(tech.ctx, 'POST', '/api/tickets', { issues: [{ code: 'SCREEN_CRACKED' }] })).status).toBe(403);
});

test('ISO-S3 tenant isolation: the PK owner using US ids on every new endpoint → 404, nothing changes', async () => {
  const us = await freshShop('US', 'ISO3');
  const svc = await createService(us.owner.ctx, { name: 'Iso svc', price: price(1000, 'USD') });
  const prod = await createProduct(us.owner.ctx, { name: 'Iso part', sku: 'ISO-1', price: price(500, 'USD') });
  const t = await checkIn(us.owner.ctx);
  const add = await addCustom(us.owner.ctx, t.id, 'Iso line', 1000, 'USD');
  const itemId = add.items[0].id;
  const att = await uploadPhoto(us.owner.ctx, t.id, jpeg());
  const sent = await sendQuote(us.owner.ctx, t.id, { copyOnly: true });
  const msg = await ok(us.owner.ctx, 'POST', `/api/tickets/${t.id}/messages`, { customBody: 'iso', channel: 'EMAIL' }).catch(() => null);
  const pk = await apiAs('owner.pk@demo.test');
  const v = (await items(us.owner.ctx, t.id)).itemsVersion;
  const probes: [string, 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', string, unknown?][] = [
    ['service get', 'GET', `/api/services/${svc.id}`],
    ['service patch', 'PATCH', `/api/services/${svc.id}`, { version: svc.version, name: 'hacked' }],
    ['service archive', 'POST', `/api/services/${svc.id}/archive`],
    ['product get', 'GET', `/api/products/${prod.id}`],
    ['product patch', 'PATCH', `/api/products/${prod.id}`, { version: prod.version, name: 'hacked' }],
    ['items list', 'GET', `/api/tickets/${t.id}/items`],
    ['items add', 'POST', `/api/tickets/${t.id}/items`, { itemsVersion: v, item: { kind: 'CUSTOM', description: 'x', unitPrice: price(100, 'PKR') } }],
    ['item patch', 'PATCH', `/api/tickets/${t.id}/items/${itemId}`, { itemsVersion: v, quantity: 2 }],
    ['item delete', 'DELETE', `/api/tickets/${t.id}/items/${itemId}`, { itemsVersion: v }],
    ['from estimate', 'POST', `/api/tickets/${t.id}/items/from-estimate`, { itemsVersion: v }],
    ['quote send', 'POST', `/api/tickets/${t.id}/quote/send`, { itemsVersion: v, copyOnly: true }],
    ['quote decision', 'POST', `/api/tickets/${t.id}/quote/decision`, { revisionId: sent.body.revision.id, decision: 'APPROVED', channel: 'PHONE', note: 'hacked it' }],
    ['revisions', 'GET', `/api/tickets/${t.id}/quote/revisions`],
    ['attachments', 'GET', `/api/tickets/${t.id}/attachments`],
    ['attachment patch', 'PATCH', `/api/tickets/${t.id}/attachments/${att.body.id}`, { visibility: 'CUSTOMER' }],
    ['attachment delete', 'DELETE', `/api/tickets/${t.id}/attachments/${att.body.id}`, { reason: 'OTHER', note: 'x' }],
    ['print data', 'GET', `/api/tickets/${t.id}/print-data?document=intake_receipt`],
    ['print log', 'POST', `/api/tickets/${t.id}/print-log`, { document: 'intake_receipt', format: 'A4', copies: 1 }],
    ['messages', 'GET', `/api/tickets/${t.id}/messages`],
    ['compose', 'GET', `/api/tickets/${t.id}/messages/compose`],
    ['send update', 'POST', `/api/tickets/${t.id}/messages`, { customBody: 'hacked', channel: 'EMAIL' }],
    ['mute', 'PATCH', `/api/tickets/${t.id}/notifications`, { muted: true }],
    ['link copy', 'POST', `/api/tickets/${t.id}/public-link/copy`],
    ['link reset', 'POST', `/api/tickets/${t.id}/public-link/reset`],
    ['quote preview', 'GET', `/api/tickets/${t.id}/quote/send-preview`],
  ];
  if (msg?.id) {
    probes.push(['msg retry', 'POST', `/api/messages/${msg.id}/retry`, {}]);
    probes.push(['msg dismiss', 'POST', `/api/messages/${msg.id}/dismiss`, {}]);
    probes.push(['msg link', 'POST', `/api/messages/${msg.id}/link`, { ticketId: t.id }]);
  }
  const wrong: string[] = [];
  for (const [name, method, path, data] of probes) {
    const r = await call(pk, method, path, data);
    if (r.status !== 404) wrong.push(`${name}: ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  }
  expect(wrong).toEqual([]);
  // Nothing changed in the US shop.
  expect((await ok(us.owner.ctx, 'GET', `/api/services/${svc.id}`)).name).toBe('Iso svc');
  expect((await items(us.owner.ctx, t.id)).items).toHaveLength(1);
  expect((await ok(us.owner.ctx, 'GET', `/api/tickets/${t.id}/attachments`)).items[0].visibility).toBe('INTERNAL');
  // The US staged upload can't be claimed by the PK shop.
  const st = await stage(us.owner.ctx, 'TICKET_PHOTO', jpeg());
  const claim = await call(pk, 'POST', '/api/tickets', { issues: [{ code: 'SCREEN_CRACKED' }], stagedAttachmentIds: [st.body.stagedId], newCustomer: { kind: 'PERSON', firstName: 'Iso', phones: [{ number: phone('PK') }] }, newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' } });
  expect(claim.status).toBe(404);
});
