import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ME_WITH_SHOP } from './support/mock-api';
import { VALID_CODE, mockSite } from './support/sprint7';

/** Sprint 7 public side → docs/screens/sprint7/*-{1440x900,1024x768,375x812}.png (spec §2–§4, §6). */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint7/', import.meta.url));

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

export function sprint7Screenshots() {
  mkdirSync(OUT_DIR, { recursive: true });
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 375, height: 812 },
  ]) {
    test.describe(`sprint 7 ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = async (page: Page, name: string, fullPage = true) => {
        await settle(page);
        await page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      };

      for (const [name, path] of [
        ['site-home', '/'],
        ['site-features', '/features'],
        ['site-pricing-us', '/pricing?region=us'],
        ['site-pricing-uk', '/pricing?region=uk'],
        ['site-pricing-pk', '/pricing?region=pk'],
        ['legal-terms', '/legal/terms'],
        ['legal-subprocessors', '/legal/subprocessors'],
        ['early-access', '/early-access'],
        ['help-index', '/help'],
        ['help-category', '/help/c/tickets'],
        ['help-article', '/help/check-in-a-device'],
        ['help-article-gb', '/help/set-up-tax?market=GB'],
        ['help-article-printing', '/help/printing-receipts-and-labels'],
        ['help-whats-new', '/help/whats-new'],
        ['sign-up-code', '/sign-up'],
        ['sign-in', '/sign-in'],
      ] as const) {
        test(name, async ({ page }) => {
          await mockSite(page);
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
          await shot(page, name);
        });
      }

      test('help-search', async ({ page }) => {
        await mockSite(page);
        await page.goto('/help');
        await page.getByRole('searchbox', { name: 'Search help' }).fill('refund');
        await expect(
          page.getByRole('link', { name: /Checkout, split payments and refunds/ }).first(),
        ).toBeVisible();
        await shot(page, 'help-search');
      });

      test('sign-up-account', async ({ page }) => {
        await mockSite(page);
        await page.goto(`/sign-up?code=${VALID_CODE}`);
        await expect(page.getByText('Welcome to the RepairOS pilot')).toBeVisible();
        await shot(page, 'sign-up-account');
      });

      test('early-access-sent', async ({ page }) => {
        await mockSite(page);
        await page.goto('/early-access');
        await page.getByRole('textbox', { name: 'Your name' }).fill('Priya Shah');
        await page.getByRole('textbox', { name: 'Shop name' }).fill('Fix It Camden');
        await page.getByRole('textbox', { name: 'Email' }).fill('priya@fixit.co.uk');
        await page.getByRole('radio', { name: '2–5' }).click();
        await page.getByRole('button', { name: 'Request access' }).click();
        await expect(
          page.getByRole('heading', { name: "Thanks, we'll be in touch." }),
        ).toBeVisible();
        await shot(page, 'early-access-sent');
      });

      if (viewport.width >= 1024) {
        test('contact-support', async ({ page }) => {
          await mockSite(page, { me: ME_WITH_SHOP, sessionCookie: true });
          await page.goto('/?support=1');
          const dialog = page.getByRole('dialog', { name: 'Contact support' });
          await dialog
            .getByRole('textbox', { name: 'Message' })
            .fill('The receipt prints blank on my thermal printer since this morning.');
          await dialog.getByRole('button', { name: 'Expand' }).click();
          await shot(page, 'contact-support', false);
        });
      }
    });
  }
}
