import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page } from '@playwright/test';
import { CheckInContext, SHOP_ID_HEADER, createTicketSchema } from '@repairos/contracts';
import { ME_WITH_SHOP, SHOP, toast } from './support/mock-api';
import { checkInContext, mockSprint2, type FakeApi } from './support/sprint2';
import { TERMS } from './support/sprint3';

/**
 * Check-in Sprint 3 sections (spec sprint3 §4, §13): Quote, Photos, Signature. The returning path
 * budget is unchanged (check-in.spec.ts); a priced ticket adds one key: ↵ on the empty issue box
 * adds the service suggested for the picked issue.
 */

const MEDIA = join(dirname(fileURLToPath(import.meta.url)), 'support', 'media');

class Keys {
  search = 0;
  after = 0;
  private inSearch = true;
  constructor(private readonly page: Page) {}
  endSearch() {
    this.inSearch = false;
  }
  async type(text: string) {
    await this.page.keyboard.type(text);
    if (this.inSearch) this.search += text.length;
    else this.after += text.length;
  }
  async press(key: string) {
    await this.page.keyboard.press(key);
    if (this.inSearch) this.search += 1;
    else this.after += 1;
  }
}

async function open(page: Page, ctx?: Partial<CheckInContext>): Promise<FakeApi> {
  const api = await mockSprint2(page, {
    me: ME_WITH_SHOP,
    handlers: ctx
      ? {
          'GET /api/tickets/check-in-context': (route) =>
            route.fulfill({ status: 200, json: CheckInContext.parse({ ...checkInContext(), ...ctx }), headers: { [SHOP_ID_HEADER]: SHOP.id } }),
        }
      : undefined,
  });
  await page.goto('/tickets/new');
  await expect(page.getByRole('combobox', { name: 'Find customer' })).toBeFocused();
  await expect(page.getByRole('button', { name: 'Create ticket' })).toBeEnabled();
  return api;
}

test('priced ticket: returning path + 1 key (↵ adds the suggested service)', async ({ page }) => {
  const api = await open(page);
  const keys = new Keys(page);
  await keys.type('ali k');
  await expect(page.getByRole('option', { name: /Ali Khan/ })).toBeVisible();
  keys.endSearch();
  await keys.press('Enter');
  await expect(page.getByRole('radio', { name: /Apple iPhone 13/ })).toBeFocused();
  await keys.press('Enter');
  await expect(page.getByRole('textbox', { name: 'Find an issue' })).toBeFocused();
  await keys.type('scr');
  await keys.press('Enter');
  // The suggestion for "Screen cracked" on this device is offered on the empty box.
  await expect(page.getByText('adds Screen replacement to the quote')).toBeVisible();
  await keys.press('Enter');
  await expect(page.getByRole('list', { name: 'Quote lines' }).getByText('Screen replacement').first()).toBeVisible();
  await expect(page.getByText('Total at list price £129.99 incl. VAT')).toBeVisible();
  await keys.press('ControlOrMeta+Enter');
  await expect(page).toHaveURL(/\/tickets\/tkt_1043$/);
  await expect(toast(page, 'Ticket T-1043 created')).toBeVisible();
  const line = `Priced ticket (returning customer): ${keys.search} keystrokes of search term + ${keys.after} after it = ${keys.search + keys.after} total`;
  console.log(line);
  test.info().annotations.push({ type: 'keystrokes', description: line });
  expect(keys.after).toBe(8);

  const body = api.created[0]!.body;
  expect(createTicketSchema('GB').safeParse(body).success).toBe(true);
  expect(body).toMatchObject({ items: [{ item: { kind: 'SERVICE', serviceId: 'svc_screen13' }, quantity: 1 }], estimate: null });
});

test('photos are staged before the ticket exists and claimed on create; mute updates', async ({ page }) => {
  const api = await open(page);
  await page.getByRole('combobox', { name: 'Find customer' }).fill('ali k');
  await page.getByRole('option', { name: /Ali Khan/ }).click();
  await page.getByRole('radio', { name: /Apple iPhone 13/ }).press('Enter');
  await page.getByRole('button', { name: 'Screen cracked' }).click();
  await page.locator('input[type=file][capture]').setInputFiles({ name: 'front.jpg', mimeType: 'image/jpeg', buffer: readFileSync(join(MEDIA, 'front.jpg')) });
  await expect(page.getByRole('list', { name: 'Photos ready to attach' }).getByRole('listitem')).toHaveCount(1);
  await expect(page.getByText('Updates will go by SMS to 0740 •••3456')).toBeVisible();
  await page.getByRole('link', { name: "Don't send updates" }).click();
  await expect(page.getByText('Updates muted for this ticket')).toBeVisible();
  await page.getByRole('button', { name: 'Create ticket' }).click();
  await expect(page).toHaveURL(/\/tickets\/tkt_1043$/);
  expect(api.created[0]!.body).toMatchObject({ stagedAttachmentIds: ['stg_1'], notificationsMuted: true });
});

test('signature: required by the shop, handed to the customer, sent with the create', async ({ page }) => {
  const api = await open(page, { intakeSignature: 'REQUIRED', currentTerms: { id: TERMS.id, number: 3, body: TERMS.body } });
  await page.getByRole('combobox', { name: 'Find customer' }).fill('ali k');
  await page.getByRole('option', { name: /Ali Khan/ }).click();
  await page.getByRole('radio', { name: /Apple iPhone 13/ }).press('Enter');
  await page.getByRole('button', { name: 'Screen cracked' }).click();
  await page.getByRole('button', { name: 'Create ticket' }).click();
  await expect(page.getByText(/get the customer's signature/)).toBeVisible();
  expect(api.created).toHaveLength(0);

  await page.getByRole('button', { name: 'Hand to customer' }).click();
  const view = page.getByRole('alertdialog', { name: 'Customer signature' });
  await expect(view.getByText('Repair terms · version 3')).toBeVisible();
  const pad = view.locator('canvas');
  await expect(view.getByRole('img', { name: 'Signature: empty' })).toBeVisible();
  await page.waitForTimeout(300); // let the dialog finish opening before measuring the pad
  const box = (await pad.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(box.x + 20 + i * 40, box.y + 20 + (i % 2) * 120, { steps: 4 });
  await page.mouse.up();
  await expect(view.getByRole('img', { name: 'Signature: signed' })).toBeVisible();
  await view.getByRole('button', { name: 'Done' }).click();
  await expect(view.getByText('Thank you. Please hand the device back to staff.')).toBeVisible();
  await view.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText(/Signed by Ali Khan · Terms v3/)).toBeVisible();
  await page.getByRole('button', { name: 'Create ticket' }).click();
  await expect(page).toHaveURL(/\/tickets\/tkt_1043$/);
  expect(api.created[0]!.body).toMatchObject({ intakeSignature: { stagedId: 'stg_1', termsVersionId: TERMS.id, signerName: 'Ali Khan' } });
});
