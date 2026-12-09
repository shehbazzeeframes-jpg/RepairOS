import { expect, test, type Page } from '@playwright/test';
import { ME_WITH_SHOP, mockApi, toast } from './support/mock-api';

/** Sprint 3 design prototypes (mock data, no API writes). Spec: docs/screens/sprint3.md §3, §12. */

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

test.describe('quote prototype', () => {
  test.beforeEach(async ({ page }) => {
    await mockApi(page, { me: ME_WITH_SHOP });
    await page.goto('/prototype/quote');
    await expect(page.getByRole('heading', { level: 1, name: 'FIX-2207' })).toBeVisible();
  });

  test('UK inclusive totals, add from the price list, send, then out of date', async ({ page }) => {
    const totals = page.getByRole('region', { name: 'Totals' });
    await expect(totals.getByText('£144.99')).toBeVisible();
    await expect(totals.getByText('Includes VAT 20%')).toBeVisible();
    await expect(page.getByText('Custom', { exact: true })).toBeVisible();

    // Suggestions appear on focus, before typing (PL2.3); I focuses the box.
    await page.keyboard.press('i');
    const box = page.getByRole('combobox', { name: 'Add a service or part' });
    await expect(box).toBeFocused();
    await expect(page.getByRole('option', { name: /Back glass replacement/ })).toBeVisible();
    await page.keyboard.type('charger');
    await page.getByRole('option', { name: /USB-C fast charger/ }).click();
    await expect(toast(page, 'Added USB-C fast charger 25W')).toBeVisible();
    await expect(totals.getByText('£164.98')).toBeVisible();

    await page.getByRole('button', { name: 'Send quote' }).click();
    const dialog = page.getByRole('dialog', { name: 'Send quote Q1' });
    await expect(dialog.getByText('1 SMS')).toBeVisible();
    await dialog.getByRole('button', { name: 'Send by SMS' }).click();
    await expect(page.getByText(/^Q1 sent by SMS .* Pending/)).toBeVisible();

    await page.getByRole('spinbutton', { name: 'Quantity of USB-C fast charger 25W' }).fill('2');
    await page.keyboard.press('Enter');
    await expect(page.getByText('Changed since Q1 was sent')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send updated quote' }).first()).toBeVisible();
  });

  test('PK whole rupees with two tax rates; front desk cannot change prices', async ({ page }) => {
    await page.getByRole('radio', { name: 'PK · whole rupees' }).click();
    const totals = page.getByRole('region', { name: 'Totals' });
    await expect(totals.getByText('Rs 28,160')).toBeVisible();
    await expect(totals.getByText('GST 18%')).toBeVisible();
    await expect(totals.getByText('Punjab sales tax on services 16%')).toBeVisible();

    await page.getByRole('radio', { name: 'Front desk' }).click();
    await page.getByRole('button', { name: 'Actions for Tempered glass' }).click();
    await page.getByRole('menuitem', { name: /Edit/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit item' });
    await expect(dialog.getByText('Only owners and managers can change prices')).toBeVisible();
    await expect(dialog.getByRole('textbox', { name: 'Unit price' })).toHaveAttribute(
      'readonly',
      '',
    );
  });

  test('manager discount needs a reason; estimate turns into a line', async ({ page }) => {
    await page.getByRole('radio', { name: 'US · excl. tax' }).click();
    await page.getByRole('button', { name: 'Actions for Screen replacement – iPhone 13' }).click();
    await page.getByRole('menuitem', { name: /Edit/ }).click();
    const dialog = page.getByRole('dialog', { name: 'Edit item' });
    await dialog.getByRole('textbox', { name: 'Discount' }).fill('20');
    await dialog.getByRole('button', { name: 'Save item' }).click();
    await expect(dialog.getByRole('form').getByText('Choose a reason')).toBeVisible();
    await page.keyboard.press('Escape');

    await page.getByRole('radio', { name: 'Estimate only' }).click();
    await expect(page.getByText('Estimate (approximate): $180.00')).toBeVisible();
    await page.getByRole('button', { name: 'Turn estimate into a line' }).click();
    await expect(
      page
        .getByRole('table', { name: 'Quote items' })
        .getByText('Repair estimate', { exact: true }),
    ).toBeVisible();
  });

  test('record an in-person approval with an on-screen signature', async ({ page }) => {
    await page.getByRole('button', { name: 'Record approval' }).click();
    const dialog = page.getByRole('dialog', { name: 'Record the customer’s answer' });
    await dialog.getByRole('radio', { name: 'In person' }).click();
    await expect(dialog.getByRole('button', { name: 'Clear' })).toBeDisabled();
    await signOn(page, /Customer signature/);
    await expect(
      dialog.getByRole('img', { name: 'Customer signature (optional): signed' }),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Clear' }).click();
    await expect(
      dialog.getByRole('img', { name: 'Customer signature (optional): empty' }),
    ).toBeVisible();
    await dialog.getByRole('textbox', { name: 'Note' }).fill('Approved at the counter');
    await dialog.getByRole('button', { name: 'Record' }).click();
    await expect(page.getByText(/^Q1 approved \(in person\)/)).toBeVisible();
  });

  test('closed ticket locks pricing', async ({ page }) => {
    await page.getByRole('radio', { name: 'Closed' }).click();
    await expect(page.getByText('Pricing is locked')).toBeVisible();
    await expect(page.getByRole('combobox', { name: 'Add a service or part' })).toHaveCount(0);
    await expect(
      page.getByRole('table', { name: 'Quote items' }).getByRole('button', { name: /Actions for/ }),
    ).toHaveCount(0);
  });
});

test.describe('public status page prototype (phone)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('approve the quote: the checkbox is required, then thanks', async ({ page }) => {
    await page.goto('/prototype/status?state=pending&market=GB');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Your Samsung Galaxy S23 repair' }),
    ).toBeVisible();
    await expect(page.getByText('Hi Ali,')).toBeVisible();
    await page.getByRole('button', { name: 'Approve quote' }).click();
    await page.getByRole('button', { name: 'Confirm approval' }).click();
    await expect(
      page.getByRole('form', { name: 'Approve quote' }).getByText('Tick the box to approve'),
    ).toBeVisible();
    await page.getByRole('checkbox', { name: /I approve this repair for £144.99/ }).check();
    await expect(page.getByRole('textbox', { name: 'Your name' })).toHaveValue('Ali');
    await page.getByRole('button', { name: 'Confirm approval' }).click();
    await expect(page.getByText('Thanks – Fix It Phones has been told.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve quote' })).toHaveCount(0);
    // Never shows internal or personal data.
    await expect(page.getByText(/Khan/)).toHaveCount(0);
  });

  test('decline with an optional reason; photos open in the lightbox', async ({ page }) => {
    await page.goto('/prototype/status?state=pending&market=PK');
    await expect(page.getByRole('link', { name: 'WhatsApp us' })).toBeVisible();
    await page.getByRole('button', { name: 'Decline' }).click();
    await page.getByRole('textbox', { name: /Why are you declining/ }).fill('Too expensive for me');
    await page.getByRole('button', { name: 'Decline quote' }).click();
    await expect(page.getByText('Thanks – Hafeez Mobile Clinic has been told.')).toBeVisible();

    await page.getByRole('button', { name: 'Photo 1: front of the device' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('dead ends: expired and invalid links', async ({ page }) => {
    await page.goto('/prototype/status?state=link-expired&market=US');
    await expect(
      page.getByRole('heading', { level: 1, name: 'This link has expired' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Call (718) 555-0142' })).toBeVisible();
    await page.goto('/prototype/status?state=invalid');
    await expect(
      page.getByRole('heading', { level: 1, name: 'This link is no longer valid' }),
    ).toBeVisible();
    await expect(page.getByText('Fix It Phones')).toHaveCount(0);
  });
});
