import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ME_WITH_SHOP } from './support/mock-api';
import { selectOption } from './support/select';
import { ME_NO_SHOP, VALID_CODE, mockSite } from './support/sprint7';

/** Sprint 7 public side: site, pricing, legal, help center, early access, pilot sign-up, contact support (all mocked). */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  expect(
    result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
}

const VIEWPORTS = [
  { width: 375, height: 812 },
  { width: 1024, height: 768 },
  { width: 1440, height: 900 },
];

test.describe('marketing site', () => {
  test('signed-out / is the marketing home, noindex until public', async ({ page }) => {
    await mockSite(page);
    const res = await page.goto('/');
    expect(res?.headers()['x-robots-tag']).toContain('noindex');
    await expect(
      page.getByRole('heading', { level: 1, name: 'Run your repair shop from one screen' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Request early access' }).first()).toBeVisible();
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
    await page.getByRole('link', { name: 'Pricing' }).first().click();
    await expect(page).toHaveURL(/\/pricing/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'One plan. Everything included.' }),
    ).toBeVisible();
  });

  test('signed-in / is the dashboard (session cookie, U4)', async ({ page }) => {
    await mockSite(page, { me: ME_WITH_SHOP, sessionCookie: true });
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Welcome, Alex' })).toBeVisible();
  });

  test('the internal /site routes are not reachable', async ({ page }) => {
    await mockSite(page);
    const res = await page.goto('/site/out-us');
    expect(res?.status()).toBe(404);
  });

  test('pricing switches region and keeps it in the URL', async ({ page }) => {
    await mockSite(page);
    await page.goto('/pricing?region=uk');
    await expect(page.getByText('£40', { exact: true }).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await page.getByRole('radio', { name: 'US' }).click();
    await expect(page).toHaveURL(/region=us/);
    await expect(page.getByText('$50', { exact: true }).first()).toBeVisible();
    await page.getByRole('radio', { name: 'Pakistan' }).click();
    await expect(page.getByText(/SMS bundles aren.t available in Pakistan yet/)).toBeVisible();
    await expect(page.getByText(/Pricing preview/)).toBeVisible();
  });

  test.describe('without JavaScript', () => {
    test.use({ javaScriptEnabled: false });
    test('pricing region links work', async ({ page }) => {
      await mockSite(page);
      await page.goto('/pricing');
      await page.getByRole('group', { name: 'Region' }).getByRole('link', { name: 'UK' }).click();
      await expect(page).toHaveURL(/region=uk/);
      await expect(page.getByText('£40', { exact: true }).first()).toBeVisible();
    });
  });

  test('legal pages show the draft banner and legal placeholders', async ({ page }) => {
    await mockSite(page);
    await page.goto('/legal/terms');
    await expect(page.getByRole('heading', { level: 1, name: 'Terms of Service' })).toBeVisible();
    await expect(page.getByText(/Draft – under legal review – not in force/)).toBeVisible();
    await expect(page.getByText('Legal text needed').first()).toBeVisible();
  });

  for (const viewport of VIEWPORTS) {
    test(`axe: site pages at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockSite(page);
      for (const path of [
        '/',
        '/features',
        '/pricing?region=us',
        '/pricing?region=uk',
        '/pricing?region=pk',
        '/legal/privacy',
        '/early-access',
      ]) {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await axe(page);
      }
    });
  }

  test('mobile menu opens the site pages', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await mockSite(page);
    await page.goto('/');
    await page.getByRole('button', { name: 'Open menu' }).click();
    await expect(page.getByRole('link', { name: 'Features' }).last()).toBeVisible();
  });
});

test.describe('help center', () => {
  test('index, search, no results and an article', async ({ page }) => {
    await mockSite(page);
    await page.goto('/help');
    await expect(page.getByRole('heading', { level: 1, name: 'Help center' })).toBeVisible();
    const search = page.getByRole('searchbox', { name: 'Search help' });
    await search.fill('thermal');
    await expect(
      page.getByRole('link', { name: /Printing receipts and labels/ }).first(),
    ).toBeVisible();
    await search.fill('zzqx nothing');
    await expect(page.getByRole('heading', { level: 2, name: /No articles match/ })).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).click();
    await page
      .getByRole('link', { name: /Check in a device/ })
      .first()
      .click();
    await expect(page.getByRole('heading', { level: 1, name: 'Check in a device' })).toBeVisible();
    await expect(page.getByText('Video coming soon')).toBeVisible();
    await expect(page.locator('iframe')).toHaveCount(0);
    await expect(page.getByRole('heading', { level: 2, name: 'Related articles' })).toBeVisible();
    await expect(page.getByText('Still stuck?')).toBeVisible();
    await page.getByRole('button', { name: 'Yes' }).click();
    await expect(page.getByText('Thanks for telling us.')).toBeVisible();
  });

  test('market filter shows one country, from the link too', async ({ page }) => {
    await mockSite(page);
    await page.goto('/help/set-up-tax');
    await expect(page.getByRole('heading', { level: 3, name: 'In the UK' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'In the US' })).toBeVisible();
    // Let the router finish hydrating first, so its initial history entry can't replace ours.
    await page.waitForLoadState('networkidle');
    await page.getByRole('radio', { name: 'UK' }).click();
    await expect(page.getByRole('heading', { level: 3, name: 'In the US' })).toBeHidden();
    await expect(page).toHaveURL(/market=GB/);
    await page.goto('/help/set-up-tax?market=PK');
    await expect(page.getByText(/Showing steps for/)).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'In Pakistan' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 3, name: 'In the UK' })).toBeHidden();
  });

  test('category and what\u2019s new; unknown articles are not found', async ({ page }) => {
    await mockSite(page);
    await page.goto('/help/c/sales');
    await expect(page.getByRole('heading', { level: 1, name: 'Sales & register' })).toBeVisible();
    await page.goto('/help/whats-new');
    await expect(page.getByRole('heading', { level: 1, name: "What's new" })).toBeVisible();
    // The import and account-security articles are published now that their app routes exist (feat/s7-app);
    // drafts staying out of the build is covered by lib/content/content.test.ts.
    const published = await page.goto('/help/import-open-repairs');
    expect(published?.status()).toBe(200);
    const missing = await page.goto('/help/not-an-article');
    expect(missing?.status()).toBe(404);
  });

  test('help data JSON for the in-app side', async ({ request }) => {
    const index = await (await request.get('/help-data/index.json')).json();
    expect(index.routes['/tickets/new']).toContain('check-in-a-device');
    const article = await (await request.get('/help-data/articles/check-in-a-device')).json();
    expect(article.title).toBe('Check in a device');
  });

  for (const viewport of VIEWPORTS) {
    test(`axe: help pages at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockSite(page);
      for (const path of [
        '/help',
        '/help/c/tickets',
        '/help/printing-receipts-and-labels',
        '/help/set-up-tax?market=GB',
        '/help/whats-new',
      ]) {
        await page.goto(path);
        await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
        await axe(page);
      }
    });
  }

  test('robots disallows everything until public', async ({ request }) => {
    const txt = await (await request.get('/robots.txt')).text();
    expect(txt).toMatch(/Disallow: \//);
  });
});

test.describe('early access', () => {
  test('sends a request and thanks the visitor', async ({ page }) => {
    const state = await mockSite(page);
    await page.goto('/early-access?region=uk');
    await page.getByRole('textbox', { name: 'Your name' }).fill('Priya Shah');
    await page.getByRole('textbox', { name: 'Shop name' }).fill('Fix It Camden');
    await page.getByRole('textbox', { name: 'Email' }).fill('priya@fixit.co.uk');
    await expect(page.getByRole('combobox', { name: 'Country' })).toContainText('United Kingdom');
    await page.getByRole('radio', { name: '2–5' }).click();
    await page.getByRole('button', { name: 'Request access' }).click();
    await expect(page.getByRole('heading', { name: "Thanks, we'll be in touch." })).toBeFocused();
    const call = state.calls.find((c) => c.path === '/api/early-access');
    expect(call?.body).toMatchObject({ name: 'Priya Shah', country: 'GB', staffCount: '2-5' });
    expect((call?.body as Record<string, unknown>).website).toBeUndefined();
  });

  test('validation, then a rate limit', async ({ page }) => {
    await mockSite(page, { earlyAccess: 'rate' });
    await page.goto('/early-access');
    await page.getByRole('button', { name: 'Request access' }).click();
    await expect(page.getByText('Choose how many staff you have').first()).toBeVisible();
    await page.getByRole('textbox', { name: 'Your name' }).fill('Sam');
    await page.getByRole('textbox', { name: 'Shop name' }).fill('Sam Fix');
    await page.getByRole('textbox', { name: 'Email' }).fill('sam@example.com');
    await selectOption(page, 'Country', 'Pakistan');
    await page.getByRole('radio', { name: 'Just me' }).click();
    await page.getByRole('button', { name: 'Request access' }).click();
    await expect(page.getByText(/You've sent a few requests already/)).toBeVisible();
  });
});

test.describe('pilot sign-up', () => {
  test('code step, then the account step with the code', async ({ page }) => {
    const state = await mockSite(page);
    await page.goto('/sign-up');
    await expect(
      page.getByText('RepairOS is in a private pilot. Enter the code we sent you.'),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Request early access' })).toBeVisible();
    const field = page.getByRole('textbox', { name: 'Pilot code' });
    await field.fill('wxyz9999');
    await expect(field).toHaveValue('WXYZ-9999');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(
      page.getByText("This code isn't valid. Check the link or contact us.").first(),
    ).toBeVisible();
    await field.fill('abcd 1234');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Welcome to the RepairOS pilot')).toBeVisible();
    await expect(page.getByText('Your shop is complimentary for 60 days.')).toBeVisible();
    await page.getByRole('textbox', { name: 'Your name' }).fill('Alex Morgan');
    await page.getByRole('textbox', { name: 'Work email' }).fill('alex@fixitphones.co.uk');
    await page.getByLabel('Password').fill('long-enough-password');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page).toHaveURL(/\/onboarding/);
    const call = state.calls.find((c) => c.path === '/api/auth/sign-up/email');
    expect(call?.body).toMatchObject({ pilotCode: VALID_CODE });
  });

  test('?code= is checked on load and lands on the account step', async ({ page }) => {
    await mockSite(page);
    await page.goto(`/sign-up?code=${VALID_CODE}`);
    await expect(page.getByText('Welcome to the RepairOS pilot')).toBeVisible();
    await page.getByRole('button', { name: `Change code ${VALID_CODE}` }).click();
    await expect(page.getByRole('textbox', { name: 'Pilot code' })).toHaveValue(VALID_CODE);
  });

  test('a code rejected at sign-up goes back to the code step', async ({ page }) => {
    await mockSite(page, { signUp: 'code_invalid' });
    await page.goto(`/sign-up?code=${VALID_CODE}`);
    await page.getByRole('textbox', { name: 'Your name' }).fill('Alex Morgan');
    await page.getByRole('textbox', { name: 'Work email' }).fill('alex@fixitphones.co.uk');
    await page.getByLabel('Password').fill('long-enough-password');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(
      page.getByText("This code isn't valid. Check the link or contact us.").first(),
    ).toBeVisible();
  });

  test('open mode: the form only, an invalid promo code warns', async ({ page }) => {
    await mockSite(page, { mode: 'open' });
    await page.goto('/sign-up?code=NOPE-0000');
    await expect(page.getByRole('textbox', { name: 'Your name' })).toBeVisible();
    await expect(
      page.getByText("This code isn't valid, but you can still start a free trial."),
    ).toBeVisible();
  });

  test('rate limited code checks disable Continue', async ({ page }) => {
    await mockSite(page, { codeCheck: 'rate' });
    await page.goto('/sign-up');
    await page.getByRole('textbox', { name: 'Pilot code' }).fill('ABCD-0000');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Too many tries. Try again in an hour.').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  test('onboarding locks the country set by the code', async ({ page }) => {
    await mockSite(page, { me: ME_NO_SHOP, sessionCookie: true, lockedCountry: 'GB' });
    await page.goto('/onboarding');
    const country = page.getByRole('combobox', { name: 'Country' });
    await expect(country).toContainText('United Kingdom');
    await expect(country).toBeDisabled();
    await expect(
      page.getByText('Set by your pilot code. Contact us if your shop is in another country.'),
    ).toBeVisible();
  });

  for (const viewport of VIEWPORTS) {
    test(`axe: sign-up steps at ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockSite(page);
      await page.goto('/sign-up');
      await expect(page.getByRole('textbox', { name: 'Pilot code' })).toBeVisible();
      await axe(page);
      await page.goto(`/sign-up?code=${VALID_CODE}`);
      await expect(page.getByText('Welcome to the RepairOS pilot')).toBeVisible();
      await axe(page);
    });
  }

  test('the auth wordmark links to the site home', async ({ page }) => {
    await mockSite(page);
    await page.goto('/sign-in');
    await page.getByRole('link', { name: 'RepairOS home' }).click();
    await expect(
      page.getByRole('heading', { level: 1, name: 'Run your repair shop from one screen' }),
    ).toBeVisible();
  });
});

test.describe('contact support', () => {
  test('/?support=1 opens the dialog and sends with context', async ({ page }) => {
    const state = await mockSite(page, { me: ME_WITH_SHOP, sessionCookie: true });
    await page.goto('/?support=1');
    const dialog = page.getByRole('dialog', { name: 'Contact support' });
    await expect(dialog).toBeVisible();
    await dialog
      .getByRole('textbox', { name: 'Message' })
      .fill('The receipt prints blank on my thermal printer.');
    await dialog.getByRole('button', { name: 'Expand' }).click();
    await expect(dialog.getByText('Fix It Phones')).toBeVisible();
    await axe(page);
    await dialog.getByRole('button', { name: 'Send' }).click();
    await expect(
      dialog.getByRole('heading', { name: "Thanks. We'll reply by email." }),
    ).toBeVisible();
    const call = state.calls.find((c) => c.path === '/api/support/requests');
    expect(call?.body).toMatchObject({ topic: 'QUESTION', context: { path: '/' } });
    await page.locator('#support-sent').getByRole('button', { name: 'Close' }).click();
    await expect(page).not.toHaveURL(/support=1/);
  });

  test('rate limit and discard prompt', async ({ page }) => {
    await mockSite(page, { me: ME_WITH_SHOP, sessionCookie: true, support: 'rate' });
    await page.goto('/?support=1&topic=IMPORT_HELP');
    const dialog = page.getByRole('dialog', { name: 'Contact support' });
    await expect(dialog.getByText('Send us your export by email')).toBeVisible();
    await dialog
      .getByRole('textbox', { name: 'Message' })
      .fill('Please help me import my customers.');
    await dialog.getByRole('button', { name: 'Send' }).click();
    await expect(dialog.getByText("You've sent 5 messages this hour").first()).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('alertdialog', { name: 'Discard your message?' })).toBeVisible();
    await page.getByRole('button', { name: 'Keep writing' }).click();
    await expect(dialog.getByRole('textbox', { name: 'Message' })).toHaveValue(
      'Please help me import my customers.',
    );
  });
});
