import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { expect, test } from '@playwright/test';
import {
  addMemberApi,
  auditEvents,
  jsonHeaders,
  newOwnerShop,
  SEED,
  shot,
  signInContext,
  sql,
  uniqueEmail,
} from './support/stack';

test.describe('Audit log viewer (AU1)', () => {
  test("AUD-01 manager sees the owner's events, filters by group, opens a diff; the log is read-only", async ({
    page,
  }) => {
    await signInContext(page, SEED.manager);
    await page.goto('/settings/audit');
    await expect(page.getByRole('heading', { level: 1, name: 'Audit log' })).toBeVisible();
    // Seed: owner's invite and time-entry fix, plus the System auto-close.
    await expect(page.getByRole('cell', { name: 'Demo Owner' }).first()).toBeVisible();
    await page.getByRole('combobox', { name: 'Action' }).click();
    await page.getByRole('option', { name: 'All staff & invites' }).click();
    await expect(page.getByRole('link', { name: 'Exported timesheet' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Deactivated' })).toBeVisible();
    await page.getByRole('link', { name: 'Invited' }).first().click();
    const drawer = page.getByRole('dialog', { name: 'Audit event' });
    await expect(drawer.getByRole('row', { name: /Email/ })).toContainText('new.hire@demo.test');
    await expect(drawer.getByRole('row', { name: /Role/ })).toContainText('Front desk');
    // Created event: only an After value.
    await expect(drawer.getByRole('columnheader', { name: 'Before' })).toHaveCount(0);
    await page.screenshot({ path: shot('aud-01-drawer') });
    await page.keyboard.press('Escape');

    // No API to change or delete entries.
    const ev = (await auditEvents(page.request))[0]!;
    for (const method of ['patch', 'delete', 'put'] as const) {
      const r = await page.request[method](`/api/audit-events/${ev.id}`, {
        headers: jsonHeaders,
        data: {},
      });
      expect.soft([404, 405], `${method} audit event`).toContain(r.status());
    }
  });

  test('AUD-02 the API database role cannot UPDATE or DELETE audit_logs', () => {
    const root = new URL('../../', import.meta.url).pathname;
    const env = readFileSync(`${root}.env`, 'utf8');
    const appUrl = /^APP_DATABASE_URL=(.*)$/m.exec(env)![1]!.trim();
    const run = (q: string) => {
      try {
        execFileSync('psql', [appUrl, '-v', 'ON_ERROR_STOP=1', '-qtA', '-c', q], {
          encoding: 'utf8',
          stdio: 'pipe',
        });
        return 'ok';
      } catch (e) {
        return String((e as { stderr?: string }).stderr ?? e);
      }
    };
    // Set the RLS shop context the same way the app would not matter: privilege check fails first.
    expect(run('UPDATE audit_logs SET action = action')).toMatch(/permission denied/);
    expect(run('DELETE FROM audit_logs')).toMatch(/permission denied/);
    expect(Number(sql('SELECT count(*) FROM audit_logs'))).toBeGreaterThan(0);
  });
});

test('AUD-03 merely viewing Timesheets must not write "Exported timesheet" audit events', async ({
  page,
}) => {
  const owner = await newOwnerShop('US', 'Viewer');
  await signInContext(page, owner.email);
  await page.goto('/settings/timesheets');
  await expect(page.getByRole('heading', { level: 1, name: 'Timesheets' })).toBeVisible();
  await page.waitForTimeout(2500);
  const actions = (await auditEvents(owner.ctx)).map((e) => e.action);
  test.info().annotations.push({ type: 'audit after viewing', description: actions.join(', ') });
  expect(actions).not.toContain('timesheet.exported');
});

test.describe('Timesheet flags and the long-shift clock warning (C1.4, C2.4)', () => {
  /**
   * Sprint 7 BF2: FLAG-01 used to pass only when "now - 15 h" fell on the previous New York day. "Still open" means
   * "open, and its shop-local start day has ended", so the test now picks the shop's clock instead of the wall
   * clock: it moves the shop to time zones whose local "today" is not a Monday (the timesheet's default range is this
   * week, Monday-based) and clocks the technician in at 01:00 on the shop-local *yesterday*. That entry is always
   * > 14 h old ("Long shift", top-bar warning), always from an ended day ("Still open") and always in "This week".
   * Two zones with different local hours = two simulated times on every run; run with --repeat-each=20 to check.
   */
  const CANDIDATE_ZONES = ['America/New_York', 'Pacific/Kiritimati', 'Pacific/Tongatapu', 'Pacific/Honolulu', 'Pacific/Pago_Pago', 'Asia/Karachi', 'Europe/London', 'America/Los_Angeles'];
  const local = (tz: string) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
        .formatToParts(new Date())
        .map((p) => [p.type, p.value]),
    );
    return { weekday: parts.weekday!, hour: Number(parts.hour) };
  };
  const zones = (() => {
    const ok = CANDIDATE_ZONES.filter((tz) => local(tz).weekday !== 'Mon');
    const second = ok.find((tz) => local(tz).hour !== local(ok[0]!).hour) ?? ok[0]!;
    return [ok[0]!, second];
  })();

  for (const [i, tz] of zones.entries()) {
    test(`FLAG-01 a >14h open entry shows the top-bar warning and "Long shift"/"Still open" flags with Needs review (simulated clock ${i + 1})`, async ({
      page,
    }) => {
      const owner = await newOwnerShop('US', 'Flags');
      sql(`UPDATE shops SET timezone = '${tz}' WHERE id = '${owner.shop.id}'`);
      const tEmail = uniqueEmail('longshift');
      const tech = await addMemberApi(owner.ctx, tEmail, 'TECHNICIAN', 'Larry Long');
      expect(
        (await tech.post('/api/timeclock/clock-in', { headers: jsonHeaders, data: {} })).status(),
      ).toBeLessThan(300);
      // 01:00 on the shop-local yesterday (≥ 24 h ago, an ended day, inside this Monday-based week).
      sql(
        `UPDATE time_entries SET "clockInAt" = ((date_trunc('day', now() AT TIME ZONE '${tz}') - interval '23 hours') AT TIME ZONE '${tz}') AT TIME ZONE 'UTC' WHERE "shopId" = '${owner.shop.id}' AND "clockOutAt" IS NULL`,
      );
      // The rule, from the database's own clock: the entry's local day has ended and it is over 14 h long.
      expect(
        sql(
          `SELECT (("clockInAt" AT TIME ZONE 'UTC' AT TIME ZONE '${tz}')::date < (now() AT TIME ZONE '${tz}')::date) AND (now() - ("clockInAt" AT TIME ZONE 'UTC')) > interval '14 hours' FROM time_entries WHERE "shopId" = '${owner.shop.id}' AND "clockOutAt" IS NULL`,
        ),
      ).toBe('t');

      await signInContext(page, tEmail);
      await page.goto('/');
      await page.getByRole('button', { name: /Clocked in/ }).click();
      await expect(page.getByText(/Still clocked in since .+\./)).toBeVisible();
      await expect(page.getByText('Clock out and ask a manager to fix the time.')).toBeVisible();
      if (i === 0) await page.screenshot({ path: shot('flag-01-long-shift-warning') });
      await page.keyboard.press('Escape');

      await signInContext(page, owner.email);
      await page.goto('/settings/timesheets');
      await expect(page.getByRole('switch', { name: /Needs review \(1\)/ })).toBeVisible();
      await expect(page.getByText('Still open').first()).toBeVisible();
      await expect(page.getByText('Long shift').first()).toBeVisible();

      // Range over 93 days is refused by the API.
      const r = await owner.ctx.get('/api/timesheets?from=2026-01-01&to=2026-06-01');
      expect(r.status()).toBe(400);
    });
  }
});
