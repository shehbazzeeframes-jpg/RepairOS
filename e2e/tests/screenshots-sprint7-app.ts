import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GOOD_CODE, batchFixture, mockSprint7 } from './support/sprint7-app';

/** Sprint 7 in-app screens → docs/screens/sprint7/*.png at 1440×900 and 1024×768 (mocked API). */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint7/', import.meta.url));

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

const CSV = { name: 'customers.csv', mimeType: 'text/csv', buffer: Buffer.from('Name,Mobile\nJane Smith,07700 900123\n') };

export function sprint7AppScreenshots() {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 7 app ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = async (page: Page, name: string, fullPage = true) => {
        await settle(page);
        await page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      };

      test('security page and enrolment', async ({ page }) => {
        await mockSprint7(page);
        await page.goto('/profile/security');
        await expect(page.getByRole('table', { name: 'Your sessions' })).toBeVisible();
        await shot(page, 'profile-security');
        await page.getByRole('button', { name: 'Turn on two-step verification' }).click();
        const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog'));
        await dialog.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
        await dialog.getByRole('button', { name: 'Continue' }).click();
        await expect(dialog.getByRole('img', { name: /QR code/ })).toBeVisible();
        await shot(page, 'two-step-enrol-scan', false);
        await dialog.getByRole('button', { name: 'Next' }).click();
        await dialog.getByLabel('6-digit code from the app').fill(GOOD_CODE);
        await expect(dialog.getByLabel("I've saved my backup codes")).toBeVisible();
        await shot(page, 'two-step-enrol-backup-codes', false);
      });

      test('sign-in code step', async ({ page }) => {
        await mockSprint7(page, { world: { signedIn: false, twoFactorEnabled: true } });
        await page.goto('/sign-in');
        await page.getByLabel('Email').fill('alex@fixitphones.co.uk');
        await page.getByLabel('Password').fill('correct horse');
        await page.getByRole('button', { name: 'Sign in' }).click();
        await expect(page.getByRole('heading', { name: 'Enter your code' })).toBeVisible();
        await shot(page, 'sign-in-two-step');
      });

      test('customer import steps', async ({ page }) => {
        await mockSprint7(page);
        await page.goto('/customers/import');
        await expect(page.getByRole('heading', { level: 1, name: 'Import customers and devices' })).toBeVisible();
        await shot(page, 'import-upload');
        await page.locator('input[type=file]').setInputFiles(CSV);
        await expect(page.getByRole('table', { name: 'Match columns' })).toBeVisible();
        await shot(page, 'import-match-columns');
        await page.getByRole('button', { name: 'Check rows' }).click();
        await expect(page.getByRole('table', { name: 'Dry-run rows' })).toBeVisible();
        await shot(page, 'import-dry-run');
        await page.getByRole('button', { name: 'Import 115 rows' }).click();
        await page.getByRole('alertdialog').getByRole('button', { name: 'Import' }).click();
        await expect(page.getByRole('heading', { name: /customers imported/ })).toBeVisible({ timeout: 15_000 });
        await shot(page, 'import-done');
      });

      test('open repairs status mapping', async ({ page }) => {
        await mockSprint7(page);
        await page.goto('/tickets/import');
        await expect(page.getByRole('heading', { level: 1, name: 'Import open repairs' })).toBeVisible();
        await page.locator('input[type=file]').setInputFiles({ ...CSV, name: 'tickets.csv' });
        await expect(page.getByRole('heading', { level: 2, name: 'Match your statuses' })).toBeVisible();
        await shot(page, 'import-tickets-statuses');
      });

      test('imports history, detail and undo', async ({ page }) => {
        await mockSprint7(page, { world: { batches: [batchFixture(), batchFixture({ id: 'imp_2', kind: 'tickets', fileName: 'repairs.csv', createdCount: 16, ticketNumbers: { from: 1043, to: 1058, fromLabel: 'T-1043', toLabel: 'T-1058' }, errorCount: 0, status: 'COMPLETED' })] } });
        await page.goto('/settings/imports');
        await expect(page.getByRole('table', { name: 'Imports' })).toBeVisible();
        await shot(page, 'settings-imports');
        await page.goto('/settings/imports/imp_1');
        await expect(page.getByRole('heading', { level: 1, name: /Customer import/ })).toBeVisible();
        await shot(page, 'import-detail');
        await page.getByRole('button', { name: 'Undo import' }).click();
        await expect(page.getByRole('alertdialog')).toBeVisible();
        await shot(page, 'import-undo', false);
      });

      test('help panel, what is new and contact support', async ({ page }) => {
        await mockSprint7(page);
        await page.goto('/customers/import');
        await page.getByRole('button', { name: 'Help for this page' }).click();
        await expect(page.getByRole('heading', { name: 'Before you start' })).toBeVisible();
        await shot(page, 'help-panel', false);
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'Help, new updates' }).click();
        await shot(page, 'help-menu', false);
        await page.getByRole('menuitem', { name: /What's new/ }).click();
        await expect(page.getByRole('dialog', { name: "What's new" })).toBeVisible();
        await shot(page, 'whats-new', false);
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: /Help/ }).first().click();
        await page.getByRole('menuitem', { name: 'Contact support' }).click();
        await expect(page.getByRole('dialog', { name: 'Contact support' })).toBeVisible();
        await shot(page, 'app-contact-support', false);
      });

      test('dashboard: welcome, 2FA prompt, announcement and email banner', async ({ page }) => {
        await mockSprint7(page, {
          world: { welcomeSeenAt: null, emailVerified: false },
          dashboard: { gettingStarted: { dismissed: false, items: [{ key: 'shop_details', done: true }, { key: 'watch_tour', done: false }, { key: 'import_customers', done: false, skipped: true }, { key: 'two_factor', done: false }, { key: 'subscribe', done: false }] } },
        });
        await page.goto('/');
        await expect(page.getByRole('dialog', { name: /Welcome to RepairOS/ })).toBeVisible();
        await shot(page, 'welcome-dialog', false);
        await page.getByRole('button', { name: 'Show me around later' }).click();
        await expect(page.getByRole('heading', { level: 2, name: 'Getting started' })).toBeVisible();
        await shot(page, 'dashboard-sprint7');
      });

      test('settings general usage data', async ({ page }) => {
        await mockSprint7(page);
        await page.goto('/settings/general');
        await settle(page);
        await shot(page, 'settings-general-usage');
      });
    });
  }
}
