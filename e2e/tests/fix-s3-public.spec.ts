import AxeBuilder from '@axe-core/playwright';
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

test('M6: public pages carry a nonce CSP; scripts run, nothing is refused, axe passes', async ({ page }) => {
  const violations: string[] = [];
  page.on('console', (m) => {
    if (/Content Security Policy|Refused to/i.test(m.text())) violations.push(m.text());
  });
  const api = await mockSprint2(page, { me: ME_WITH_SHOP });
  const token = ssrToken('m6csp');
  api.s3.publicPages[token] = publicPage();
  const res = await page.goto(`/s/${token}`);
  const csp = res?.headers()['content-security-policy'] ?? '';
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  expect(nonce).toBeTruthy();
  expect(csp).toContain("script-src 'self' 'nonce-");
  expect(csp).toContain("'strict-dynamic'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("form-action 'self'");
  expect(csp).toContain('img-src \'self\' data: https://files.test');
  // Every script Next rendered carries the nonce (the attribute is hidden from the DOM once applied).
  const scripts = await page.evaluate(() => [...document.scripts].map((s) => s.nonce));
  expect(scripts.length).toBeGreaterThan(0);
  expect(scripts.every((n) => n === nonce)).toBe(true);
  // JavaScript works: the page loaded in the browser (the server-side stand-in answered 502) and is interactive.
  await page.getByRole('button', { name: 'Approve quote' }).click();
  await expect(page.getByRole('form', { name: 'Approve quote' })).toBeVisible();
  await expect.poll(() => page.evaluate(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0))).toBe(true);
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => v.id)).toEqual([]);
  expect(violations).toEqual([]);

  const u = await page.goto(`/u/${token}`);
  expect(u?.headers()['content-security-policy']).toMatch(/script-src 'self' 'nonce-[^']+' 'strict-dynamic'/);
  // A second request gets a different nonce.
  const again = await page.goto(`/s/${token}`);
  expect(/'nonce-([^']+)'/.exec(again?.headers()['content-security-policy'] ?? '')?.[1]).not.toBe(nonce);
});
