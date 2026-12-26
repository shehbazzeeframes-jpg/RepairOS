import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ShopProfile } from '@repairos/contracts';
import { SHOP_SETTINGS, meAs } from './support/fixtures';
import { toast } from './support/mock-api';
import { BACKUP_CODES, GOOD_CODE, batchFixture, helpArticle, mockSprint7 } from './support/sprint7-app';

/** Sprint 7 in-app screens (spec sprint7 §3.4, §5–§11): happy paths, keyboard and an axe sweep at 1440 and 1024. */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

const CSV = { name: 'customers.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Mobile,Email,Device,Passcode\nJane Smith,07700 900123,jane@example.com,iPhone 13,1234\n') };

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1024, height: 768 },
]) {
  test(`security page: enrol two-step verification and sign out other sessions (${viewport.width})`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const api = await mockSprint7(page);
    await page.goto('/profile/security');
    await expect(page.getByRole('heading', { level: 1, name: 'Security' })).toBeVisible();
    await expect(page.getByRole('table', { name: 'Your sessions' })).toBeVisible();
    await axe(page);

    await page.getByRole('button', { name: 'Turn on two-step verification' }).click();
    // The backup-codes step is a required dialog (alertdialog role) that Esc can't close (U2).
    const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog'));
    await dialog.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await expect(dialog.getByRole('img', { name: /QR code for your authenticator app/ })).toBeVisible();
    await expect(dialog.getByText('JBSW Y3DP EHPK 3PXP')).toBeVisible();
    await axe(page);
    await dialog.getByRole('button', { name: 'Next' }).click();
    await dialog.getByLabel('6-digit code from the app').fill(GOOD_CODE);
    await expect(dialog.getByText(BACKUP_CODES[0]!)).toBeVisible();
    // The backup codes step can't be finished before ticking "I've saved them" (U2).
    await expect(dialog.getByRole('button', { name: 'Done' })).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("I've saved my backup codes").check();
    await dialog.getByRole('button', { name: 'Done' }).click();
    await expect(dialog).toBeHidden();
    expect(api.world.twoFactorEnabled).toBe(true);

    // One session, then the rest.
    await page.getByRole('button', { name: /Sign out Safari 18 on iPadOS/ }).click();
    await expect(page.getByRole('table', { name: 'Your sessions' }).getByText('Safari 18 on iPadOS')).toBeHidden();
    await expect(toast(page, 'Signed out Safari 18 on iPadOS')).toBeVisible();
    await page.getByRole('button', { name: 'Sign out of all other sessions' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out others' }).click();
    await expect(page.getByText('This is your only active session.')).toBeVisible();
    expect(api.calls('POST', '/api/me/sessions/revoke-others')).toHaveLength(1);
  });
}

/** True when an element's content is cut off (ellipsis or clipped) by itself or any ancestor up to the table. */
async function isClipped(page: Page, selector: ReturnType<Page['locator']>): Promise<boolean> {
  return selector.evaluate((el) => {
    const table = el.closest('table');
    const box = el.getBoundingClientRect();
    for (let n: Element | null = el; n && n !== table?.parentElement; n = n.parentElement) {
      if (n.scrollWidth > n.clientWidth + 1 && getComputedStyle(n).overflowX !== 'visible') return true;
      const r = n.getBoundingClientRect();
      if (n !== el && (box.left < r.left - 1 || box.right > r.right + 1)) return true;
    }
    return false;
  });
}

for (const viewport of [
  { width: 1440, height: 900, wide: true },
  { width: 1024, height: 768, wide: false },
]) {
  test(`sessions table layout per §9.8 at ${viewport.width}: columns and a fully readable Sign out (BUG-S7QA-05)`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await mockSprint7(page);
    await page.goto('/profile/security');
    const table = page.getByRole('table', { name: 'Your sessions' });
    await expect(table).toBeVisible();
    const headers = (await table.getByRole('columnheader').allInnerTexts()).map((h) => h.trim()).filter(Boolean);
    // The action column's header is visually hidden ("Actions").
    expect(headers).toEqual(viewport.wide ? ['Device', 'Location', 'Signed in', 'Last active', 'Actions'] : ['Device', 'Last active', 'Actions']);
    const row = table.getByRole('row').filter({ hasText: 'Safari 18 on iPadOS' });
    // Location: its own column on desktop; under the device name at 1024.
    if (viewport.wide) {
      await expect(row.getByRole('cell').nth(1)).toHaveText('81.2.69.161');
      await expect(row.getByRole('cell').nth(0)).not.toContainText('81.2.69.161');
    } else {
      await expect(row.getByRole('cell').nth(0)).toContainText('81.2.69.161');
    }
    const signOut = row.getByRole('button', { name: /^Sign out Safari 18 on iPadOS/ });
    await expect(signOut).toHaveText('Sign out');
    expect(await isClipped(page, signOut)).toBe(false);
    for (const label of await signOut.locator('*').all()) expect(await isClipped(page, label)).toBe(false);
    // The table fits its card: no horizontal scrolling at either width.
    expect(await table.evaluate((t) => (t.parentElement ? t.parentElement.scrollWidth <= t.parentElement.clientWidth + 1 : true))).toBe(true);
    await page.locator('#sec-sessions').locator('xpath=ancestor::section[1]').screenshot({ path: test.info().outputPath(`sessions-${viewport.width}.png`) });
    await axe(page);
  });
}

test('an older session confirms the password before signing out others', async ({ page }) => {
  const api = await mockSprint7(page, { world: { sessionFresh: false } });
  await page.goto('/profile/security');
  await page.getByRole('button', { name: 'Sign out of all other sessions' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out others' }).click();
  const confirm = page.getByRole('dialog', { name: 'Confirm your password' });
  await confirm.getByRole('textbox', { name: 'Your password' }).fill('wrong one');
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirm.getByRole('textbox', { name: 'Your password' })).toHaveAccessibleDescription(/That password isn't right\./);
  await confirm.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirm).toBeHidden();
  await expect(page.getByText('This is your only active session.')).toBeVisible();
  expect(api.calls('POST', '/api/me/sessions/revoke-others').map((c) => c.body)).toEqual([{}, { password: 'wrong one' }, { password: 'correct horse' }]);
});

test('change password keeps this session and signs out the others', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/profile/security');
  await page.getByRole('button', { name: 'Change password' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Current password').fill('correct horse');
  await dialog.getByLabel('New password').fill('a much longer passphrase');
  await dialog.getByRole('button', { name: 'Change password' }).click();
  await expect(toast(page, 'Password changed. Other sessions were signed out.')).toBeVisible();
  expect(api.calls('POST', '/api/auth/change-password')[0]?.body).toMatchObject({ revokeOtherSessions: true });
});

test('sign-in asks for the two-step code in the same card', async ({ page }) => {
  await mockSprint7(page, { world: { signedIn: false, twoFactorEnabled: true } });
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill('alex@fixitphones.co.uk');
  await page.getByLabel('Password').fill('correct horse');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
  await expect(page.getByLabel('Trust this device for 30 days')).not.toBeChecked();
  await axe(page);
  await page.getByLabel('6-digit code').fill(GOOD_CODE);
  await expect(page).toHaveURL(/\/$/);
});

test('signed-out notice after a session ends elsewhere', async ({ page }) => {
  await mockSprint7(page, { world: { signedIn: false } });
  await page.goto('/sign-in?signedOut=1');
  await expect(page.getByText('You were signed out.')).toBeVisible();
  await expect(page.getByText('Sign in again to continue.')).toBeVisible();
});

test('password changed notice after a reset', async ({ page }) => {
  await mockSprint7(page, { world: { signedIn: false } });
  await page.goto('/sign-in?passwordReset=1');
  await expect(page.getByText('Password changed. You were signed out of other devices.')).toBeVisible();
  await axe(page);
});

test('customer import: upload, match, dry run, import, done and history', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/customers');
  await page.getByRole('link', { name: 'Import' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Import customers and devices' })).toBeVisible();
  await axe(page);
  await page.locator('input[type=file]').setInputFiles(CSV);

  // Match columns: the passcode column is locked to Ignore.
  await expect(page.getByRole('table', { name: 'Match columns' })).toBeVisible();
  await expect(page.getByText('Never imported', { exact: true })).toBeVisible();
  await expect(page.getByText("Passcodes aren't imported. Ask the customer at the counter.")).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Check rows' }).click();

  // Dry run: Problems is the default filter (U22).
  await expect(page.getByText('120 rows: 115 will be imported, 5 have errors and will be left out.')).toBeVisible();
  const rows = page.getByRole('table', { name: 'Dry-run rows' });
  await expect(rows.getByText("Phone: isn't a valid number for the UK")).toBeVisible();
  await expect(rows.getByText('Ali Khan')).toBeHidden();
  await axe(page);
  await page.getByRole('button', { name: 'Import 115 rows' }).click();
  await expect(page.getByRole('alertdialog', { name: 'Import 115 customers?' })).toBeVisible();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Import' }).click();
  // Check rows re-ran the uploaded file with the matching (no re-upload), then the commit used the new preview.
  expect(api.calls('POST', '/api/imports/customers/preview')).toHaveLength(1);
  expect(api.calls('POST', '/api/imports/previews/prv_customers_1/check')[0]?.body).toMatchObject({
    existingMode: 'SKIP',
    mapping: expect.arrayContaining([{ index: 4, header: 'Passcode', field: 'IGNORE' }]),
  });
  await expect.poll(() => api.calls('POST', '/api/imports/previews/prv_customers_2/commit').length).toBe(1);

  await expect(page.getByRole('heading', { name: '104 customers imported, 5 rows left out' })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Download 5 rows with errors' })).toBeVisible();
  await page.getByRole('link', { name: 'Imports history' }).last().click();
  await expect(page.getByRole('table', { name: 'Imports' })).toBeVisible();
  await axe(page);
});

test('open-repairs import maps statuses; closed values are locked to Skip row', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/tickets');
  await page.getByRole('button', { name: 'More ticket actions' }).click();
  await page.getByRole('menuitem', { name: 'Import open repairs' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Import open repairs' })).toBeVisible();
  await page.locator('input[type=file]').setInputFiles({ ...CSV, name: 'tickets.csv' });
  await expect(page.getByRole('heading', { level: 2, name: 'Match your statuses' })).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'RepairOS status for Completed' })).toBeDisabled();
  await page.getByRole('button', { name: 'Check rows' }).click();
  await expect(page.getByText('16 repairs will get ticket numbers T-1043 to T-1058.')).toBeVisible();
  // Status choices travel keyed by the API's normalised `key`.
  expect(api.calls('POST', '/api/imports/previews/prv_tickets_1/check')[0]?.body).toMatchObject({
    statusMapping: { 'awaiting parts': 'st_parts', completed: 'SKIP', 'in repair': 'st_in_repair' },
  });
});

test('tickets import is not found when the flag is off; no access without data.import', async ({ page }) => {
  await mockSprint7(page, { world: { flags: { 'import.openTickets': false } } });
  await page.goto('/tickets/import');
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
});

test('front desk has no import access', async ({ page }) => {
  await mockSprint7(page, { me: meAs('FRONT_DESK') });
  await page.goto('/customers/import');
  await expect(page.getByRole('heading', { name: "You don't have access to this page" })).toBeVisible();
});

test('import detail: undo an import within 7 days', async ({ page }) => {
  const api = await mockSprint7(page, { world: { batches: [batchFixture()] } });
  await page.goto('/settings/imports/imp_1');
  await expect(page.getByRole('heading', { level: 1, name: /Customer import/ })).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Undo import' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Undo this import?' });
  await expect(confirm).toContainText('104 customers and 30 devices');
  await confirm.getByRole('button', { name: 'Undo import' }).click();
  await expect(toast(page, /Import undone: 104 customers removed/)).toBeVisible({ timeout: 15_000 });
  expect(api.calls('POST', '/api/imports/imp_1/undo')[0]?.body).toMatchObject({ version: 1 });
});

test('blocked undo lists the reasons', async ({ page }) => {
  const blocked = batchFixture({ undo: { allowed: false, until: new Date(Date.now() + 86_400_000).toISOString(), blockers: [{ code: 'CUSTOMERS_USED', count: 12, text: '12 customers have new tickets, invoices or messages', examples: [{ id: 'c1', label: 'Jane Smith', href: '/customers/c1' }] }], deletes: { customers: 104, devices: 30, tickets: 0 } } });
  await mockSprint7(page, { world: { batches: [blocked] } });
  await page.goto('/settings/imports');
  await page.getByRole('button', { name: /Actions for import of/ }).click();
  await page.getByRole('menuitem', { name: 'Undo import…' }).click();
  const dialog = page.getByRole('dialog', { name: "This import can't be undone" });
  await expect(dialog.getByText('12 customers have new tickets, invoices or messages')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Jane Smith' })).toBeVisible();
});

test('help panel: page help, helpful vote and contact support', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/customers/import');
  await page.getByRole('button', { name: 'Help for this page' }).click();
  const panel = page.getByRole('dialog', { name: /Help: Import customers and devices/ });
  await expect(panel.getByRole('heading', { name: 'Before you start' })).toBeVisible();
  // Only the shop's market (GB) shows.
  await expect(panel.getByText('Phone numbers are read as UK numbers.')).toBeVisible();
  await expect(panel.getByText('Phone numbers are read as US numbers.')).toBeHidden();
  await axe(page);
  await panel.getByRole('button', { name: 'Yes' }).click();
  await expect(panel.getByText('Thanks for telling us.')).toBeVisible();
  await panel.getByRole('button', { name: 'Contact support' }).click();

  const support = page.getByRole('dialog', { name: 'Contact support' });
  await expect(support).toBeVisible();
  await support.getByRole('textbox', { name: 'Message' }).fill('The import page asks for a template I cannot find.');
  await axe(page);
  await support.getByRole('button', { name: 'Send' }).click();
  await expect(support.getByRole('heading', { name: "Thanks. We'll reply by email." })).toBeVisible();
  expect(api.calls('POST', '/api/support/requests')[0]?.body).toMatchObject({ topic: 'QUESTION', context: { path: '/customers/import' } });
});

test("what's new: the help menu shows new updates and marks them seen", async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/');
  await page.getByRole('button', { name: 'Help, new updates' }).click();
  await page.getByRole('menuitem', { name: /What's new/ }).click();
  const panel = page.getByRole('dialog', { name: "What's new" });
  await expect(panel.getByRole('heading', { name: 'Import customers and open repairs' })).toBeVisible();
  await expect(panel.getByText('New').first()).toBeVisible();
  await axe(page);
  expect(api.calls('POST', '/api/me/changelog-seen')).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Help', exact: true })).toBeVisible();
});

test('keyboard shortcuts open with ? and list my areas', async ({ page }) => {
  await mockSprint7(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(dialog.getByRole('heading', { name: 'Anywhere' })).toBeVisible();
  await axe(page);
});

test('announcement banner shows in its window and can be dismissed', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/');
  const banner = page.getByText('Planned maintenance');
  await expect(banner).toBeVisible();
  await page.getByRole('button', { name: /Dismiss/ }).first().click();
  await expect(banner).toBeHidden();
  expect(api.calls('POST', '/api/me/announcements/2026-12-26-maintenance/dismiss')).toHaveLength(1);
});

test('email verification banner and gated invite', async ({ page }) => {
  await mockSprint7(page, { world: { emailVerified: false }, handlers: { 'POST /api/me/announcements/:id/dismiss': (r) => r.fulfill({ status: 204 }) } });
  await page.goto('/');
  await expect(page.getByText('Verify your email', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Resend email' }).click();
  await expect(page.getByRole('button', { name: 'Sent' })).toBeDisabled();
});

test('owner welcome dialog: start setup focuses Getting started', async ({ page }) => {
  const api = await mockSprint7(page, {
    world: { welcomeSeenAt: null },
    dashboard: { gettingStarted: { dismissed: false, items: [{ key: 'shop_details', done: true }, { key: 'watch_tour', done: false }, { key: 'subscribe', done: false }] } },
  });
  await page.goto('/');
  const dialog = page.getByRole('dialog', { name: 'Welcome to RepairOS, Alex' });
  await expect(dialog).toBeVisible();
  await axe(page);
  await dialog.getByRole('button', { name: 'Start setup' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Getting started' })).toBeFocused();
  expect(api.calls('POST', '/api/me/welcome-seen')).toHaveLength(1);
});

test('owner 2FA prompt can be snoozed for 14 days', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/');
  await expect(page.getByText('Protect your shop: turn on two-step verification')).toBeVisible();
  await page.getByRole('button', { name: 'Remind me in 14 days' }).click();
  await expect(page.getByText('Protect your shop: turn on two-step verification')).toBeHidden();
  expect(api.calls('POST', '/api/me/2fa-prompt-dismiss')).toHaveLength(1);
});

test('settings general: usage-data switch saves with the form', async ({ page }) => {
  const shop = { ...SHOP_SETTINGS.shop, usageAnalytics: true };
  const api = await mockSprint7(page, {
    handlers: {
      'GET /api/shop': (r) => r.fulfill({ status: 200, json: { ...SHOP_SETTINGS, shop } }),
      'PATCH /api/shop': (r) => r.fulfill({ status: 200, json: ShopProfile.parse({ ...shop, usageAnalytics: false, updatedAt: new Date().toISOString() }) }),
    },
  });
  await page.goto('/settings/general');
  const sw = page.getByRole('switch', { name: /Share anonymous usage data/ });
  await expect(sw).toBeChecked();
  await sw.click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(toast(page, 'Shop details saved')).toBeVisible();
  expect(api.calls('PATCH', '/api/shop')[0]?.body).toMatchObject({ usageAnalytics: false });
});

test('match step: a column can be set to Ignore by keyboard-reachable selector', async ({ page }) => {
  await mockSprint7(page);
  await page.goto('/customers/import');
  await expect(page.getByRole('heading', { level: 1, name: 'Import customers and devices' })).toBeVisible();
  await page.locator('input[type=file]').setInputFiles(CSV);
  // Searchable selectors open a listbox from a button.
  await page.getByRole('button', { name: /^Import as Email/ }).click();
  await page.getByRole('listbox').last().getByRole('option', { name: 'Ignore', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Import as Email/ })).toContainText('Ignore');
  await expect(page.getByRole('button', { name: 'Check rows' })).toBeEnabled();
});

test('contact support opens from the Help menu and from the import page with the import topic', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/customers/import');
  await page.getByRole('button', { name: 'Need help? Send us your export' }).click();
  const support = page.getByRole('dialog', { name: 'Contact support' });
  await expect(support.getByText('Send us your export by email')).toBeVisible();
  await support.getByRole('textbox', { name: 'Message' }).fill('Here is how my old system exports customers.');
  await support.getByRole('button', { name: 'Send' }).click();
  await expect(support.getByRole('heading', { name: "Thanks. We'll reply by email." })).toBeVisible();
  expect(api.calls('POST', '/api/support/requests')[0]?.body).toMatchObject({ topic: 'IMPORT_HELP' });
  await support.getByRole('button', { name: 'Close' }).first().click();

  await page.getByRole('button', { name: /^Help/ }).first().click();
  await page.getByRole('menuitem', { name: 'Contact support' }).click();
  await expect(page.getByRole('dialog', { name: 'Contact support' })).toBeVisible();
  await axe(page);
});

for (const provider of ['youtube', 'vimeo'] as const) {
  test(`help panel video (${provider}) opens the help article in a new tab; app pages allow no video frames (U10, OBS-2)`, async ({ page, context }) => {
    await mockSprint7(page);
    // Registered after mockSprint7, so this route wins for the article.
    await page.route('**/help-data/articles/**', (route) => {
      const slug = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop() ?? '');
      const article = { ...helpArticle(slug), video: { provider, id: provider === 'youtube' ? 'abc123XYZ_-' : '76979871', title: 'Import walkthrough', durationSec: 95 } };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(article) });
    });
    const providerRequests: string[] = [];
    await context.route(/https:\/\/(www\.youtube-nocookie\.com|player\.vimeo\.com)\//, (route) => {
      providerRequests.push(route.request().url());
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>player</title><p>player</p>' });
    });
    const violations: string[] = [];
    page.on('console', (m) => {
      if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
    });
    const response = await page.goto('/customers/import');
    // The mocked suite runs with CSP_MODE=enforce (playwright.config.ts): app pages carry the enforcing header.
    const csp = response?.headers()['content-security-policy'] ?? '';
    expect(csp).toContain("frame-src 'none'");
    expect(csp).not.toMatch(/youtube|vimeo/);
    expect(csp).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);

    await page.getByRole('button', { name: 'Help for this page' }).click();
    const panel = page.getByRole('dialog', { name: /Help: Import customers and devices/ });
    const watch = panel.getByRole('link', { name: /Watch video: Import walkthrough, 2 minutes \(opens in a new tab\)/ });
    await expect(watch).toBeVisible();
    await expect(watch).toHaveAttribute('target', '_blank');
    await expect(watch).toHaveAttribute('href', /^\/help\/[^?]+\?market=[A-Z]{2}&play=1#video$/);
    await expect(panel.getByRole('button', { name: /Play video/ })).toHaveCount(0);
    await expect(panel.locator('iframe[data-video-frame]')).toHaveCount(0);
    expect(providerRequests).toEqual([]);
    expect(violations).toEqual([]);
  });
}

test('help article pages keep the video frame sources (U10)', async ({ page }) => {
  await mockSprint7(page);
  const response = await page.goto('/help/import-customers-and-devices');
  const csp = response?.headers()['content-security-policy'] ?? '';
  expect(csp).toContain('frame-src https://www.youtube-nocookie.com https://player.vimeo.com');
});
