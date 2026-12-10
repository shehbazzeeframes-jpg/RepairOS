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
