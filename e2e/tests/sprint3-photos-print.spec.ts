import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { PrintLogInput } from '@repairos/contracts';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { mockSprint2 } from './support/sprint2';
import { photo } from './support/sprint3';

/** Photos card, print menu and preview, scan anywhere (spec sprint3 §5, §7, §8). */

const MEDIA = join(dirname(fileURLToPath(import.meta.url)), 'support', 'media');
/**
 * A scanner burst: every key within a millisecond, like a USB/Bluetooth scanner (keyboard.type can
 * leave > 60 ms gaps on a loaded CI machine, which is typing, not a scan).
 */
async function scan(page: import('@playwright/test').Page, text: string) {
  await page.evaluate((value) => {
    (document.activeElement as HTMLElement | null)?.blur();
    const target = document.body;
    for (const key of [...value, 'Enter'])
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  }, text);
}

const jpg = (name: string) => ({ name, mimeType: 'image/jpeg', buffer: readFileSync(join(MEDIA, 'front.jpg')) });

test('photos: upload through the API, a dropped connection offers Retry, visibility toggle, lightbox', async ({ page }) => {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  api.s3.attachments.tkt_1042 = [photo('att_a', { caption: 'Crack, top left' })];
  api.s3.failFirstUploadOf = 'fail';
  await page.goto('/tickets/tkt_1042');
  const card = page.getByRole('region', { name: /^Photos/ });
  await expect(card.getByRole('heading', { name: 'Photos (1)' })).toBeVisible();

  await page.locator('input[type=file][capture]').setInputFiles([jpg('front.jpg'), jpg('fail-back.jpg')]);
  await expect(card.getByText('Upload interrupted. Check the Wi-Fi and try again.')).toBeVisible();
  await expect(card.getByRole('heading', { name: 'Photos (2)' })).toBeVisible();
  await card.getByRole('button', { name: 'Retry fail-back.jpg' }).click();
  await expect(card.getByRole('heading', { name: 'Photos (3)' })).toBeVisible();
  await expect(card.getByRole('list', { name: 'Uploads' })).toHaveCount(0);

  // A file that isn't a photo is refused before upload with a plain reason.
  await page.locator('input[type=file][capture]').setInputFiles({ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF') });
  await expect(card.getByText('One file wasn’t added')).toBeVisible();
  await expect(card.getByText('invoice.pdf: Only photos (JPEG, PNG or WebP)')).toBeVisible();

  // Optimistic visibility change.
  await card.getByRole('button', { name: 'Actions for Photo 1 of T-1042' }).click();
  await page.getByRole('menuitem', { name: /Show to customer/ }).click();
  await expect(toast(page, 'Shown on the status page')).toBeVisible();
  await expect(card.getByText('Customer', { exact: true }).first()).toBeVisible();

  // Lightbox opens on the tile and closes with Esc.
  await card.getByRole('button', { name: 'Photo 1 of T-1042', exact: true }).click();
  await expect(page.getByRole('dialog').getByText(/Crack, top left/)).toBeVisible();
  await page.keyboard.press('Escape');
});

test('print menu opens the preview; the preview prints once, logs once, and sizes the thermal roll', async ({ page, context }) => {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  await context.addInitScript(() => {
    window.print = () => {
      const top = window.top as unknown as { __printed?: number };
      top.__printed = (top.__printed ?? 0) + 1;
    };
  });
  await page.goto('/tickets/tkt_1042');
  await page.getByRole('heading', { level: 1 }).click();
  // P opens the Print menu (the scan detector replays the key within 60 ms).
  await page.keyboard.press('p');
  await expect(page.getByRole('menuitem', { name: /Intake receipt 80 mm/ })).toBeVisible();
  const popup = context.waitForEvent('page');
  await page.getByRole('menuitem', { name: /Intake receipt 80 mm/ }).click();
  const opened = await popup;
  expect(opened.url()).toContain('/print/tickets/tkt_1042/intake_receipt?format=THERMAL_80');
  await opened.close();

  await page.goto('/print/tickets/tkt_1042/intake_receipt?format=THERMAL_80');
  await expect(page.getByRole('heading', { level: 1, name: 'Intake receipt T-1042' })).toBeVisible();
  const frame = page.locator('iframe[title="Intake receipt preview"]');
  await expect(frame).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __printed?: number }).__printed ?? 0)).toBe(1);
  // Measured, then re-rendered with the roll's length (not the 297 mm default).
  const doc = await frame.getAttribute('srcdoc');
  expect(doc).toContain('80mm');
  expect(doc).not.toContain('80mm 297mm');
  expect(api.s3.printLogs).toHaveLength(1);
  expect(PrintLogInput.safeParse(api.s3.printLogs[0]).success).toBe(true);
  expect(api.s3.printLogs[0]).toMatchObject({ document: 'intake_receipt', format: 'THERMAL_80', copies: 1 });

  // Switching to A4 re-renders without logging again.
  await page.getByRole('radio', { name: 'A4' }).click();
  await expect.poll(async () => (await frame.getAttribute('srcdoc'))?.includes('size:A4') || (await frame.getAttribute('srcdoc'))?.includes('210mm')).toBeTruthy();
  expect(api.s3.printLogs).toHaveLength(1);
});

test('scan anywhere opens the ticket, but never steals typing in a field', async ({ page }) => {
  await mockSprint2(page, { me: ME_WITH_SHOP });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await scan(page, 'T-1042');
  await expect(page).toHaveURL(/\/tickets\/tkt_1042$/);
  await expect(toast(page, 'Opened T-1042 (scanned)')).toBeVisible();

  // Typing into a field is never held: the check-in customer search keeps what was typed.
  await page.goto('/tickets/new');
  const search = page.getByRole('combobox', { name: 'Find customer' });
  await expect(search).toBeFocused();
  await page.keyboard.type('T-1042');
  await expect(search).toHaveValue('T-1042');
  await expect(page).toHaveURL(/\/tickets\/new/);
});

test('a scanned label with no ticket says so', async ({ page }) => {
  await mockSprint2(page, { me: ME_WITH_SHOP });
  await page.goto('/customers');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await scan(page, 'T-9999');
  // Sprint 4 §10.3: with inventory.view, scan-anywhere also tries products, so the toast names the code.
  await expect(toast(page, 'Nothing found for T-9999')).toBeVisible();
});
