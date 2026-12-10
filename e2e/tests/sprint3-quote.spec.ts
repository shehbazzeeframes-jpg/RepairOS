import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { AddTicketItemInput, SendQuoteInput, UpdateTicketItemInput } from '@repairos/contracts';
import { meAs } from './support/fixtures';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { selectOption } from './support/select';
import { ST, mockSprint2, ticket, type FakeApi } from './support/sprint2';
import { makeItem, quoteFor } from './support/sprint3';

/** Quote panel on the ticket (spec sprint3 §3) against the mocked API; amounts come from the API. */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

async function openTicket(page: Page, me = ME_WITH_SHOP, setup?: (api: FakeApi) => void) {
  const api = await mockSprint2(page, { me });
  setup?.(api);
  await page.goto('/tickets/tkt_1042');
  await expect(page.getByRole('heading', { level: 2, name: 'Quote' })).toBeVisible();
  return api;
}

const quote = (page: Page) => page.getByRole('region', { name: 'Quote', exact: true });

test('add from the price list with I, included part, quantity, totals from the API, send by SMS', async ({ page }) => {
  const api = await openTicket(page);
  const panel = quote(page);
  await expect(panel.getByText('Not sent')).toBeVisible();

  // I focuses "Add a service or part"; suggestions for the ticket's issues show before typing.
  await page.getByRole('heading', { level: 1 }).click();
  await page.keyboard.press('i');
  const box = page.getByRole('combobox', { name: 'Add a service or part' });
  await expect(box).toBeFocused();
  await box.fill('screen');
  await page.getByRole('option', { name: /Screen replacement/ }).first().click();
  await expect(toast(page, 'Added Screen replacement with 1 included part')).toBeVisible();

  const table = page.getByRole('table', { name: 'Quote items' });
  await expect(table.getByText('↳ LCD iPhone 13')).toBeVisible();
  await expect(table.getByText('Included', { exact: true })).toBeVisible();
  const totals = page.getByRole('region', { name: 'Totals' });
  // M1: Subtotal (gross) and Total, then "Includes VAT 20%".
  await expect(totals.getByText('£129.99')).toHaveCount(2);
  await expect(totals.getByText('Includes VAT 20%')).toBeVisible();
  expect(AddTicketItemInput.safeParse(api.s3.itemWrites[0]!.body).success).toBe(true);

  // Quantity commits on Enter (optimistic) and the total follows the server.
  const qty = page.getByRole('spinbutton', { name: 'Quantity of Screen replacement' });
  await qty.fill('2');
  await qty.press('Enter');
  await expect(totals.getByText('£259.98')).toHaveCount(2);
  expect(api.s3.itemWrites.at(-1)).toMatchObject({ method: 'PATCH', body: { quantity: 2 } });

  // Send quote: channel from the API's pick, rendered preview with SMS counts.
  await panel.getByRole('button', { name: 'Send quote' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send quote Q1' });
  await expect(dialog.getByText('2 items · Total £259.98')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: /WhatsApp/ })).toBeDisabled();
  await expect(dialog.getByText('WhatsApp isn’t set up for this shop')).toBeVisible();
  await expect(dialog.getByText(/quote is ready/)).toBeVisible();
  await expect(dialog.getByText('1 SMS')).toBeVisible();
  await dialog.getByRole('button', { name: 'Send SMS' }).click();
  await expect(toast(page, 'Quote Q1 sent')).toBeVisible();
  await expect(panel.getByText(/Q1 sent by SMS/)).toBeVisible();
  expect(SendQuoteInput.safeParse(api.s3.sentQuotes[0]).success).toBe(true);
  expect(api.s3.sentQuotes[0]).toMatchObject({ channel: 'SMS', itemsVersion: 3 });

  // Changing a line afterwards marks Q1 out of date; the header button becomes "Send updated quote".
  await qty.fill('1');
  await qty.press('Enter');
  await expect(page.getByText('Changed since Q1 was sent')).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Send updated quote' })).toBeVisible();
  await axe(page);
});

test('manager discount: reason required, live preview via computeLine, saved by the API', async ({ page }) => {
  const api = await openTicket(page, ME_WITH_SHOP, (w) => {
    quoteFor(w.s3, w.tickets[0]!).items.push(makeItem({ id: 'itm_1', description: 'Screen replacement', unitPriceMinor: 12999, serviceId: 'svc_screen13' }));
  });
  await page.getByRole('button', { name: 'Actions for Screen replacement' }).click();
  await page.getByRole('menuitem', { name: /Edit…/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit item' });
  await dialog.getByRole('radio', { name: '%' }).click();
  await dialog.getByRole('textbox', { name: 'Discount' }).fill('10');
  await expect(dialog.getByText('New line total £116.99')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save item' }).click();
  await expect(dialog.getByText('Choose a reason').first()).toBeVisible();
  await selectOption(dialog, 'Reason', 'Goodwill');
  await dialog.getByRole('button', { name: 'Save item' }).click();
  await expect(toast(page, 'Item saved')).toBeVisible();
  const sent = api.s3.itemWrites.at(-1)!.body;
  expect(UpdateTicketItemInput.safeParse(sent).success).toBe(true);
  expect(sent).toMatchObject({ discount: { percentBp: 1000, reason: { code: 'GOODWILL' } } });
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('−£13.00')).toBeVisible();
});

test('front desk: no price or discount fields, only the banner (R6); custom line is allowed', async ({ page }) => {
  await openTicket(page, meAs('FRONT_DESK'), (w) => {
    quoteFor(w.s3, w.tickets[0]!).items.push(makeItem({ id: 'itm_1', description: 'Screen replacement', unitPriceMinor: 12999 }));
  });
  await page.getByRole('button', { name: 'Actions for Screen replacement' }).click();
  await page.getByRole('menuitem', { name: /Edit…/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Edit item' });
  await expect(dialog.getByText('Only owners and managers can change prices')).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Discount' })).toHaveCount(0);
  await expect(dialog.getByRole('textbox', { name: 'Unit price' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  await page.getByRole('button', { name: 'Custom line' }).click();
  const custom = page.getByRole('dialog', { name: 'Custom line' });
  await custom.getByRole('textbox', { name: 'Description' }).fill('Data recovery');
  await custom.getByRole('textbox', { name: 'Price' }).fill('40');
  await custom.getByRole('button', { name: 'Add line' }).click();
  await expect(toast(page, 'Added Data recovery')).toBeVisible();
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Custom')).toBeVisible();
});

test('pricing is locked on a collected ticket', async ({ page }) => {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  quoteFor(api.s3, api.tickets.find((t) => t.id === 'tkt_1030')!).items.push(makeItem({ description: 'Battery replacement', unitPriceMinor: 5900 }));
  await page.goto('/tickets/tkt_1030');
  await expect(page.getByText('Pricing is locked')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Add a service or part' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Actions for Battery replacement' })).toHaveCount(0);
  await expect(page.getByRole('spinbutton', { name: /Quantity/ })).toHaveCount(0);
});

test('estimate only: turn it into a line; record approval by phone; revisions', async ({ page }) => {
  const api = await openTicket(page);
  await expect(page.getByText('Estimate (approximate): £129.00')).toBeVisible();
  await page.getByRole('button', { name: 'Turn estimate into a line' }).click();
  await expect(toast(page, /Estimate turned into a line/)).toBeVisible();
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Repair estimate').first()).toBeVisible();

  await page.getByRole('button', { name: 'Record approval' }).click();
  const dialog = page.getByRole('dialog', { name: 'Record the customer’s answer' });
  await dialog.getByRole('button', { name: 'Record' }).click();
  await expect(dialog.getByText('Add a short note').first()).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Note' }).fill('Spoke to Ali, go ahead');
  await dialog.getByRole('button', { name: 'Record' }).click();
  await expect(toast(page, 'Q1 approved')).toBeVisible();
  expect(api.s3.decisions[0]).toMatchObject({ decision: 'APPROVED', channel: 'PHONE', itemsVersion: 2 });

  await page.getByRole('button', { name: 'More quote actions' }).click();
  await page.getByRole('menuitem', { name: /Revisions/ }).click();
  const revs = page.getByRole('dialog', { name: 'Quote revisions' });
  await expect(revs.getByText(/Approved · £129.00/)).toBeVisible();
  await expect(revs.getByText(/Approved · by phone/)).toBeVisible();
});

test('send update: quiet hours notice and send now anyway; quota used up disables SMS', async ({ page }) => {
  const api = await openTicket(page, ME_WITH_SHOP, (w) => {
    w.s3.quietHoursActive = true;
  });
  await page.getByRole('heading', { level: 1 }).click();
  await page.keyboard.press('u');
  const dialog = page.getByRole('dialog', { name: 'Send update' });
  await expect(dialog.getByText(/quiet hours\. We’ll send it at/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: /^Schedule for/ })).toBeVisible();
  await dialog.getByRole('radio', { name: 'Send now anyway' }).click();
  await dialog.getByRole('button', { name: 'Send SMS' }).click();
  await expect(toast(page, 'Update sent')).toBeVisible();
  expect(api.s3.sentMessages[0]).toMatchObject({ templateKey: 'status:st_ready', channel: 'SMS', sendAt: 'now' });

  api.s3.quietHoursActive = false;
  api.s3.smsQuota = { level: 'OVERFLOW_USED_UP', remaining: 0, overflowRemaining: 0 };
  await page.getByRole('button', { name: 'Send update' }).click();
  const again = page.getByRole('dialog', { name: 'Send update' });
  await expect(again.getByText('SMS allowance used up until 1 January')).toBeVisible();
  await expect(again.getByRole('radio', { name: /^SMS/ })).toBeDisabled();
  await expect(again.getByRole('radio', { name: /^Email/ })).toBeChecked();
});

test('a failed message offers Retry in the timeline', async ({ page }) => {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  const { message } = await import('./support/sprint3');
  const m = message({ id: 'msg_f', status: 'FAILED', error: { code: '30003', message: "Number can't receive SMS" }, actions: ['RETRY', 'SEND_ANOTHER_WAY'] });
  api.s3.messages.tkt_1042 = [m];
  await page.route('**/api/tickets/tkt_1042/timeline**', (route) =>
    route.fulfill({
      status: 200,
      json: { olderCursor: null, items: [{ id: 'e_msg', type: 'message_sent', createdAt: m.createdAt, actor: { userId: 'usr_1', name: 'Alex Morgan', active: true }, data: { messageId: m.id, message: m } }] },
    }),
  );
  await page.goto('/tickets/tkt_1042');
  await expect(page.getByText("Failed: Number can't receive SMS")).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(toast(page, 'Sending again')).toBeVisible();
  void ST;
  void ticket;
});
