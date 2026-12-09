import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ME_WITH_SHOP, mockApi } from './support/mock-api';

/**
 * Sprint 3 prototypes → docs/screens/sprint3/*.png: the quote panel at 1440×900 and 1024×768, the
 * public status page at 390×844 (phone) and 1024×768.
 */
const OUT_DIR = fileURLToPath(new URL('../../docs/screens/sprint3/', import.meta.url));
const PHOTO = readFileSync(
  fileURLToPath(new URL('../../apps/web/public/prototype/front.jpg', import.meta.url)),
);

async function settle(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
}

async function openQuote(page: Page) {
  await mockApi(page, { me: ME_WITH_SHOP });
  await page.goto('/prototype/quote');
  await expect(page.getByRole('heading', { level: 1, name: 'FIX-2207' })).toBeVisible();
}

/** The app shell scrolls its content region: bring the Quote card to the top of the view. */
async function showQuote(page: Page) {
  await page
    .getByRole('heading', { level: 1 })
    .evaluate((el) => el.scrollIntoView({ block: 'start' }));
}

async function signOn(page: Page, name: RegExp) {
  const pad = page.getByRole('img', { name });
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 30, box.y + box.height * 0.7);
  await page.mouse.down();
  for (const [x, y] of [
    [0.15, 0.3],
    [0.25, 0.75],
    [0.35, 0.25],
    [0.45, 0.7],
    [0.55, 0.35],
    [0.7, 0.6],
    [0.85, 0.4],
  ] as const) {
    await page.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 6 });
  }
  await page.mouse.up();
}

export function sprint3Screenshots() {
  for (const viewport of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 3 quote ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = (page: Page, name: string) =>
        page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png` });

      test('quote: UK, US, PK', async ({ page }) => {
        await openQuote(page);
        await showQuote(page);
        await settle(page);
        await shot(page, 'quote-uk-incl-vat');
        await page.getByRole('radio', { name: 'US · excl. tax' }).click();
        await showQuote(page);
        await settle(page);
        await shot(page, 'quote-us-excl-tax');
        await page.getByRole('radio', { name: 'PK · whole rupees' }).click();
        await showQuote(page);
        await settle(page);
        await shot(page, 'quote-pk-two-rates');
      });

      test('quote: suggestions, edit as front desk and manager, send, out of date', async ({
        page,
      }) => {
        await openQuote(page);
        await page.getByRole('combobox', { name: 'Add a service or part' }).focus();
        await expect(page.getByRole('option', { name: /Back glass replacement/ })).toBeVisible();
        await settle(page);
        await shot(page, 'quote-add-suggestions');
        await page.keyboard.press('Escape');

        await page
          .getByRole('button', { name: 'Actions for Battery replacement – Galaxy S23' })
          .click();
        await page.getByRole('menuitem', { name: /Edit/ }).click();
        const edit = page.getByRole('dialog', { name: 'Edit item' });
        await edit.getByRole('textbox', { name: 'Discount' }).fill('10');
        await edit.getByRole('radio', { name: '%' }).click();
        await edit.getByRole('button', { name: 'Save item' }).click();
        await expect(edit.getByRole('form').getByText('Choose a reason')).toBeVisible();
        await settle(page);
        await shot(page, 'quote-edit-line-manager');
        await page.keyboard.press('Escape');

        await page.getByRole('radio', { name: 'Front desk' }).click();
        await page
          .getByRole('button', { name: 'Actions for Battery replacement – Galaxy S23' })
          .click();
        await page.getByRole('menuitem', { name: /Edit/ }).click();
        await expect(page.getByText('Only owners and managers can change prices')).toBeVisible();
        await settle(page);
        await shot(page, 'quote-edit-line-front-desk');
        await page.keyboard.press('Escape');

        await page.getByRole('button', { name: 'Send quote' }).click();
        await expect(page.getByRole('dialog', { name: 'Send quote Q1' })).toBeVisible();
        await settle(page);
        await shot(page, 'quote-send-dialog');
        await page.getByRole('button', { name: 'Send by SMS' }).click();
        await page
          .getByRole('spinbutton', { name: 'Quantity of Clean water damage from charging port' })
          .fill('2');
        await page.keyboard.press('Enter');
        await expect(page.getByText('Changed since Q1 was sent')).toBeVisible();
        await showQuote(page);
        await settle(page);
        await shot(page, 'quote-out-of-date');
      });

      test('quote: estimate only, empty, locked', async ({ page }) => {
        await openQuote(page);
        await page.getByRole('radio', { name: 'Estimate only' }).click();
        await showQuote(page);
        await settle(page);
        await shot(page, 'quote-estimate-only');
        await page.getByRole('radio', { name: 'Closed' }).click();
        await showQuote(page);
        await settle(page);
        await shot(page, 'quote-locked');
      });

      test('quote: record approval in person with a signature', async ({ page }) => {
        await openQuote(page);
        await page.getByRole('button', { name: 'Record approval' }).click();
        const dialog = page.getByRole('dialog', { name: 'Record the customer’s answer' });
        await dialog.getByRole('radio', { name: 'In person' }).click();
        await dialog.getByRole('textbox', { name: 'Note' }).fill('Ali approved at the counter');
        await signOn(page, /Customer signature/);
        await expect(page.getByRole('img', { name: /signed/ })).toBeVisible();
        await settle(page);
        await shot(page, 'quote-record-approval-signature');
      });

      test('photos: grid, upload progress and a failed upload with Retry', async ({ page }) => {
        await openQuote(page);
        await page
          .getByRole('heading', { name: 'Photos' })
          .evaluate((el) => el.scrollIntoView({ block: 'start' }));
        const files = page.locator('input[type="file"]:not([capture])');
        await files.setInputFiles([
          { name: 'front.jpg', mimeType: 'image/jpeg', buffer: PHOTO },
          { name: 'back-fail.jpg', mimeType: 'image/jpeg', buffer: PHOTO },
          { name: 'invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF') },
        ]);
        await expect(
          page.getByText('Upload interrupted. Check the Wi-Fi and try again.'),
        ).toBeVisible();
        await page
          .getByRole('list', { name: 'Uploads' })
          .evaluate((el) => el.scrollIntoView({ block: 'end' }));
        await settle(page);
        await shot(page, 'photos-upload-retry');
      });
    });
  }

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1024, height: 768 },
  ]) {
    test.describe(`sprint 3 status page ${viewport.width}x${viewport.height}`, () => {
      test.use({ viewport, deviceScaleFactor: 1 });
      const suffix = `${viewport.width}x${viewport.height}`;
      const shot = (page: Page, name: string, fullPage = true) =>
        page.screenshot({ path: `${OUT_DIR}${name}-${suffix}.png`, fullPage });
      const open = async (page: Page, q: string) => {
        await page.goto(`/prototype/status?${q}`);
        await settle(page);
      };

      test('status page: quote pending, approve, thanks', async ({ page }) => {
        await open(page, 'state=pending&market=GB');
        await shot(page, 'status-quote-pending-uk');
        await page.getByRole('button', { name: 'Approve quote' }).click();
        await page.getByRole('button', { name: 'Confirm approval' }).click();
        await page
          .getByRole('form', { name: 'Approve quote' })
          .evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await settle(page);
        await shot(page, 'status-approve-form', false);
        await page.getByRole('checkbox', { name: /I approve this repair/ }).check();
        await page.getByRole('button', { name: 'Confirm approval' }).click();
        await expect(page.getByText('Thanks – Fix It Phones has been told.')).toBeVisible();
        await settle(page);
        await shot(page, 'status-approved-thanks', false);
      });

      test('status page: PK, US, other states', async ({ page }) => {
        await open(page, 'state=pending&market=PK');
        await shot(page, 'status-quote-pending-pk');
        await open(page, 'state=pending&market=US');
        await shot(page, 'status-quote-pending-us');
        await page.getByRole('button', { name: 'Decline' }).click();
        await page
          .getByRole('form', { name: 'Decline quote' })
          .evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await settle(page);
        await shot(page, 'status-decline-form', false);
        for (const state of [
          'ready',
          'superseded',
          'expired',
          'collected',
          'link-expired',
          'invalid',
        ]) {
          await open(page, `state=${state}&market=GB`);
          await shot(page, `status-${state}`);
        }
      });
    });
  }
}
