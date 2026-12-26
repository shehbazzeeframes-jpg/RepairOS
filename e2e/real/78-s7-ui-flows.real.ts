import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { sql, waitForEmail } from './support/stack';
import { csvBuf, email7, enrol2fa, fakeIp, freshTotp, newCtx, ownerShop, pilotCode, shot7, signIn, STRONG } from './support/sprint7qa';

/**
 * Sprint 7 QA (real stack, browser): the new screens driven through the UI against the real API and worker.
 * Every page load also collects CSP violations and page errors from the console (S8: CSP enforced locally with
 * CSP_MODE=enforce).
 */

type Problems = string[];

async function watch(page: Page): Promise<Problems> {
  const problems: Problems = [];
  // securitypolicyviolation catches report-only and enforced violations alike, whatever the console wording.
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error(`Content-Security-Policy violation: ${e.violatedDirective} blocked ${e.blockedURI || 'inline'} (${e.disposition})`);
    });
  });
  page.on('console', (m) => {
    const t = m.text();
    if (/Content[- ]Security[- ]Policy|Refused to (load|execute|apply|connect|frame)/i.test(t)) problems.push(`CSP: ${t.slice(0, 300)}`);
  });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message.slice(0, 300)}`));
  return problems;
}

async function axe(page: Page, label: string) {
  await page.waitForTimeout(700);
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const summary = result.violations.map((v) => `${v.id} [${v.impact}] x${v.nodes.length}: ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`);
  if (summary.length) test.info().annotations.push({ type: `axe ${label}`, description: summary.join('\n') });
  expect.soft(summary, `axe violations on ${label}`).toEqual([]);
}

async function noHorizontalScroll(page: Page, label: string) {
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
  expect.soft(scrollWidth, `${label}: page scrolls horizontally (${scrollWidth} > ${clientWidth})`).toBeLessThanOrEqual(clientWidth);
}

async function signedInPage(browser: Browser, ctxState: Awaited<ReturnType<Awaited<ReturnType<typeof newCtx>>['storageState']>>, width = 1440) {
  const context = await browser.newContext({ storageState: ctxState, viewport: { width, height: 900 } });
  return context.newPage();
}

test.describe('S7 public pages: render, CSP, axe, widths', () => {
  const PUBLIC = ['/', '/features', '/pricing', '/pricing?region=uk', '/pricing?region=pk', '/legal/terms', '/legal/privacy', '/legal/dpa', '/legal/subprocessors', '/legal/cookies', '/help', '/help/two-step-verification-and-sessions', '/help/import-open-repairs', '/help/c/getting-started', '/help/whats-new', '/early-access', '/sign-in', '/sign-up', '/sign-up?code=ABCD-2345'];
  for (const width of [1440, 1024]) {
    test(`PUB-01 every public page renders without CSP violations or page errors at ${width}px; axe clean`, async ({ browser }) => {
      test.setTimeout(240_000);
      const context = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await context.newPage();
      const problems = await watch(page);
      const statuses: string[] = [];
      for (const path of PUBLIC) {
        const res = await page.goto(path);
        statuses.push(`${res?.status()} ${path}`);
        expect(res?.status(), path).toBe(200);
        await page.waitForLoadState('networkidle');
        await expect(page.locator('h1').first(), path).toBeVisible();
        await noHorizontalScroll(page, `${path} @${width}`);
        if (width === 1440) await axe(page, path);
      }
      await page.goto('/pricing');
      await page.screenshot({ path: shot7(`pricing-${width}`), fullPage: true });
      await page.goto('/help');
      await page.screenshot({ path: shot7(`help-${width}`), fullPage: true });
      test.info().annotations.push({ type: 'statuses', description: statuses.join(' | ') });
      expect(problems, problems.join('\n')).toEqual([]);
    });
  }

  test('PUB-02 marketing pages are unlisted: noindex header, robots disallow, preview banners on pricing and legal', async ({ page, request }) => {
    const robots = await (await request.get('/robots.txt')).text();
    expect(robots).toMatch(/Disallow: \/\s/);
    for (const p of ['/', '/pricing', '/legal/terms', '/help']) {
      const r = await request.get(p);
      expect(r.headers()['x-robots-tag'], p).toMatch(/noindex/);
    }
    await page.goto('/pricing');
    await expect(page.getByText(/Pricing preview: prices may change before launch/i)).toBeVisible();
    await page.goto('/legal/terms');
    await expect(page.getByText(/Draft.*under legal review.*not in force/i).first()).toBeVisible();
    await page.goto('/pricing?region=uk');
    await expect(page.getByText('£40').first()).toBeVisible();
    await page.goto('/pricing?region=pk');
    await expect(page.getByText(/WhatsApp/i).first()).toBeVisible();
  });

  test('PUB-03 security headers on app, site and public pages', async ({ request }) => {
    for (const p of ['/', '/sign-in', '/pricing', '/help', '/tickets', '/s/abcdefghijklmnopqrstuv']) {
      const h = (await request.get(p, { maxRedirects: 0 })).headers();
      expect(h['x-content-type-options'], p).toBe('nosniff');
      expect(h['x-frame-options'], p).toBe('DENY');
      expect(h['permissions-policy'], p).toBe('camera=(self), microphone=(), geolocation=(), payment=()');
      const csp = h['content-security-policy'] ?? '';
      expect(csp, `${p} enforced CSP`).toMatch(/frame-ancestors 'none'/);
      expect(csp, p).toMatch(/object-src 'none'/);
      expect(csp, p).toMatch(/base-uri 'none'/);
      expect(csp, p).not.toMatch(/'unsafe-eval'/);
    }
  });
});

test.describe('S7 sign-up and early access UI', () => {
  // The pilot-code check is limited to 10 per IP per hour: each browser gets its own client IP (X-Forwarded-For through
  // the web proxy, as the API tests do), so repeated QA runs don't hit the limit.
  test('SUI-01 pilot code link → "Welcome to the RepairOS pilot" → account → onboarding', async ({ browser }) => {
    const page = await (await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': fakeIp() } })).newPage();
    const problems = await watch(page);
    const { code } = pilotCode({ market: 'US', days: 60, note: 'QA UI sign-up' });
    await page.goto(`/sign-up?code=${code}`);
    await expect(page.getByText(/Welcome to the RepairOS pilot/i)).toBeVisible();
    await axe(page, 'sign-up pilot welcome');
    const email = email7('sui01');
    await page.getByLabel(/name/i).first().fill('Pilot Person');
    await page.getByLabel(/email/i).first().fill(email);
    await page.getByLabel(/^password/i).first().fill(STRONG);
    await page.getByRole('button', { name: /create account|sign up|continue/i }).first().click();
    await expect(page).toHaveURL(/onboarding|\/$/, { timeout: 15_000 });
    await page.screenshot({ path: shot7('signup-pilot-after') });
    expect(sql(`select count(*) from users where email='${email}' and "pendingPilotCodeId" is not null`)).toBe('1');
    expect(problems).toEqual([]);
  });

  test('SUI-02 bad code shows the one message; early access form sends', async ({ browser }) => {
    const page = await (await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': fakeIp() } })).newPage();
    await page.goto('/sign-up?code=ZZZZ-ZZZZ');
    await expect(page.getByText("This code isn't valid. Check the link or contact us.").first()).toBeVisible();
    await page.goto('/early-access');
    await axe(page, 'early access');
    const email = email7('sui02');
    await page.getByLabel(/your name|^name/i).first().fill('Early Bird');
    await page.getByLabel(/shop name/i).fill('Bird Repairs');
    await page.getByLabel(/email/i).first().fill(email);
    await page.getByRole('combobox', { name: 'Country' }).click();
    await page.getByRole('option', { name: 'United Kingdom' }).click();
    await page.getByRole('radiogroup', { name: 'How many staff?' }).getByRole('radio', { name: '2–5' }).check();
    await page.getByRole('button', { name: /request|send/i }).first().click();
    await expect(page.getByText(/Thanks, we'll be in touch/i).first()).toBeVisible();
    expect(sql(`select count(*) from early_access_requests where email='${email}'`)).toBe('1');
  });
});

test.describe('S7 account security UI', () => {
  test('SEC-UI-01 enrol 2FA through the dialog with a real TOTP code, then sign in through the 2FA step', async ({ browser }) => {
    const { ctx, email } = await ownerShop('US', 'secui01');
    const page = await signedInPage(browser, await ctx.storageState());
    const problems = await watch(page);
    await page.goto('/profile/security');
    await axe(page, 'profile security');
    await page.getByRole('button', { name: 'Turn on two-step verification' }).click();
    const dlg = page.getByRole('dialog').or(page.getByRole('alertdialog'));
    await dlg.getByRole('textbox', { name: 'Your password' }).fill(STRONG);
    await dlg.getByRole('button', { name: 'Continue' }).click();
    const key = (await dlg.locator('code').first().innerText()).replace(/\s+/g, '');
    await axe(page, 'enrol dialog scan');
    await dlg.getByRole('button', { name: 'Next' }).click();
    await axe(page, 'enrol dialog verify');
    await dlg.getByRole('textbox').first().fill(await freshTotp(key));
    const verifyBtn = dlg.getByRole('button', { name: /verify|turn on/i });
    if (await verifyBtn.count()) await verifyBtn.first().click();
    await expect(dlg.getByRole('heading', { name: 'Save your backup codes' })).toBeVisible();
    await page.screenshot({ path: shot7('2fa-backup-codes') });
    await axe(page, 'enrol dialog backup codes');
    const codesText = await dlg.innerText();
    expect(codesText).toMatch(/[a-z0-9]{5}-[a-z0-9]{5}/i);
    await expect(dlg.getByRole('button', { name: 'Done' })).toBeDisabled();
    await dlg.getByRole('checkbox', { name: /I've saved my backup codes/ }).check();
    await dlg.getByRole('button', { name: 'Done' }).click();
    await expect(page.getByText(/two-step verification is on|On/i).first()).toBeVisible();
    // Sign in again through the form with a code.
    const fresh = await browser.newContext();
    const p2 = await fresh.newPage();
    const problems2 = await watch(p2);
    await p2.goto('/sign-in');
    await p2.getByLabel('Email').fill(email);
    await p2.getByLabel('Password').fill(STRONG);
    await p2.getByRole('button', { name: 'Sign in' }).click();
    const codeBox = p2.getByRole('textbox', { name: /code/i }).first();
    await expect(codeBox).toBeVisible();
    const trust = p2.getByRole('checkbox', { name: /trust this device/i });
    await expect(trust).not.toBeChecked();
    await axe(p2, '2FA sign-in step');
    await p2.screenshot({ path: shot7('2fa-sign-in-step') });
    // A newer step than the enrolment code (BUG-S7QA-03: each step is accepted once).
    await codeBox.fill(await freshTotp(key));
    await p2.getByRole('button', { name: /verify|sign in|continue/i }).first().click();
    await expect(p2).not.toHaveURL(/sign-in/, { timeout: 15_000 });
    expect([...problems, ...problems2]).toEqual([]);
  });

  test('SEC-UI-02 sessions: sign out of all other sessions from the page; the other browser lands on sign-in', async ({ browser }) => {
    const { ctx, email } = await ownerShop('US', 'secui02');
    const other = await newCtx();
    await signIn(other, email);
    const page = await signedInPage(browser, await ctx.storageState());
    await page.goto('/profile/security');
    const table = page.getByRole('table', { name: 'Your sessions' });
    // Header row + 2 sessions.
    await expect(table.getByRole('row')).toHaveCount(3);
    await page.screenshot({ path: shot7('profile-security-sessions-1440'), fullPage: true });
    await page.getByRole('button', { name: /sign out of all other sessions/i }).click();
    const dlg = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(dlg.getByText('Sign out of 1 other session?')).toBeVisible();
    await dlg.getByRole('button', { name: 'Sign out others' }).click();
    await expect(page.getByText(/This is your only active session/)).toBeVisible();
    expect((await other.get('/api/me')).status()).toBe(401);
    // A revoked browser lands on sign-in with "You were signed out."
    const victimCtx = await browser.newContext({ storageState: await other.storageState() });
    const vp = await victimCtx.newPage();
    await vp.goto('/tickets');
    await expect(vp).toHaveURL(/sign-in/);
    await page.setViewportSize({ width: 1024, height: 768 });
    await noHorizontalScroll(page, 'profile security @1024');
    await page.screenshot({ path: shot7('profile-security-1024'), fullPage: true });
  });

  test('SEC-UI-03 owner sees the 2FA prompt banner and the staff "2-step" column; the banner can be dismissed', async ({ browser }) => {
    const { ctx } = await ownerShop('US', 'secui03');
    const page = await signedInPage(browser, await ctx.storageState());
    await page.goto('/');
    const banner = page.getByText(/Protect your shop: turn on two-step verification/i);
    await expect(banner).toBeVisible();
    await page.goto('/settings/staff');
    await expect(page.getByRole('columnheader', { name: /2-step/i })).toBeVisible();
    await page.goto('/');
    const welcome = page.getByRole('dialog', { name: /Welcome to RepairOS/ });
    await welcome.waitFor({ timeout: 5000 }).catch(() => undefined);
    if (await welcome.isVisible().catch(() => false)) await welcome.getByRole('button', { name: 'Show me around later' }).click();
    await page.getByRole('button', { name: 'Remind me in 14 days' }).click();
    await expect(banner).toBeHidden();
    await page.reload();
    await expect(banner).toBeHidden();
  });
});

test.describe('S7 help and support UI', () => {
  test('HLP-01 contextual help panel opens from "Help for this page"; Contact support sends a request', async ({ browser }) => {
    const { ctx, shop } = await ownerShop('US', 'hlp01');
    const page = await signedInPage(browser, await ctx.storageState());
    const problems = await watch(page);
    await page.goto('/customers/import');
    await page.getByRole('button', { name: 'Help for this page' }).click();
    const panel = page.getByRole('dialog');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('heading').first()).toBeVisible();
    await axe(page, 'help side panel');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Help(,|$)/ }).click();
    await page.getByRole('menuitem', { name: /contact support/i }).click();
    const form = page.getByRole('dialog');
    await expect(form.getByText(/We'll include/i)).toBeVisible();
    await axe(page, 'contact support');
    await form.getByRole('textbox', { name: 'Message' }).fill('The import wizard is great but I have a question about devices.');
    await form.getByRole('button', { name: /send/i }).click();
    // P16 placeholder copy until the reply promise is decided.
    await expect(page.getByRole('heading', { name: /Thanks\. We('ll reply by email| usually reply within one working day)\./ })).toBeVisible();
    expect(sql(`select count(*) from support_requests where "shopId"='${shop.id}'`)).toBe('1');
    const ctxJson = sql(`select context::text from support_requests where "shopId"='${shop.id}'`);
    expect(ctxJson).toContain('/customers/import');
    await waitForEmail('support@qa.test', /./);
    expect(problems).toEqual([]);
  });
});

test.describe('S7 import wizard UI', () => {
  test('IMUI-01 customers: upload → match → dry run → import → done; history; axe and 1024px on every step', async ({ browser }) => {
    test.setTimeout(180_000);
    const { ctx } = await ownerShop('US', 'imui01');
    const page = await signedInPage(browser, await ctx.storageState(), 1024);
    const problems = await watch(page);
    await page.goto('/customers/import');
    await axe(page, 'import upload');
    await noHorizontalScroll(page, 'import upload @1024');
    const t = Date.now().toString().slice(-4);
    const file = csvBuf([
      ['first_name', 'last_name', 'phone', 'email', 'passcode', 'device_type', 'device_brand', 'device_model'],
      ['Uma', 'Upload', `(718) 555-${t}`, '', '0000', 'phone', 'Apple', 'iPhone 14'],
      ['Ugo', 'Upload', 'bad phone', '', '', '', '', ''],
    ]);
    await page.locator('input[type=file]').setInputFiles({ name: 'qa-customers.csv', mimeType: 'text/csv', buffer: file });
    await expect(page.getByText(/Passcodes aren't imported/i).first()).toBeVisible({ timeout: 15_000 });
    await page.screenshot({ path: shot7('import-match-1024'), fullPage: true });
    await axe(page, 'import match');
    await noHorizontalScroll(page, 'import match @1024');
    await page.getByRole('button', { name: /next|check|dry run|continue/i }).last().click();
    await expect(page.getByRole('table', { name: 'Dry-run rows' })).toBeVisible();
    await page.screenshot({ path: shot7('import-dry-run-1024'), fullPage: true });
    await axe(page, 'import dry run');
    await noHorizontalScroll(page, 'import dry run @1024');
    // Copy: the button reads "Import 1 rows" and the confirm "Import 1 customers?" (pluralisation, reported).
    await page.getByRole('button', { name: /^Import 1 rows?$/ }).click();
    const confirm = page.getByRole('alertdialog').or(page.getByRole('dialog'));
    await expect(confirm.getByText(/Import 1 customers?\?/)).toBeVisible();
    const pluralTitle = await confirm.getByText(/Import 1 customers?\?/).innerText();
    test.info().annotations.push({ type: 'copy', description: `confirm title: ${pluralTitle}` });
    await confirm.getByRole('button', { name: 'Import' }).click();
    await expect(page.getByRole('button', { name: /Go to step 5: Done/ })).toBeVisible();
    await expect.poll(async () => (await ctx.get('/api/imports').then((r) => r.json())).items?.[0]?.status, { timeout: 60_000 }).toMatch(/COMPLETED/);
    await page.waitForTimeout(2500);
    await page.screenshot({ path: shot7('import-done-1024'), fullPage: true });
    await axe(page, 'import done');
    await page.goto('/settings/imports');
    await expect(page.getByText('qa-customers.csv').first()).toBeVisible();
    await axe(page, 'settings imports');
    await noHorizontalScroll(page, 'settings imports @1024');
    const row = page.getByRole('table', { name: 'Imports' }).getByRole('row').filter({ hasText: 'qa-customers.csv' });
    test.info().annotations.push({ type: 'copy', description: `history row: ${await row.innerText()}` });
    await row.getByRole('link').first().click();
    await expect(page).toHaveURL(/settings\/imports\/.+/);
    await axe(page, 'import detail');
    await page.getByRole('button', { name: /undo import/i }).click();
    const dlg = page.getByRole('alertdialog', { name: 'Undo this import?' });
    await expect(dlg.getByText(/Details it filled in on existing customers stay as they are/)).toBeVisible();
    test.info().annotations.push({ type: 'copy', description: `undo dialog: ${await dlg.innerText()}` });
    await page.screenshot({ path: shot7('import-undo-dialog-1024') });
    await axe(page, 'undo dialog');
    await dlg.getByRole('button', { name: 'Undo import' }).click();
    await expect(page.getByText(/Undone/i).first()).toBeVisible({ timeout: 60_000 });
    expect(problems).toEqual([]);
  });

  test('IMUI-02 tickets: status mapping step renders; axe at 1024px; front desk does not see Import', async ({ browser }) => {
    const { ctx } = await ownerShop('US', 'imui02');
    const page = await signedInPage(browser, await ctx.storageState(), 1024);
    await page.goto('/tickets/import');
    const t = Date.now().toString().slice(-4);
    const file = csvBuf([
      ['external_ref', 'status', 'customer_name', 'customer_phone', 'problem', 'deposit_paid'],
      [`U${t}`, 'Bench', 'Una', `(718) 556-${t}`, 'Screen', '15'],
      [`V${t}`, 'Picked up', 'Vic', `(718) 557-${t}`, 'Old', ''],
    ]);
    await page.locator('input[type=file]').setInputFiles({ name: 'qa-tickets.csv', mimeType: 'text/csv', buffer: file });
    await expect(page.getByText('Bench').first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Only repairs still in the shop are imported/i).first()).toBeVisible();
    await page.screenshot({ path: shot7('ticket-import-status-map-1024'), fullPage: true });
    await axe(page, 'ticket import match');
    await noHorizontalScroll(page, 'ticket import @1024');
    const { addMember7 } = await import('./support/sprint7qa');
    const fd = await addMember7(ctx, 'FRONT_DESK');
    const fp = await signedInPage(browser, await fd.ctx.storageState());
    await fp.goto('/customers');
    await expect(fp.getByRole('link', { name: /^Import/ })).toHaveCount(0);
    const r = await fp.goto('/customers/import');
    expect(r?.status()).toBeLessThan(500);
    await expect(fp.getByText(/don't have access|not allowed|permission|Ask an owner/i).first()).toBeVisible();
  });
});

test('CSP-APP-01 main app pages and print pages: no CSP violations or page errors with the enforced CSP (seed owner)', async ({ browser }) => {
  test.setTimeout(180_000);
  const ctx = await newCtx();
  expect((await signIn(ctx, 'owner@demo.test', 'Password123!')).status()).toBe(200);
  const invoice = sql(`select id from invoices where "shopId"='seed_shop_us_demo' order by "issuedAt" desc nulls last limit 1`);
  const page = await signedInPage(browser, await ctx.storageState());
  const problems = await watch(page);
  const pages = ['/', '/tickets', '/tickets/seed_tkt_us_1001', '/tickets/new', '/customers', '/pos', '/sales/register', '/sales/invoices', '/inventory', '/reports', '/reports/sales', '/settings/billing', '/settings/imports', '/settings/staff', '/profile/security', '/customers/import', '/tickets/import',
    '/print/tickets/seed_tkt_us_1001/intake_receipt', '/print/tickets/seed_tkt_us_1001/device_label', ...(invoice ? [`/print/invoices/${invoice}`] : [])];
  const seen: string[] = [];
  for (const p of pages) {
    const r = await page.goto(p);
    seen.push(`${r?.status()} ${p}`);
    await page.waitForLoadState('networkidle');
    await page.waitForTimeout(300);
  }
  test.info().annotations.push({ type: 'pages', description: seen.join(' | ') });
  expect(problems, problems.join('\n')).toEqual([]);
  // Sanity: the watcher does see a violation (an image from a foreign host is refused by img-src and logged).
  await page.goto('/tickets');
  await page.evaluate(() => {
    const img = document.createElement('img');
    img.src = 'https://evil.example/x.png';
    document.body.appendChild(img);
  });
  await expect.poll(() => problems.some((p) => /img-src/.test(p))).toBe(true);
});

export { enrol2fa };
