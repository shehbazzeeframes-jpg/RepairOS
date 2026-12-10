import { expect, request as pwRequest, test, type Page } from '@playwright/test';
import { BASE, signInContext } from './support/stack';
import { axe, checkIn, freshShop, ok, phone, type Json } from './support/sprint2';
import { addCustom, createProduct, createService, jpeg, price, sendQuote, shot3, uploadPhoto } from './support/sprint3';

/**
 * ROADMAP DoD for Sprint 3: axe (WCAG 2.1 A/AA) on every new staff page and dialog, the public page at 390 px, and
 * layout at 1024 and 1440 (no horizontal page scroll; truncation listed).
 */

interface Target {
  name: string;
  url: string;
  ready: (p: Page) => Promise<void>;
  open?: (p: Page) => Promise<void>;
  /** The page embeds a sandboxed, script-less iframe (print preview): check the page, not the frame. */
  noFrames?: boolean;
}

let ids: { ticket: string; token: string; unsub: string | null; email: string };

test.beforeAll(async () => {
  const s = await freshShop('US', 'A11Y3');
  await createService(s.owner.ctx, { name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13', price: price(12999, 'USD') });
  await createProduct(s.owner.ctx, { name: 'Screen part', sku: 'SCR-A', price: price(6000, 'USD'), cost: price(3000, 'USD') });
  const t = await checkIn(s.owner.ctx, {
    newCustomer: { kind: 'PERSON', firstName: 'Ada', lastName: 'Access', phones: [{ number: phone('US') }], email: `ada.${Date.now()}@qa.test` },
  });
  await addCustom(s.owner.ctx, t.id, 'Screen replacement', 12999, 'USD');
  const ph = await uploadPhoto(s.owner.ctx, t.id, jpeg(), { caption: 'Front' });
  await ok(s.owner.ctx, 'PATCH', `/api/tickets/${t.id}/attachments/${ph.body.id}`, { visibility: 'CUSTOMER' });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/notes`, { body: 'Screen ordered', visibility: 'CUSTOMER' });
  // The public page uses a second ticket (a sent quote); the staff ticket keeps an unsent quote so Send quote opens.
  const t2 = await checkIn(s.owner.ctx, { newCustomer: { kind: 'PERSON', firstName: 'Ada', lastName: 'Access', phones: [{ number: phone('US') }] } });
  await addCustom(s.owner.ctx, t2.id, 'Screen replacement', 12999, 'USD');
  const p2 = await uploadPhoto(s.owner.ctx, t2.id, jpeg(), { caption: 'Front' });
  await ok(s.owner.ctx, 'PATCH', `/api/tickets/${t2.id}/attachments/${p2.body.id}`, { visibility: 'CUSTOMER' });
  await ok(s.owner.ctx, 'POST', `/api/tickets/${t2.id}/notes`, { body: 'Screen ordered', visibility: 'CUSTOMER' });
  const q = await sendQuote(s.owner.ctx, t2.id, { copyOnly: true });
  ids = { ticket: t.id, token: /\/s\/([A-Za-z0-9_-]{22})/.exec(q.body.approvalUrl)![1]!, unsub: null, email: s.owner.email };
});

test.use({ actionTimeout: 15_000, navigationTimeout: 30_000 });

const h1 = (name?: string | RegExp) => async (p: Page) => {
  await expect(p.getByRole('heading', { level: 1, ...(name ? { name } : {}) }).first()).toBeVisible();
  await p.waitForTimeout(700);
};

function targets(): Target[] {
  const t = `/tickets/${ids.ticket}`;
  return [
    { name: 'price-list', url: '/settings/price-list', ready: h1('Price list') },
    {
      name: 'price-list-new-service',
      url: '/settings/price-list',
      ready: h1('Price list'),
      open: async (p) => {
        await p.getByRole('button', { name: 'New service' }).first().click();
        await expect(p.getByRole('dialog')).toBeVisible();
        await p.waitForTimeout(500);
      },
    },
    {
      name: 'price-list-import',
      url: '/settings/price-list',
      ready: h1('Price list'),
      open: async (p) => {
        await p.getByRole('button', { name: 'Import' }).first().click();
        await expect(p.getByRole('dialog')).toBeVisible();
        await p.waitForTimeout(500);
      },
    },
    {
      name: 'price-list-parts',
      url: '/settings/price-list',
      ready: h1('Price list'),
      open: async (p) => {
        await p.getByRole('navigation', { name: 'Price list' }).getByRole('button', { name: 'Parts' }).click();
        await p.waitForTimeout(500);
      },
    },
    { name: 'printing-settings', url: '/settings/printing', ready: h1('Receipts & printing') },
    { name: 'notifications-channels', url: '/settings/notifications', ready: h1('Notifications') },
    { name: 'notifications-templates', url: '/settings/notifications?tab=templates', ready: h1('Notifications') },
    { name: 'notifications-quiet', url: '/settings/notifications?tab=quiet-hours', ready: h1('Notifications') },
    { name: 'notifications-usage', url: '/settings/notifications?tab=usage', ready: h1('Notifications') },
    { name: 'notifications-log', url: '/settings/notifications?tab=log', ready: h1('Notifications') },
    { name: 'notifications-unmatched', url: '/settings/notifications?tab=unmatched', ready: h1('Notifications') },
    { name: 'ticket-detail-s3', url: t, ready: h1(/^T-/) },
    {
      name: 'send-quote-dialog',
      url: t,
      ready: h1(/^T-/),
      open: async (p) => {
        await p.getByRole('region', { name: 'Quote' }).getByRole('button', { name: /Send (updated )?quote/ }).first().click();
        await expect(p.getByRole('dialog')).toBeVisible();
        await p.waitForTimeout(600);
      },
    },
    {
      name: 'send-update-dialog',
      url: t,
      ready: h1(/^T-/),
      open: async (p) => {
        await p.getByRole('button', { name: 'Send update' }).click();
        await expect(p.getByRole('dialog')).toBeVisible();
        await p.waitForTimeout(600);
      },
    },
    {
      name: 'record-approval-dialog',
      url: t,
      ready: h1(/^T-/),
      open: async (p) => {
        await p.getByRole('button', { name: 'Record approval' }).click();
        await expect(p.getByRole('dialog')).toBeVisible();
        await p.waitForTimeout(600);
      },
    },
    {
      name: 'print-menu',
      url: t,
      ready: h1(/^T-/),
      open: async (p) => {
        await p.getByRole('button', { name: 'Print' }).first().click();
        await expect(p.getByRole('menu')).toBeVisible();
        await p.waitForTimeout(400);
      },
    },
    { name: 'print-receipt', url: `/print/tickets/${ids.ticket}/intake_receipt?format=FULL_PAGE`, ready: h1(/Intake receipt/), noFrames: true },
    { name: 'print-label', url: `/print/tickets/${ids.ticket}/device_label`, ready: h1(/label/i), noFrames: true },
    { name: 'checkin-s3', url: '/tickets/new', ready: h1() },
  ];
}

test('A11Y-S3 axe on every Sprint 3 staff page and dialog (owner, 1440)', async ({ page }) => {
  test.setTimeout(300_000);
  await page.addInitScript(() => {
    window.print = () => undefined;
  });
  await signInContext(page, ids.email);
  const failures: string[] = [];
  for (const t of targets()) {
    try {
      await page.goto(t.url);
      await t.ready(page);
      if (t.open) await t.open(page);
    } catch (e) {
      failures.push(`${t.name}: could not open (${(e as Error).message.split('\n')[0]})`);
      continue;
    }
    const v = await axe(page, [], { frames: !t.noFrames });
    if (v.length) failures.push(`${t.name}: ${v.join(' | ')}`);
  }
  test.info().annotations.push({ type: 'axe', description: failures.join('\n') || 'none' });
  expect(failures).toEqual([]);
});

test('A11Y-S3-public axe on the public status page at 390 px (quote pending, approve form open, invalid link) and the unsubscribe page', async ({ browser }) => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, baseURL: BASE });
  const page = await ctx.newPage();
  const failures: string[] = [];
  await page.goto(`/s/${ids.token}`);
  await expect(page.getByText(/Hi Ada/)).toBeVisible();
  await page.waitForTimeout(500);
  let v = await axe(page);
  if (v.length) failures.push(`public: ${v.join(' | ')}`);
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (over > 0) failures.push(`public: horizontal overflow ${over}px at 390`);
  await page.getByRole('button', { name: 'Approve quote' }).click();
  await page.waitForTimeout(400);
  v = await axe(page);
  if (v.length) failures.push(`public-approve-open: ${v.join(' | ')}`);
  await page.screenshot({ path: shot3('a11y-public-approve-390'), fullPage: true });
  await page.goto(`/s/${'Z'.repeat(22)}`);
  await page.waitForTimeout(500);
  v = await axe(page);
  if (v.length) failures.push(`public-invalid: ${v.join(' | ')}`);
  // Public page at 1024 too (DoD: 1024 and 375/390).
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto(`/s/${ids.token}`);
  await expect(page.getByText(/Hi Ada/)).toBeVisible();
  const over2 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (over2 > 0) failures.push(`public: horizontal overflow ${over2}px at 1024`);
  await page.screenshot({ path: shot3('layout-1024-public'), fullPage: true });
  await ctx.close();
  test.info().annotations.push({ type: 'axe', description: failures.join('\n') || 'none' });
  expect(failures).toEqual([]);
  void pwRequest;
});

for (const width of [1024, 1440]) {
  test(`LAYOUT-S3-${width} no horizontal scroll on Sprint 3 pages; truncation listed`, async ({ page }) => {
    test.setTimeout(300_000);
    await page.setViewportSize({ width, height: width === 1024 ? 768 : 900 });
    await page.addInitScript(() => {
      window.print = () => undefined;
    });
    await signInContext(page, ids.email);
    const problems: string[] = [];
    for (const t of targets().filter((x) => !x.open || /dialog/.test(x.name))) {
      try {
        await page.goto(t.url);
        await t.ready(page);
        if (t.open) await t.open(page);
      } catch (e) {
        problems.push(`${t.name}: could not open (${(e as Error).message.split('\n')[0]})`);
        continue;
      }
      const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (over > 0) problems.push(`${t.name}: horizontal overflow ${over}px`);
      const cut = await page.evaluate(() =>
        [
          ...new Set(
            [...document.querySelectorAll('main *, [role="main"] *, [role="dialog"] *')]
              .filter((e) => (e as HTMLElement).scrollWidth > (e as HTMLElement).clientWidth + 1 && getComputedStyle(e).textOverflow === 'ellipsis')
              .map((e) => (e.textContent ?? '').trim())
              .filter((x) => x && x.length <= 60),
          ),
        ].slice(0, 8),
      );
      if (cut.length) problems.push(`${t.name}: truncated ${JSON.stringify(cut)}`);
      await page.screenshot({ path: shot3(`layout-${width}-${t.name}`) });
    }
    test.info().annotations.push({ type: 'layout', description: problems.join('\n') || 'none' });
    expect(problems.filter((p) => /overflow|could not open/.test(p))).toEqual([]);
  });
}

void ({} as Json);
