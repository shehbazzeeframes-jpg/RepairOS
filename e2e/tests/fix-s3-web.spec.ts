import { expect, test, type Page } from '@playwright/test';
import { ChangeTicketStatusInput, TaxSettings, TemplatePreviewInput } from '@repairos/contracts';
import { SHOP_SETTINGS, TAX_RATES, meAs } from './support/fixtures';
import { ME_WITH_SHOP, toast } from './support/mock-api';
import { ST, mockSprint2, ref, statusList, type FakeApi } from './support/sprint2';
import { TERMS, makeItem, quoteFor } from './support/sprint3';

/** Sprint 3 fix round (staff side) against the mocked API. */

async function openTicket(page: Page, setup?: (api: FakeApi) => void, me = ME_WITH_SHOP) {
  const api = await mockSprint2(page, { me });
  setup?.(api);
  await page.goto('/tickets/tkt_1042');
  await expect(page.getByRole('heading', { level: 2, name: 'Quote' })).toBeVisible();
  return api;
}

const amounts = async (page: Page) =>
  (await page.getByRole('region', { name: 'Totals' }).innerText())
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);

test('M1: the staff totals block is Subtotal (gross) / Discount / Total, then "Includes VAT", and adds up', async ({ page }) => {
  await openTicket(page, (api) => {
    const q = quoteFor(api.s3, api.tickets.find((t) => t.id === 'tkt_1042')!);
    q.items.push(makeItem({ id: 'itm_1', description: 'Screen replacement', unitPriceMinor: 12999, discountMinor: 1300, discountReason: { reason: 'GOODWILL', note: null } }));
    q.items.push(makeItem({ id: 'itm_2', description: 'Screen protector', unitPriceMinor: 1500, taxClass: 'GOODS' }));
  });
  const text = await amounts(page);
  const at = (label: string) => text[text.indexOf(label) + 1];
  expect(text.filter((t) => /^(Subtotal|Discount|Total|Includes VAT 20%)$/.test(t))).toEqual(['Subtotal', 'Discount', 'Total', 'Includes VAT 20%']);
  expect(at('Subtotal')).toBe('£144.99');
  expect(at('Discount')).toBe('−£13.00');
  expect(at('Total')).toBe('£131.99');
  // gross − discount = total for inclusive prices.
  expect(144.99 - 13.0).toBeCloseTo(131.99, 2);
});

test('L9: the print preview frame is sandboxed and Chromium still runs its print()', async ({ page }) => {
  const consoleText: string[] = [];
  page.on('console', (m) => consoleText.push(m.text()));
  await mockSprint2(page, { me: ME_WITH_SHOP });
  await page.goto('/print/tickets/tkt_1042/device_label');
  const frame = page.locator('iframe[title="Device label preview"]');
  await expect(frame).toHaveAttribute('sandbox', 'allow-modals allow-same-origin');
  // The parent can reach the frame's document (needed to measure the thermal roll) and call print().
  await expect.poll(() => page.evaluate(() => document.querySelector('iframe')?.contentDocument?.querySelector('.label') !== null)).toBe(true);
  // Real print() (not stubbed): Chromium logs "Ignored call to 'print()'" when a sandbox blocks it.
  await page.evaluate(() => document.querySelector('iframe')!.contentWindow!.print());
  expect(consoleText.filter((t) => /Ignored call to 'print\(\)'/.test(t))).toEqual([]);
  // Control: the same call from a frame without allow-modals is refused, so the check above is meaningful.
  await page.evaluate(() => {
    const f = document.createElement('iframe');
    f.setAttribute('sandbox', 'allow-same-origin');
    f.srcdoc = '<p>x</p>';
    document.body.append(f);
    return new Promise<void>((r) => f.addEventListener('load', () => (f.contentWindow!.print(), r())));
  });
  await expect.poll(() => consoleText.some((t) => /Ignored call to 'print\(\)'/.test(t))).toBe(true);
});

test('BUG-01: the intake receipt says "not a VAT invoice", prints the terms version, the QR code and "Quote to follow"', async ({ page, context }) => {
  await context.addInitScript(() => {
    window.print = () => undefined;
  });
  await mockSprint2(page, { me: ME_WITH_SHOP }).then((api) => {
    quoteFor(api.s3, api.tickets.find((t) => t.id === 'tkt_1042')!).estimate = null;
  });
  await page.goto('/print/tickets/tkt_1042/intake_receipt?format=A4');
  const frame = page.locator('iframe[title="Intake receipt preview"]');
  await expect(frame).toBeVisible();
  const doc = (await frame.getAttribute('srcdoc')) ?? '';
  expect(doc).toContain('Repair intake receipt – not a VAT invoice');
  expect(doc).toContain('Terms and conditions (version 3)');
  expect(doc).toContain('data-qr-value="https://app.test/s/AbCdEfGhIjKlMnOpQrStUv"');
  expect(doc).toContain('Track your repair');
  expect(doc).toContain('Quote to follow');
  await expect(frame.contentFrame().getByRole('img', { name: /^QR code: https:\/\/app\.test\/s\// })).toBeVisible();
});

test('BUG-02: the device label of an urgent ticket shows URGENT', async ({ page, context }) => {
  await context.addInitScript(() => {
    window.print = () => undefined;
  });
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  const t = api.tickets.find((x) => x.id === 'tkt_1042')!;
  api.tickets[api.tickets.indexOf(t)] = { ...t, priority: 'URGENT' };
  await page.goto('/print/tickets/tkt_1042/device_label');
  const frame = page.locator('iframe[title="Device label preview"]');
  await expect(frame.contentFrame().getByText('URGENT', { exact: true })).toBeVisible();
});

async function readyTicket(api: FakeApi) {
  const i = api.tickets.findIndex((t) => t.id === 'tkt_1042');
  api.tickets[i] = { ...api.tickets[i]!, status: ref(statusList().find((s) => s.id === ST.ready)!) };
}

async function signPad(page: Page, scope: ReturnType<Page['getByRole']>) {
  await page.waitForTimeout(300); // let the dialog finish opening before measuring the pad
  const box = (await scope.locator('canvas').boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(box.x + 20 + i * 35, box.y + 20 + (i % 2) * 100, { steps: 4 });
  await page.mouse.up();
}

test('pickup signature REQUIRED: Collect is blocked until the customer signs, then sends pickupSignature', async ({ page }) => {
  const api = await openTicket(page, (w) => {
    void readyTicket(w);
    w.s3.quoteSettings = { ...w.s3.quoteSettings, pickupSignature: 'REQUIRED' };
  });
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand the device back' });
  await expect(dialog.getByText('Customer signature on pickup', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Mark collected' })).toBeDisabled();
  await expect(dialog.getByText("Get the customer's signature first").first()).toBeVisible();
  await signPad(page, dialog);
  await expect(dialog.getByRole('img', { name: 'Customer signature: signed' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Mark collected' }).click();
  await expect(dialog).toHaveCount(0);
  const post = api.state.calls.find((c) => c.method === 'POST' && c.path === '/api/tickets/tkt_1042/status');
  expect(ChangeTicketStatusInput.safeParse(post?.body).success).toBe(true);
  expect(post?.body).toMatchObject({ pickupSignature: { stagedId: 'stg_1', termsVersionId: TERMS.id, signerName: 'Ali Khan' } });
});

test('pickup signature OPTIONAL collects without one; OFF keeps the plain confirmation', async ({ page }) => {
  const api = await openTicket(page, (w) => {
    void readyTicket(w);
    w.s3.quoteSettings = { ...w.s3.quoteSettings, pickupSignature: 'OPTIONAL' };
  });
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand the device back' });
  await expect(dialog.getByText('Customer signature on pickup (optional)')).toBeVisible();
  await dialog.getByRole('button', { name: 'Mark collected' }).click();
  await expect(dialog).toHaveCount(0);
  const post = api.state.calls.find((c) => c.method === 'POST' && c.path === '/api/tickets/tkt_1042/status');
  expect(post?.body).not.toHaveProperty('pickupSignature');
});

test('pickup signature (BK5): front desk without settings.view sees REQUIRED before submitting', async ({ page }) => {
  await openTicket(
    page,
    (w) => {
      void readyTicket(w);
      w.s3.quoteSettings = { ...w.s3.quoteSettings, pickupSignature: 'REQUIRED' };
    },
    meAs('FRONT_DESK'),
  );
  // TicketDetail.signatureModes (readable with tickets.view) tells the header and the Collect dialog up front.
  await expect(page.getByText('Signature needed at pickup')).toBeVisible();
  await page.getByRole('button', { name: 'Change status' }).click();
  await page.getByRole('menuitem', { name: /Collected/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Hand the device back' });
  await expect(dialog.getByText('Customer signature required')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Mark collected' })).toBeDisabled();
});

test('picker: "Add “q” to your price list" creates the service and adds it (pricelist.manage only)', async ({ page }) => {
  const api = await openTicket(page);
  const box = page.getByRole('combobox', { name: 'Add a service or part' });
  await box.fill('Water damage clean');
  await page.getByRole('option', { name: /Add “Water damage clean” to your price list/ }).click();
  const editor = page.getByRole('dialog', { name: 'New service' });
  await expect(editor.getByRole('textbox', { name: 'Name' })).toHaveValue('Water damage clean');
  await editor.getByRole('textbox', { name: 'Price' }).fill('49');
  await editor.getByRole('button', { name: 'Save service' }).click();
  await expect(editor).toHaveCount(0);
  const created = api.s3.services.find((s) => s.name === 'Water damage clean')!;
  expect(created.priceMinor).toBe(4900);
  await expect.poll(() => api.s3.itemWrites.at(-1)?.body).toMatchObject({ item: { kind: 'SERVICE', serviceId: created.id } });
  await expect(page.getByRole('table', { name: 'Quote items' }).getByText('Water damage clean', { exact: true })).toBeVisible();
});

test('picker: no "Add to your price list" for front desk', async ({ page }) => {
  await openTicket(page, undefined, meAs('FRONT_DESK'));
  await page.getByRole('combobox', { name: 'Add a service or part' }).fill('Water damage clean');
  await expect(page.getByRole('listbox').or(page.getByText('Not in your price list. Add a custom line instead.')).first()).toBeVisible();
  await expect(page.getByRole('option', { name: /to your price list/ })).toHaveCount(0);
});

test('price list: turning off "Prices include tax" warns that prices are not recalculated, then a banner on the price list', async ({ page }) => {
  let api: FakeApi | undefined = undefined;
  api = await mockSprint2(page, {
    me: ME_WITH_SHOP,
    handlers: {
      'GET /api/shop': (route) => route.fulfill({ status: 200, json: SHOP_SETTINGS }),
      'GET /api/shop/tax-rates': (route) => route.fulfill({ status: 200, json: TAX_RATES }),
      'PATCH /api/shop/tax-settings': (route) => {
        const me = api!.me;
        api!.me = { ...me, activeShop: { ...me.activeShop!, pricesIncludeTax: false } };
        return route.fulfill({ status: 200, json: TaxSettings.parse({ pricesIncludeTax: false }) });
      },
    },
  });
  const count = api.s3.services.filter((s) => !s.archivedAt).length;
  await page.goto('/settings/tax');
  await page.getByRole('switch', { name: 'Prices include tax' }).click();
  const notice = `Prices in your price list are not recalculated. ${count} services were entered including tax.`;
  await expect(page.getByRole('alertdialog').getByText(notice, { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Change setting' }).click();
  await expect(toast(page, 'Prices now exclude tax')).toBeVisible();

  // BK6 (Sprint 4): the API records the change; the price list shows the shop-wide TaxModeNotice.
  api.me = { ...api.me, activeShop: { ...api.me.activeShop!, pricesIncludeTax: false, taxModeChangedAt: '2026-12-01T10:00:00.000Z', pricesEnteredIncludingTax: true } };
  let dismissed = false;
  await page.route('**/api/shop/tax-mode-notice', (route) =>
    route.fulfill({ status: 200, json: dismissed ? null : { changedAt: '2026-12-01T10:00:00.000Z', enteredIncludingTax: true, services: count, products: 0 } }),
  );
  await page.route('**/api/shop/tax-mode-notice/dismiss', (route) => {
    dismissed = true;
    api!.me = { ...api!.me, activeShop: { ...api!.me.activeShop!, taxModeChangedAt: null, pricesEnteredIncludingTax: null } };
    return route.fulfill({ status: 204 });
  });
  await page.goto('/settings/price-list');
  const banner = page.getByText('Prices are not recalculated');
  await expect(banner).toBeVisible();
  await expect(page.getByText(`${count} services were entered including tax.`, { exact: false })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tax settings' })).toHaveAttribute('href', '/settings/tax');
  await page.getByRole('button', { name: 'Prices are fine' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Hide notice' }).click();
  await expect(toast(page, 'Notice hidden for everyone in the shop')).toBeVisible();
  await expect(banner).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('table', { name: 'Services' })).toBeVisible();
  await expect(page.getByText('Prices are not recalculated')).toHaveCount(0);
});

test('template editor: "Preview with ticket" renders the preview with a real ticket', async ({ page }) => {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP, handlers: { 'GET /api/shop/tax-rates': (route) => route.fulfill({ status: 200, json: TAX_RATES }) } });
  await page.goto('/settings/notifications?tab=templates');
  await page.getByRole('listitem').filter({ hasText: 'Quote ready' }).first().click();
  const picker = page.getByRole('combobox', { name: 'Preview with ticket' });
  await expect(page.getByText('Showing the sample ticket')).toBeVisible();
  await picker.fill('1042');
  await page.getByRole('option', { name: /T-1042/ }).click();
  await expect
    .poll(() => api.state.calls.filter((c) => c.path === '/api/notification-templates/preview').at(-1)?.body)
    .toMatchObject({ key: 'quote_ready', channel: 'SMS', ticketId: 'tkt_1042' });
  expect(TemplatePreviewInput.safeParse(api.state.calls.filter((c) => c.path === '/api/notification-templates/preview').at(-1)?.body).success).toBe(true);
});

test('L4: custom lines offer Exempt tax only with pos.discount', async ({ page }) => {
  await openTicket(page, undefined, meAs('FRONT_DESK'));
  await page.getByRole('button', { name: 'Custom line' }).click();
  const custom = page.getByRole('dialog', { name: 'Custom line' });
  await expect(custom.getByRole('radio', { name: 'Goods' })).toBeVisible();
  await expect(custom.getByRole('radio', { name: 'Exempt' })).toHaveCount(0);
  await expect(custom.getByText('Ask a manager to add a tax-exempt line.')).toBeVisible();
});

test('L4: an owner can add an Exempt custom line', async ({ page }) => {
  const api = await openTicket(page);
  await page.getByRole('button', { name: 'Custom line' }).click();
  const custom = page.getByRole('dialog', { name: 'Custom line' });
  await custom.getByRole('textbox', { name: 'Description' }).fill('Postage');
  await custom.getByRole('textbox', { name: 'Price' }).fill('5');
  await custom.getByRole('radio', { name: 'Exempt' }).click();
  await custom.getByRole('button', { name: 'Add line' }).click();
  await expect(custom).toHaveCount(0);
  expect(api.s3.itemWrites.at(-1)?.body).toMatchObject({ item: { kind: 'CUSTOM', taxClass: 'EXEMPT' } });
});

test('Sprint 5 WA1.2: a custom line takes an optional warranty in days', async ({ page }) => {
  const api = await openTicket(page);
  await page.getByRole('button', { name: 'Custom line' }).click();
  const custom = page.getByRole('dialog', { name: 'Custom line' });
  await expect(custom.getByText('No warranty')).toBeVisible();
  await custom.getByRole('textbox', { name: 'Description' }).fill('Board rework');
  await custom.getByRole('textbox', { name: 'Price' }).fill('45');
  await custom.getByLabel('Warranty days').fill('60');
  await custom.getByRole('button', { name: 'Add line' }).click();
  await expect(custom).toHaveCount(0);
  expect(api.s3.itemWrites.at(-1)?.body).toMatchObject({ item: { kind: 'CUSTOM', description: 'Board rework', warrantyDays: 60 } });
});
