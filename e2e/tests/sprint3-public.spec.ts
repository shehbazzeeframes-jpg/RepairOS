import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { PublicDecisionInput } from '@repairos/contracts';
import { ME_WITH_SHOP } from './support/mock-api';
import { mockSprint2, type FakeApi } from './support/sprint2';
import { publicPage } from './support/sprint3';

/** Public status page /s/[token] and unsubscribe /u/[token] (spec sprint3 §12) on a phone. */

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUv';
test.use({ viewport: { width: 390, height: 844 } });

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

async function open(page: Page, path: string, setup?: (api: FakeApi) => void) {
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  api.s3.publicPages[TOKEN] = publicPage();
  setup?.(api);
  const res = await page.goto(path);
  return { api, res };
}

test('approve the quote on a phone: tick the box, confirm, thanks', async ({ page }) => {
  const { api, res } = await open(page, `/s/${TOKEN}?v=s&q=2#quote`);
  expect(res?.headers()['referrer-policy']).toBe('no-referrer');
  expect(res?.headers()['x-robots-tag']).toContain('noindex');
  expect(res?.headers()['cache-control']).toContain('no-store');
  await expect(page.getByRole('heading', { level: 1, name: 'Your Apple iPhone 13 repair' })).toBeVisible();
  await expect(page.getByText('Ticket FIX‑2207')).toBeVisible();
  // M1: Subtotal / Total, then "Includes VAT 20%" for an inclusive shop.
  const totals = page.getByRole('region', { name: 'Totals' });
  await expect(totals.getByText('Subtotal')).toBeVisible();
  await expect(totals.getByText('Includes VAT 20%')).toBeVisible();
  await axe(page);

  await page.getByRole('button', { name: 'Approve quote' }).click();
  const form = page.getByRole('form', { name: 'Approve quote' });
  await form.getByRole('button', { name: 'Confirm approval' }).click();
  await expect(form.getByText('Tick the box to approve').first()).toBeVisible();
  await form.getByRole('checkbox', { name: /I approve this repair for £144\.99/ }).check();
  await form.getByRole('button', { name: 'Confirm approval' }).click();
  await expect(page.getByText('Thanks – Fix It Phones has been told.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve quote' })).toHaveCount(0);
  const sent = api.s3.publicDecisions[0];
  expect(PublicDecisionInput.safeParse(sent).success).toBe(true);
  expect(sent).toEqual({ decision: 'APPROVED', accept: true, name: 'Ali', via: 's' });
});

test('decline with a reason', async ({ page }) => {
  const { api } = await open(page, `/s/${TOKEN}`);
  await page.getByRole('button', { name: 'Decline' }).click();
  await page.getByRole('textbox', { name: /Why are you declining/ }).fill('Too expensive');
  await page.getByRole('button', { name: 'Decline quote' }).click();
  await expect(page.getByText('Thanks – Fix It Phones has been told.')).toBeVisible();
  expect(api.s3.publicDecisions[0]).toMatchObject({ decision: 'DECLINED', reason: 'Too expensive' });
});

test('an older quote link shows the latest revision with the superseded note (R8)', async ({ page }) => {
  await open(page, `/s/${TOKEN}?q=1`);
  await expect(page.getByText('Fix It Phones updated your quote')).toBeVisible();
  await expect(page.getByText('This is quote 2, the latest. The earlier one can no longer be approved.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve quote' })).toBeVisible();
});

test('an expired quote has no buttons; an invalid or expired link shows the same dead end', async ({ page }) => {
  await open(page, `/s/${TOKEN}`, (api) => {
    const p = api.s3.publicPages[TOKEN]!;
    api.s3.publicPages[TOKEN] = { ...p, quote: { ...p.quote!, state: 'EXPIRED' } };
  });
  await expect(page.getByText(/This quote expired on/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Approve quote' })).toHaveCount(0);

  await page.goto('/s/ZZZZZZZZZZZZZZZZZZZZZZ');
  await expect(page.getByRole('heading', { level: 1, name: 'This link is no longer valid' })).toBeVisible();
  await expect(page.getByText('Fix It Phones')).toHaveCount(0);
  await axe(page);
  await page.goto('/s/short');
  await expect(page.getByRole('heading', { level: 1, name: 'This link is no longer valid' })).toBeVisible();
});

test('rate limited', async ({ page }) => {
  const api = await mockSprint2(page, {
    me: ME_WITH_SHOP,
    handlers: { 'GET /api/public/s/:token': (route) => route.fulfill({ status: 429, json: { statusCode: 429, code: 'RATE_LIMITED', message: 'Slow down' } }) },
  });
  void api;
  await page.goto(`/s/${TOKEN}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Too many requests' })).toBeVisible();
});

test('email unsubscribe', async ({ page }) => {
  await mockSprint2(page, {
    me: ME_WITH_SHOP,
    handlers: {
      'GET /api/public/unsubscribe/:token': (route) => route.fulfill({ status: 200, json: { shopName: 'Fix It Phones', channel: 'EMAIL', unsubscribed: false } }),
      'POST /api/public/unsubscribe/:token': (route) => route.fulfill({ status: 200, json: { shopName: 'Fix It Phones', channel: 'EMAIL', unsubscribed: true } }),
    },
  });
  await page.goto(`/u/${TOKEN}`);
  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(page.getByRole('heading', { name: "You're unsubscribed" })).toBeVisible();
  await axe(page);
});
