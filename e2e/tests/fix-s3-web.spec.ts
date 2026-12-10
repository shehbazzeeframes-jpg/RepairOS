import { expect, test, type Page } from '@playwright/test';
import { ME_WITH_SHOP } from './support/mock-api';
import { mockSprint2, type FakeApi } from './support/sprint2';
import { makeItem, quoteFor } from './support/sprint3';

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
