import { expect, test, type Page } from '@playwright/test';
import { signInContext } from './support/stack';
import { call, checkIn, freshShop, member, ok, phone, type Json } from './support/sprint2';
import { addCustom, fixture, shot3, stage } from './support/sprint3';

/**
 * Sprint 3 §5 signature (SG1), §4 printing (PR1–PR5) and PR3 scan-anywhere on the real stack.
 */

const sigFile = (name = 'signature.png') => ({ name, mimeType: 'image/png', buffer: fixture(name) });

/** The print preview renders the @repairos/print HTML into an iframe (srcdoc); returns that HTML. */
async function printHtml(page: Page): Promise<string> {
  const frame = page.locator('iframe[title$="preview"]');
  await expect(frame).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => ((await frame.getAttribute('srcdoc')) ?? '').length).toBeGreaterThan(500);
  return (await frame.getAttribute('srcdoc'))!;
}

async function stubPrint(page: Page) {
  // window.print() in the iframe would block a headed browser; headless ignores it, but stub anyway.
  await page.addInitScript(() => {
    window.print = () => undefined;
  });
}

test('SG-01 intake signature captured at check-in (staged) is stored with the terms version and shown on the ticket and receipt', async ({ page }) => {
  const s = await freshShop('US', 'SG1');
  const terms = await ok(s.owner.ctx, 'GET', '/api/shop/terms');
  expect(terms.number).toBe(1);
  const blank = await stage(s.owner.ctx, 'SIGNATURE', sigFile('signature-blank.png'));
  expect(blank.status, 'a dot is not a signature (coverage < 2%)').toBe(400);
  const st = await stage(s.owner.ctx, 'SIGNATURE', sigFile());
  expect(st.status, JSON.stringify(st.body)).toBe(201);
  const t = await checkIn(s.owner.ctx, { intakeSignature: { stagedId: st.body.stagedId, termsVersionId: terms.id, signerName: 'Signe Customer' } });
  const sigs = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/attachments?kind=SIGNATURE`);
  expect(sigs.items[0]).toMatchObject({ kind: 'SIGNATURE', visibility: 'INTERNAL', contentType: 'image/png', signature: { context: 'INTAKE', signerName: 'Signe Customer', termsVersion: { number: 1 } } });
  const del = await call(s.owner.ctx, 'DELETE', `/api/tickets/${t.id}/attachments/${sigs.items[0].id}`, { reason: 'OTHER', note: 'x' });
  expect(del.status, 'signatures cannot be deleted').toBe(409);
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  expect(tl.map((e) => e.type)).toContain('signature_captured');
  const pd = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/print-data?document=intake_receipt`);
  expect(pd.signature).toBeTruthy();

  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  const card = page.getByRole('region', { name: 'Signatures' });
  await expect(card.getByText(/Signe Customer/)).toBeVisible();
  await expect(card.getByText(/Terms v1/)).toBeVisible();
  await stubPrint(page);
  await page.goto(`/print/tickets/${t.id}/intake_receipt?format=LETTER`);
  const html = await printHtml(page);
  expect(html).toMatch(/<img[^>]+src="data:image\/png;base64,/);
  expect(html).toContain('Signe Customer');
});

test('SG-02 REQUIRED intake signature blocks check-in (400 SIGNATURE_REQUIRED); "Get signature" on the ticket draws with the mouse', async ({ page }) => {
  const s = await freshShop('US', 'SG2');
  await ok(s.owner.ctx, 'PATCH', '/api/shop/quote-settings', { intakeSignature: 'REQUIRED' });
  const r = await call(s.owner.ctx, 'POST', '/api/tickets', {
    issues: [{ code: 'SCREEN_CRACKED' }],
    newCustomer: { kind: 'PERSON', firstName: 'NoSig', phones: [{ number: phone('US') }] },
    newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' },
  });
  expect(r.status).toBe(400);
  expect(r.body.code).toBe('SIGNATURE_REQUIRED');
  await ok(s.owner.ctx, 'PATCH', '/api/shop/quote-settings', { intakeSignature: 'OPTIONAL' });
  const t = await checkIn(s.owner.ctx);
  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  await page.getByRole('button', { name: 'Get signature' }).click();
  const c = page.locator('canvas').first();
  await c.scrollIntoViewIfNeeded();
  const bb = (await c.boundingBox())!;
  await page.mouse.move(bb.x + 40, bb.y + bb.height * 0.7);
  await page.mouse.down();
  for (let i = 0; i < 30; i++) await page.mouse.move(bb.x + 40 + i * 25, bb.y + bb.height * (i % 2 ? 0.2 : 0.8), { steps: 4 });
  await page.mouse.up();
  await page.screenshot({ path: shot3('sg-02-customer-view') });
  await page.getByRole('button', { name: 'Done' }).click();
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/attachments?kind=SIGNATURE`)).items.length, { timeout: 15_000 }).toBe(1);
  await expect(page.getByRole('region', { name: 'Signatures' }).getByText(/Terms v1/)).toBeVisible();
  const again = await call(s.owner.ctx, 'POST', `/api/tickets/${t.id}/signatures`);
  expect(again.status).toBeGreaterThanOrEqual(400);
});

test('PR-01 intake receipt: Letter (US) / A4 (UK) / thermal 80 mm page sizes, barcode, shop details, terms version, NO passcode, IMEI last 4', async ({ page }) => {
  const s = await freshShop('US', 'PR1');
  const t = await checkIn(s.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Pria', lastName: 'Receipt', phones: [{ number: phone('US') }] },
    newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13', imei: '356938035643809', passcode: { lockType: 'PIN', value: '482913' } },
  });
  await addCustom(s.owner.ctx, t.id, 'Screen replacement', 12999, 'USD');
  const pd = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/print-data?document=intake_receipt`);
  expect(JSON.stringify(pd)).not.toContain('482913');
  await signInContext(page, s.owner.email);
  await stubPrint(page);

  const ps0 = await ok(s.owner.ctx, 'GET', '/api/shop/print-settings');
  expect(ps0).toMatchObject({ paperSize: 'LETTER', defaultReceiptFormat: 'THERMAL_80', labelSize: '57x32', afterCheckIn: 'NONE' });
  await page.goto(`/print/tickets/${t.id}/intake_receipt?format=FULL_PAGE`);
  let html = await printHtml(page);
  expect(html, 'US full page = Letter').toContain('@page{size:letter;margin:0}');
  expect(html).toContain(s.shop.name);
  expect(html).toContain(`data-barcode-value="T-${t.number}"`);
  expect(html).toMatch(/<svg/);
  expect(html).toContain('Pria Receipt');
  expect(html).not.toContain('482913');
  expect(html).toMatch(/Passcode<\/dt><dd>On file/);
  expect(html).not.toContain('356938035643809');
  expect(html).toContain('3809');
  expect(html).toMatch(/\$129\.99/);
  await page.screenshot({ path: shot3('pr-01-receipt-letter'), fullPage: true });

  await page.goto(`/print/tickets/${t.id}/intake_receipt?format=THERMAL_80`);
  html = await printHtml(page);
  expect(html).toMatch(/@page\{size:80mm \d+mm;margin:0\}/);
  expect(html).not.toContain('482913');
  await page.screenshot({ path: shot3('pr-01-receipt-thermal'), fullPage: true });

  // Print log: each open logs `printed` with copy numbers.
  await expect
    .poll(async () => ((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[]).filter((e) => e.type === 'printed').length)
    .toBeGreaterThanOrEqual(2);
  const printed = ((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[]).filter((e) => e.type === 'printed');
  const copies = printed.map((e) => e.data?.copy ?? e.copy);
  expect(copies, JSON.stringify(printed[0])).toEqual(expect.arrayContaining([1, 2]));

  // UK shop → A4.
  const uk = await freshShop('GB', 'PR1uk');
  const tu = await checkIn(uk.owner.ctx);
  await signInContext(page, uk.owner.email);
  await page.goto(`/print/tickets/${tu.id}/intake_receipt?format=A4`);
  html = await printHtml(page);
  expect(html).toContain('@page{size:A4;margin:0}');
  const ps = await ok(uk.owner.ctx, 'GET', '/api/shop/print-settings');
  expect(ps.paperSize).toBe('A4');
  const vat = await call(uk.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: ps.version, vatNumber: 'GB123456789' });
  expect(vat.status, JSON.stringify(vat.body)).toBe(200);
  await page.reload();
  html = await printHtml(page);
  expect(html).toMatch(/GB ?123 ?4567 ?89|GB123456789/);
});

test('PR-02 device label: 57×32 default and 2×1 in; first name + last initial, barcode, no phone / passcode / full name', async ({ page }) => {
  const s = await freshShop('US', 'PR2');
  const mobile = phone('US');
  const t = await checkIn(s.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Ali', lastName: 'Khanzada', phones: [{ number: mobile }] },
    newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13', passcode: { lockType: 'PIN', value: '771955' } },
  });
  await signInContext(page, s.owner.email);
  await stubPrint(page);
  await page.goto(`/print/tickets/${t.id}/device_label`);
  let html = await printHtml(page);
  expect(html).toContain('@page{size:57mm 32mm;margin:0}');
  expect(html).toContain('Ali K.');
  expect(html).not.toContain('Khanzada');
  expect(html).not.toContain('771955');
  expect(html).not.toMatch(new RegExp(mobile.replace(/\D/g, '').slice(-7)));
  expect(html).toMatch(/data-barcode-value="T-\d+"/);
  await page.screenshot({ path: shot3('pr-02-label-57x32'), fullPage: true });
  const ps = await ok(s.owner.ctx, 'GET', '/api/shop/print-settings');
  await ok(s.owner.ctx, 'PATCH', '/api/shop/print-settings', { version: ps.version, labelSize: '51x25' });
  await page.goto(`/print/tickets/${t.id}/device_label?copies=2`);
  html = await printHtml(page);
  expect(html).toContain('@page{size:2in 1in;margin:0}');
  await expect(page.getByText('Set Copies to 2 in the print dialog')).toBeVisible();
});

test('PR-03 Print menu on the ticket (Intake receipt, Device label, Invoice disabled); technician can print', async ({ page }) => {
  const s = await freshShop('US', 'PR3');
  const tech = await member(s, 'TECHNICIAN');
  const t = await checkIn(s.owner.ctx);
  await signInContext(page, tech.email);
  await page.goto(`/tickets/${t.id}`);
  await page.getByRole('button', { name: 'Print' }).first().click();
  const menuItems = await page.getByRole('menuitem').allInnerTexts();
  test.info().annotations.push({ type: 'print menu', description: menuItems.join(' | ') });
  await expect(page.getByRole('menuitem', { name: /Intake receipt/ }).first()).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: /Device label/ }).first()).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: /Invoice/ })).toBeDisabled();
  const pd = await call(tech.ctx, 'GET', `/api/tickets/${t.id}/print-data?document=device_label`);
  expect(pd.status).toBe(200);
  const log = await call(tech.ctx, 'POST', `/api/tickets/${t.id}/print-log`, { document: 'device_label', format: 'LABEL_57x32', copies: 1 });
  expect(log.status).toBeLessThan(300);
  expect((await call(tech.ctx, 'PATCH', '/api/shop/print-settings', { version: 0, showQrCode: false })).status).toBe(403);
});

test('PR-04 scan anywhere: a fast burst of the ticket number + Enter opens the ticket; typing slowly in a field does not', async ({ page }) => {
  const s = await freshShop('US', 'PR4');
  const t = await checkIn(s.owner.ctx);
  const label = `T-${t.number}`;
  await signInContext(page, s.owner.email);
  await page.goto('/tickets');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.locator('body').click({ position: { x: 5, y: 600 } });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.type(label, { delay: 15 });
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/tickets/${t.id}$`));

  // Inside a field: the same burst only types into the field.
  await page.goto('/customers');
  const box = page.getByRole('searchbox').last();
  await box.click();
  await page.keyboard.type(label, { delay: 15 });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(500);
  await expect(page).not.toHaveURL(new RegExp(`/tickets/${t.id}$`));
  await expect(box).toHaveValue(label);

  // Old prefix still resolves through global search (B18): a label printed as "FIX-<n>".
  const r = await ok(s.owner.ctx, 'GET', `/api/search?q=FIX-${t.number}`);
  expect(JSON.stringify(r)).toContain(t.id);
});

test('PR-01b receipt content per PR1.3: title "– not an invoice" (US wording), terms version number, QR code to the status page, "Quote to follow"', async ({ page }) => {
  // BUG-01 fixed. The title's wording is per market (US "not an invoice", UK "not a VAT invoice", PK "not a sales tax invoice").
  const s = await freshShop('US', 'PR1b');
  const t = await checkIn(s.owner.ctx);
  await signInContext(page, s.owner.email);
  await stubPrint(page);
  await page.goto(`/print/tickets/${t.id}/intake_receipt?format=FULL_PAGE`);
  const html = await printHtml(page);
  await page.screenshot({ path: shot3('bug-01-receipt-letter'), fullPage: true });
  const problems: string[] = [];
  if (!/Repair intake receipt – not an invoice/i.test(html)) problems.push('no "not an invoice" in the title');
  if (!/Terms[^<]{0,20}(v|version)\s*1/i.test(html)) problems.push('terms version number not printed');
  if ((html.match(/<svg/g) ?? []).length < 2 || !/data-qr-value="[^"]*\/s\//.test(html)) problems.push('no QR code to the status page (only the barcode SVG)');
  if (!/Quote to follow/i.test(html)) problems.push('no "Quote to follow" for a ticket without quote or estimate');
  test.info().annotations.push({ type: 'problems', description: problems.join('; ') });
  expect(problems).toEqual([]);
});

test('PR-02b device label shows the Urgent marker for urgent tickets (PR2.1)', async ({ page }) => {
  test.fail(true, 'BUG-02 device label has no Urgent marker (labelInput drops priority)');
  const s = await freshShop('US', 'PR2b');
  const t = await checkIn(s.owner.ctx, { priority: 'URGENT' });
  expect((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}`)).priority).toBe('URGENT');
  await signInContext(page, s.owner.email);
  await stubPrint(page);
  await page.goto(`/print/tickets/${t.id}/device_label`);
  const html = await printHtml(page);
  await page.screenshot({ path: shot3('bug-02-label-urgent-ticket-no-marker'), fullPage: true });
  expect(html.slice(html.indexOf('<body'))).toMatch(/Urgent/i);
});
