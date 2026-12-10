import { expect, test } from '@playwright/test';
import { ME_WITH_SHOP } from './support/mock-api';
import { mockSprint2 } from './support/sprint2';
import { publicPage } from './support/sprint3';
import { SSR_SECRET, scriptSsr, ssrRequests, ssrToken } from './support/ssr';

/** Sprint 3 fix round: the public page's server-side load (H1). */

test.use({ viewport: { width: 390, height: 844 } });

test('H1: the server render sends the browser IP with the shared secret, never client-supplied values', async ({ browser }) => {
  const token = ssrToken('h1ip');
  await scriptSsr(token, 200, publicPage());
  const context = await browser.newContext({
    extraHTTPHeaders: {
      'x-forwarded-for': '203.0.113.7, 10.0.0.1',
      'X-RepairOS-Client-IP': '6.6.6.6',
      'X-RepairOS-Internal': 'forged',
    },
    javaScriptEnabled: false,
  });
  const page = await context.newPage();
  await page.goto(`/s/${token}`);
  // Rendered on the server (no JavaScript), from the stand-in API's answer.
  await expect(page.getByRole('heading', { level: 1, name: 'Your Apple iPhone 13 repair' })).toBeVisible();
  const [req] = await ssrRequests(token);
  expect(req?.headers['x-repairos-client-ip']).toBe('203.0.113.7');
  expect(req?.headers['x-repairos-internal']).toBe(SSR_SECRET);
  await context.close();
});

test('H1: a 429 during the server render loads the page from the browser instead of a dead end', async ({ page }) => {
  const token = ssrToken('h1rl');
  await scriptSsr(token, 429, { code: 'RATE_LIMITED', message: 'Too many requests' });
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  api.s3.publicPages[token] = publicPage();
  await page.goto(`/s/${token}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Your Apple iPhone 13 repair' })).toBeVisible();
  await expect(page.getByText('Too many requests')).toHaveCount(0);
  expect(await ssrRequests(token)).toHaveLength(1);
});
