import { expect, test, type Page } from '@playwright/test';
import { signInContext } from './support/stack';
import { axe, ok } from './support/sprint2';
import { uniq } from './support/sprint4';
import { addItem, bar } from './support/sprint5';
import { item, k, pl, reopen, sellOk, shop5, shot5, ticketWith, type Shop5 } from './support/sprint5qa';

/**
 * Sprint 5 QA: axe (WCAG 2.1 A + AA) and no horizontal scroll at 1024 and 1440 on every new page and the main
 * dialogs (payment, refund wizard, close register). Violations are soft failures listed in the annotations.
 */

let s: Shop5;
let invoiceId = '';
let creditNoteId = '';
let closedSessionId = '';
let productName = '';

test.beforeAll(async () => {
  s = await shop5('GB', 'A11y5', 10000);
  const p = await item(s.owner.ctx, 'GBP', uniq('UK a11y cable'), 999, 20);
  productName = p.name;
  await ticketWith(s, [{ description: 'Screen', priceMinor: 8000 }]);
  const sale = await sellOk(s.owner.ctx, s.sessionId, { lines: [pl(p.id, 2)] }, [{ method: 'CARD', amountMinor: 1998, cardLast4: '4242' }]);
  invoiceId = sale.invoice.id;
  const rf = await ok(s.owner.ctx, 'GET', `/api/invoices/${invoiceId}/refundable`);
  const r = await ok(s.owner.ctx, 'POST', `/api/invoices/${invoiceId}/refunds`, { sessionId: s.sessionId, version: rf.version, lines: [{ invoiceLineId: rf.lines[0].invoiceLineId, amountMinor: 500 }], reason: 'PRICE_ADJUSTMENT', tenders: [{ method: 'CARD', amountMinor: 500, cardLast4: '4242' }] }, k());
  creditNoteId = r.id;
  const c = await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close/check`, { countedCashMinor: 10000 });
  await ok(s.owner.ctx, 'POST', `/api/register-sessions/${s.sessionId}/close`, { countedCashMinor: 10000, leftInDrawerMinor: c.defaultLeftInDrawerMinor }, k());
  closedSessionId = s.sessionId;
  s.sessionId = await reopen(s, 10000);
});

async function check(page: Page, label: string, width: number, exclude: string[] = []) {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(700); // let enter animations finish (mid-fade text fails contrast)
  const v = await axe(page, exclude);
  if (v.length) test.info().annotations.push({ type: `axe ${label} @${width}`, description: v.join('\n') });
  expect.soft(v, `axe ${label} @${width}`).toEqual([]);
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect.soft(sw, `${label} @${width}: horizontal scroll ${sw} > ${cw}`).toBeLessThanOrEqual(cw);
  await page.screenshot({ path: shot5(`a11y-${label}-${width}`), fullPage: false });
}

for (const width of [1024, 1440]) {
  test(`A11Y5-pages-${width} POS, invoices, invoice, credit note, register, session, sales settings`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signInContext(page, s.owner.email);
    const pages: [string, string][] = [
      ['pos', '/sales'],
      ['invoices', '/sales/invoices'],
      ['invoice', `/sales/invoices/${invoiceId}`],
      ['credit-note', `/sales/credit-notes/${creditNoteId}`],
      ['register', '/sales/register'],
      ['session', `/sales/register/sessions/${closedSessionId}`],
      ['settings-sales', '/settings/sales'],
    ];
    for (const [label, path] of pages) {
      await page.goto(path);
      await expect(page.getByRole('heading', { level: 1 }).first(), `${label} h1`).toBeVisible();
      const h1s = (await page.getByRole('heading', { level: 1 }).allInnerTexts()).map((t) => t.trim());
      test.info().annotations.push({ type: `h1 ${label}`, description: h1s.join(' | ') });
      await check(page, label, width);
    }
  });

  test(`A11Y5-dialogs-${width} payment dialog, refund wizard, close register`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await signInContext(page, s.owner.email);
    await page.goto('/sales');
    await addItem(page, productName);
    await page.getByRole('button', { name: 'Take payment' }).click();
    await expect(page.getByRole('dialog', { name: 'Take payment' })).toBeVisible();
    await check(page, 'payment-dialog', width);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Take payment' })).toHaveCount(0);

    await page.goto(`/sales/invoices/${invoiceId}`);
    await page.getByRole('button', { name: 'Refund' }).first().click();
    await expect(page.getByRole('dialog', { name: 'Refund' })).toBeVisible();
    await check(page, 'refund-wizard', width);
    await page.keyboard.press('Escape');

    await page.goto('/sales');
    await bar(page).getByRole('button', { name: 'Register actions' }).click();
    await page.getByRole('menuitem', { name: 'Close register…' }).click();
    await expect(page.getByRole('dialog', { name: /^Close / })).toBeVisible();
    await check(page, 'close-dialog', width);
  });
}

test('A11Y5-print print views (invoice, credit note, Z-report): h1, axe, no horizontal scroll at 1024', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 900 });
  await signInContext(page, s.owner.email);
  const views: [string, string][] = [
    ['print-invoice', `/print/invoices/${invoiceId}?format=FULL_PAGE`],
    ['print-credit-note', `/print/credit-notes/${creditNoteId}?format=FULL_PAGE`],
    ['print-z-report', `/print/register-sessions/${closedSessionId}?format=THERMAL_80`],
  ];
  for (const [label, path] of views) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }).first(), label).toBeVisible();
    const v = await axe(page, [], { frames: false });
    if (v.length) test.info().annotations.push({ type: `axe ${label}`, description: v.join('\n') });
    expect.soft(v, `axe ${label}`).toEqual([]);
    const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    expect.soft(sw, `${label}: horizontal scroll`).toBeLessThanOrEqual(cw);
  }
});

test('A11Y5-h1 each Sales page has exactly one h1 (invoice, credit note and session pages add a second h1 under "Sales")', async ({ page }) => {
  // BUG-04: SalesFrame renders <Heading level={1}>Sales</Heading> (apps/web/src/components/sales/SalesFrame.tsx:52) and the
  // detail pages add their own level-1 heading (InvoicePages.tsx:262 and :634, RegisterPage.tsx:378), so those pages have two h1s.
  test.fail(true, 'BUG-04 two h1 headings on invoice / credit note / session pages');
  await page.setViewportSize({ width: 1440, height: 900 });
  await signInContext(page, s.owner.email);
  const out: string[] = [];
  for (const path of ['/sales', '/sales/invoices', `/sales/invoices/${invoiceId}`, `/sales/credit-notes/${creditNoteId}`, '/sales/register', `/sales/register/sessions/${closedSessionId}`]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    const h1s = await page.getByRole('heading', { level: 1 }).allInnerTexts();
    if (h1s.length !== 1) out.push(`${path}: ${h1s.join(' | ')}`);
  }
  expect(out, out.join('\n')).toEqual([]);
});
