import { expect, test } from '@playwright/test';
import { inviteApi, newOwnerShop, shot, signInContext, uniqueEmail } from './support/stack';

/* Sprint 6 seat limit (F29, §12.1): 5 users in the trial (active staff + pending invites); the 6th is refused. */

test('SEAT-01 a trial shop has 5 users; the 6th invite is refused with the trial copy', async ({ page }) => {
  const o = await newOwnerShop('US', 'Seats');
  for (let i = 0; i < 4; i++) {
    const res = await inviteApi(o.ctx, uniqueEmail(`seat${i}`), 'TECHNICIAN');
    expect(res.status(), await res.text()).toBeLessThan(300);
  }
  const sixth = await inviteApi(o.ctx, uniqueEmail('seat6'), 'TECHNICIAN');
  expect(sixth.status()).toBeGreaterThanOrEqual(400);
  const body = await sixth.json();
  expect(body.code).toBe('SEAT_LIMIT_REACHED');
  expect(body.details).toMatchObject({ limit: 5, isTrial: true });

  await signInContext(page, o.email);
  await page.goto('/settings/staff');
  await expect(page.getByText('5 of 5 used')).toBeVisible();
  await expect(page.getByText('Your trial includes 5 users. Extra users are available after you subscribe.').filter({ visible: true }).first()).toBeVisible();
  await page.screenshot({ path: shot('seat-01-staff') });
  const status = await (await o.ctx.get('/api/billing/status')).json();
  expect(status.seats).toMatchObject({ used: 5, limit: 5 });
});
