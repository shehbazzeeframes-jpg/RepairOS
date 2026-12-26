import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page, type Route } from '@playwright/test';
import { TakeDepositInput } from '@repairos/contracts';
import { ME_WITH_SHOP, apiError, toast } from './support/mock-api';
import { mockSprint5, seedTicketLines } from './support/sprint5';
import { BACKUP_CODES, GOOD_CODE, batchFixture, mockSprint7 } from './support/sprint7-app';

/** Sprint 7 code-review follow-ups in the web app: B1 (backup codes), S7 (re-check limit), S5 (stuck imports), N6, PERF-02. */

async function axe(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

const BUSY = 'RepairOS is busy right now, so this may not have finished. Check, then try again in a few seconds.';

// ---------- B1: new backup codes need a current authenticator code ----------

test('new backup codes: the dialog sends the password and the authenticator code', async ({ page }) => {
  const api = await mockSprint7(page, { world: { twoFactorEnabled: true, backupCodesLeft: 2 } });
  await page.goto('/profile/security');
  await page.getByRole('button', { name: 'Get new backup codes' }).last().click();
  const dialog = page.getByRole('dialog', { name: 'Get new backup codes' });
  await expect(dialog.getByLabel('6-digit code from your authenticator app')).toBeVisible();
  await axe(page);

  // Both fields are required before anything is sent.
  await dialog.getByRole('button', { name: 'Get new codes' }).click();
  await expect(dialog.getByRole('textbox', { name: 'Your password' })).toHaveAccessibleDescription(/Enter your password\./);
  expect(api.calls('POST', '/api/auth/two-factor/generate-backup-codes')).toHaveLength(0);

  // Keyboard only: password, Tab to the code, Enter submits.
  await dialog.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
  await page.keyboard.press('Tab');
  await expect(dialog.getByLabel('6-digit code from your authenticator app')).toBeFocused();
  await page.keyboard.type('000000');
  await page.keyboard.press('Enter');
  await expect(dialog.getByLabel('6-digit code from your authenticator app')).toHaveAccessibleDescription(/That code isn't right/);

  await dialog.getByLabel('6-digit code from your authenticator app').fill(GOOD_CODE);
  await dialog.getByRole('button', { name: 'Get new codes' }).click();
  const saved = page.getByRole('alertdialog').or(page.getByRole('dialog'));
  await expect(saved.getByText(BACKUP_CODES[0]!)).toBeVisible();
  await saved.getByLabel("I've saved my backup codes").check();
  await saved.getByRole('button', { name: 'Done' }).click();
  await expect(saved).toBeHidden();

  expect(api.calls('POST', '/api/auth/two-factor/generate-backup-codes').map((c) => c.body)).toEqual([
    { password: 'correct horse', code: '000000' },
    { password: 'correct horse', code: GOOD_CODE },
  ]);
});

test('new backup codes: 5 wrong codes lock it with "Try again in N minutes"', async ({ page }) => {
  const api = await mockSprint7(page, { world: { twoFactorEnabled: true, backupCodesLeft: 8, twoFactorFailures: 4 } });
  await page.goto('/profile/security');
  await page.getByRole('button', { name: 'Get new backup codes' }).click();
  const dialog = page.getByRole('dialog', { name: 'Get new backup codes' });
  await dialog.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
  // The fifth wrong code locks the codes; the next try answers 429 with Retry-After.
  await dialog.getByLabel('6-digit code from your authenticator app').fill('111111');
  await dialog.getByRole('button', { name: 'Get new codes' }).click();
  await expect(dialog.getByLabel('6-digit code from your authenticator app')).toHaveAccessibleDescription(/That code isn't right/);
  await dialog.getByLabel('6-digit code from your authenticator app').fill('222222');
  await dialog.getByRole('button', { name: 'Get new codes' }).click();
  await expect(dialog.getByText('Too many wrong codes. Try again in 15 minutes.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Get new codes' })).toBeDisabled();
  expect(api.calls('POST', '/api/auth/two-factor/generate-backup-codes')).toHaveLength(2);
});

test('turning on two-step verification while it is already on (409) says so and refreshes the page', async ({ page }) => {
  const api = await mockSprint7(page);
  await page.goto('/profile/security');
  await page.getByRole('button', { name: 'Turn on two-step verification' }).click();
  // Another tab finished the setup meanwhile.
  api.world.twoFactorEnabled = true;
  const dialog = page.getByRole('dialog', { name: 'Turn on two-step verification' });
  await dialog.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
  await dialog.getByRole('button', { name: 'Continue' }).click();
  await expect(dialog.getByText('Two-step verification is already on')).toBeVisible();
  await dialog.getByRole('button', { name: 'Done' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Get new backup codes' }).first()).toBeVisible();
  expect(api.calls('POST', '/api/auth/two-factor/enable')).toHaveLength(1);
});

// ---------- S7: password re-check before revoking sessions ----------

test('signing out other sessions: a rate-limited password re-check shows when to try again', async ({ page }) => {
  const api = await mockSprint7(page, { world: { sessionFresh: false, recheckRateLimitedFor: 600 } });
  await page.goto('/profile/security');
  await page.getByRole('button', { name: 'Sign out of all other sessions' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out others' }).click();
  const confirm = page.getByRole('dialog', { name: 'Confirm your password' });
  await confirm.getByRole('textbox', { name: 'Your password' }).fill('correct horse');
  await confirm.getByRole('button', { name: 'Confirm' }).click();
  await expect(confirm.getByRole('textbox', { name: 'Your password' })).toHaveAccessibleDescription(/Too many wrong passwords\. Try again in 10 minutes\./);
  expect(api.calls('POST', '/api/me/sessions/revoke-others')).toHaveLength(2);
});

// ---------- S5: stuck imports ----------

const stuckBatch = (o: Parameters<typeof batchFixture>[0] = {}) =>
  batchFixture({ status: 'RUNNING', progressRows: 60, completedAt: null, undoUntil: null, stuck: true, canRetry: true, canCancel: true, ...o });

test('stuck import: Try again sends the job again', async ({ page }) => {
  const api = await mockSprint7(page, { world: { batches: [stuckBatch()], pollsToFinish: 10_000 } });
  await page.goto('/settings/imports/imp_1');
  await expect(page.getByText("This import hasn't moved for a while.")).toBeVisible();
  await axe(page);
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(toast(page, 'Import started again')).toBeVisible();
  await expect(page.getByText("This import hasn't moved for a while.")).toBeHidden();
  expect(api.calls('POST', '/api/imports/imp_1/retry')).toHaveLength(1);
});

test('stuck import: Cancel explains the outcome first, then stops it and offers Resume (1024)', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const api = await mockSprint7(page, { world: { batches: [stuckBatch()], pollsToFinish: 10_000 } });
  await page.goto('/settings/imports/imp_1');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Cancel this import?' });
  await expect(confirm).toContainText('Customers already imported stay. You can resume it later from this page');
  await axe(page);
  // "Keep it" changes nothing.
  await confirm.getByRole('button', { name: 'Keep it' }).click();
  await expect(confirm).toBeHidden();
  expect(api.calls('POST', '/api/imports/imp_1/cancel')).toHaveLength(0);

  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('alertdialog', { name: 'Cancel this import?' }).getByRole('button', { name: 'Cancel import' }).click();
  await expect(toast(page, 'Import cancelled')).toBeVisible();
  await expect(page.getByText('Cancelled at row 60. Resume to continue.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  expect(api.calls('POST', '/api/imports/imp_1/cancel')).toHaveLength(1);
});

test('stuck undo: the cancel dialog explains both undo outcomes', async ({ page }) => {
  await mockSprint7(page, { world: { batches: [stuckBatch({ status: 'UNDOING', completedAt: new Date(Date.now() - 86_400_000).toISOString() })], pollsToFinish: 10_000 } });
  await page.goto('/settings/imports/imp_1');
  await expect(page.getByText("This undo hasn't moved for a while.")).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Cancel the undo?' });
  await expect(confirm).toContainText('If nothing was deleted yet');
  await expect(confirm).toContainText('what was already deleted stays deleted');
});

test('import errors deleted after 7 days: no download, the note instead', async ({ page }) => {
  const note = 'Error details are no longer available: they were deleted on 2 Jan, 7 days after the import finished.';
  await mockSprint7(page, { world: { batches: [batchFixture({ errorsPurged: true, errorsNote: note, errorCsvUrl: null, lastError: 'Undone, except 3 customers used while the undo ran: they were kept.' })] } });
  await page.goto('/settings/imports/imp_1');
  await expect(page.getByText(note)).toBeVisible();
  await expect(page.getByText('Undone, except 3 customers used while the undo ran: they were kept.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Download errors' })).toHaveCount(0);
  await page.goto('/settings/imports');
  await page.getByRole('button', { name: /Actions for import of/ }).click();
  await expect(page.getByRole('menuitem', { name: 'View' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Download errors' })).toHaveCount(0);
});

// ---------- N6: "Paid before RepairOS" limit; PERF-02: 503 on a money write ----------

test('a "Paid before RepairOS" deposit over the imported deposit says how much is allowed', async ({ page }) => {
  const api = await mockSprint5(page, {
    me: ME_WITH_SHOP,
    handlers: {
      'POST /api/tickets/:id/deposits': (route: Route) =>
        route.fulfill({ status: 409, json: { ...apiError(409, 'CONFLICT', 'x'), code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 2000 } } }),
    },
  });
  api.s5.settings.otherPaymentMethods = [{ id: 'paid_before_repairos', label: 'Paid before RepairOS', active: true, usedCount: 0, systemKey: 'PAID_BEFORE_REPAIROS' }];
  seedTicketLines(api, 'tkt_1042', [{ description: 'Screen replacement', unitPriceMinor: 12900 }]);
  await page.goto('/tickets/tkt_1042');
  await page.getByRole('button', { name: 'Take deposit' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Take deposit · T-1042' });
  await dialog.getByRole('radio', { name: 'Paid before RepairOS' }).click();
  await dialog.getByRole('textbox', { name: 'Amount' }).fill('30');
  await dialog.getByRole('textbox', { name: 'Amount' }).press('Enter');
  await expect(dialog.getByText('You can record at most £20.00 as paid before RepairOS for this ticket.')).toBeVisible();
});

test('a 503 on a deposit shows the busy message calmly, is not retried, and the next press reuses the key', async ({ page }) => {
  const keys: (string | null)[] = [];
  const api = await mockSprint5(page, {
    me: ME_WITH_SHOP,
    handlers: {
      'POST /api/tickets/:id/deposits': (route: Route) => {
        keys.push(route.request().headers()['idempotency-key'] ?? null);
        TakeDepositInput.parse(route.request().postDataJSON());
        return route.fulfill({ status: 503, json: apiError(503, 'SERVICE_UNAVAILABLE', BUSY), headers: { 'retry-after': '2' } });
      },
    },
  });
  seedTicketLines(api, 'tkt_1042', [{ description: 'Screen replacement', unitPriceMinor: 12900 }]);
  await page.goto('/tickets/tkt_1042');
  await page.getByRole('button', { name: 'Take deposit' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Take deposit · T-1042' });
  await dialog.getByRole('textbox', { name: 'Cash received' }).fill('40');
  await dialog.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  // A warning banner in the dialog (not an error) and one info toast from the shared client.
  await expect(dialog.getByText(BUSY).first()).toBeVisible();
  await expect(toast(page, BUSY)).toHaveCount(1);
  // Never retried automatically (Retry-After is 2 s).
  await page.waitForTimeout(2_500);
  expect(keys).toHaveLength(1);
  await dialog.getByRole('textbox', { name: 'Cash received' }).press('Enter');
  await expect.poll(() => keys.length).toBe(2);
  expect(keys[1]).toBe(keys[0]);
});

test('a 503 on a page load shows the server message, not a generic error', async ({ page }) => {
  await mockSprint7(page, {
    handlers: { 'GET /api/imports': (route: Route) => route.fulfill({ status: 503, json: apiError(503, 'SERVICE_UNAVAILABLE', BUSY), headers: { 'retry-after': '2' } }) },
  });
  await page.goto('/settings/imports');
  await expect(page.getByText(BUSY).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Something went wrong on our side. Please try again.')).toHaveCount(0);
});
