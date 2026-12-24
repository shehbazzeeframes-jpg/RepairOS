import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { auditEvents, signInContext, sql } from './support/stack';
import { call, member, ok, type Json } from './support/sprint2';
import { money, product } from './support/sprint4';
import { custom, k, pl, sellOk, shop5 } from './support/sprint5qa';
import { csv, localDate, parseCsv, REPORT_KEYS, shopTz, shot6, SNAPSHOT_KEYS } from './support/sprint6qa';

/**
 * Sprint 6 QA: CSV export (EX1, F14, F16, F17, G4, G5) and the print view (PV1) on the real stack.
 */

test.describe.configure({ mode: 'serial' });


test('CSV-01 every report CSV: BOM, CRLF, RFC 4180, header width = row width, ends with the Total row, file name', async () => {
  test.setTimeout(120_000);
  for (const country of ['GB', 'PK'] as const) {
    const s = await shop5(country, `Csv${country}`, 0);
    const cur = s.currency;
    const unit = cur === 'PKR' ? 100 : 1;
    const tz = shopTz(s.shop.id);
    const today = localDate(tz);
    const p = await product(s.owner.ctx, cur, { name: `Case, "large"`, kind: 'ACCESSORY', price: money(1999 * unit, cur), cost: money(500 * unit, cur), openingStock: 5, reorderPoint: 10 });
    const sale = await sellOk(s.owner.ctx, s.sessionId, { lines: [pl(p.id)] });
    const r = await ok(s.owner.ctx, 'GET', `/api/invoices/${sale.invoice.id}/refundable`);
    const dry = await call(s.owner.ctx, 'POST', `/api/invoices/${sale.invoice.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines: [{ invoiceLineId: r.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [] }, k());
    await ok(s.owner.ctx, 'POST', `/api/invoices/${sale.invoice.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines: [{ invoiceLineId: r.lines[0].invoiceLineId, quantity: 1, restock: true }], reason: 'FAULTY', tenders: [{ method: 'CASH', amountMinor: dry.body.details.paidOutMinor }] }, k());
    for (const key of REPORT_KEYS) {
      const q = SNAPSHOT_KEYS.has(key) ? {} : { from: today, to: today };
      const c = await csv(s.owner.ctx, key, q);
      expect(c.status, `${key} CSV`).toBe(200);
      expect(c.headers['content-type']).toMatch(/^text\/csv; charset=utf-8/);
      const fname = /filename="([^"]+)"/.exec(c.headers['content-disposition'] ?? '')?.[1];
      expect(fname, `${key} file name`).toBe(`repairos-${key}-${today}_${today}.csv`);
      expect([...c.bytes.subarray(0, 3)], `${key} BOM`).toEqual([0xef, 0xbb, 0xbf]);
      expect(c.text.endsWith('\r\n'), `${key} CRLF at end`).toBe(true);
      expect(c.text.replace(/\r\n/g, '').includes('\n'), `${key} no bare LF outside quotes`).toBe(false);
      const rows = parseCsv(c.text).filter((x) => x.length > 1 || x[0] !== '');
      const width = rows[0]!.length;
      for (const row of rows) expect(row.length, `${key} row width`).toBe(width);
      expect(rows[rows.length - 1]![0], `${key} last row is Total`).toBe('Total');
      if (rows[0]!.some((h) => /\(|Currency/.test(h)) || rows[0]!.includes('Currency')) expect(rows[0]).toContain('Currency');
      // No currency symbols or thousands separators in money; PKR whole rupees.
      expect(c.text.includes('£') || c.text.includes('Rs '), `${key} no currency symbols`).toBe(false);
      if (key === 'sales') {
        const tot = rows[rows.length - 1]!;
        const h = rows[0]!;
        const gross = tot[h.indexOf('Gross sales')]!;
        expect(gross).toBe(cur === 'PKR' ? '1999' : '19.99');
        const refundsTotal = tot[h.indexOf('Refunds total')]!;
        expect(refundsTotal).toMatch(cur === 'PKR' ? /^\d+$/ : /^\d+\.\d{2}$/);
      }
      if (key === 'items') expect(c.text, 'RFC 4180 quoting of comma and quotes').toContain('"Case, ""large"""');
      if (key === 'registers' || key === 'refunds') {
        // Rows with a time get a Timezone column.
        if (rows[0]!.some((h) => /at$|time/i.test(h))) expect(rows[0]).toContain('Timezone');
      }
    }
    // Invoice-line detail export: one row per line, credit-note lines negative.
    const lines = await csv(s.owner.ctx, 'sales', {}, `/api/reports/sales/invoice-lines.csv?from=${today}&to=${today}`);
    expect(lines.status).toBe(200);
    expect(/filename="([^"]+)"/.exec(lines.headers['content-disposition'] ?? '')?.[1]).toBe(`repairos-sales-invoice-lines-${today}_${today}.csv`);
    const lr = parseCsv(lines.text).filter((x) => x.length > 1);
    const hdr = lr[0]!;
    const netIdx = hdr.findIndex((h) => /^Net/.test(h));
    const negatives = lr.slice(1, -1).filter((row) => row[netIdx]!.startsWith('-'));
    expect(negatives.length, 'credit-note line as a negative row').toBe(1);
    expect(hdr.join(',')).not.toMatch(/phone|email|address/i);
  }
});

test('CSV-02 injection: text cells starting with = + - @ tab get a leading quote; generated negative numbers do not; no phone/email/address', async () => {
  test.setTimeout(120_000);
  const s = await shop5('GB', 'Inj', 0);
  const o = s.owner.ctx;
  const tz = shopTz(s.shop.id);
  const today = localDate(tz);
  const cust = await ok(o, 'POST', '/api/customers', { kind: 'PERSON', firstName: '=HYPERLINK("http://evil.test"', lastName: '"click")', email: 'victim@qa.test', phones: [] });
  const p = await product(o, 'GBP', { name: '@SUM(1+1)', kind: 'ACCESSORY', price: money(1000, 'GBP'), cost: money(200, 'GBP'), openingStock: 5, reorderPoint: 9 });
  const p2 = await product(o, 'GBP', { name: '+cmd|calc', kind: 'ACCESSORY', price: money(1000, 'GBP'), openingStock: 5 });
  const sale = await sellOk(o, s.sessionId, { lines: [pl(p.id), pl(p2.id), custom('-2+3 tab\there', 500, 'GOODS')], customerId: cust.id }, [{ method: 'CASH', amountMinor: 100, tenderedMinor: 100 }], { leaveBalance: { reason: 'BUSINESS_ACCOUNT' } });
  const r = await ok(o, 'GET', `/api/invoices/${sale.invoice.id}/refundable`);
  const line = r.lines.find((l: Json) => l.description === '@SUM(1+1)');
  const lines = [{ invoiceLineId: line.invoiceLineId, quantity: 1 }];
  // The credit only reduces the balance due (nothing paid out), so no tenders are needed.
  const ref = await call(o, 'POST', `/api/invoices/${sale.invoice.id}/refunds`, { sessionId: s.sessionId, version: r.version, lines, reason: 'OTHER', note: '\t=1+1 tab note', tenders: [] }, k());
  expect(ref.status, JSON.stringify(ref.body)).toBe(201);

  const owed = await csv(o, 'owed');
  const owedRows = parseCsv(owed.text);
  const nameCell = owedRows.slice(1).map((x) => x[owedRows[0]!.findIndex((h) => /customer/i.test(h))]).find((x) => x?.includes('HYPERLINK'));
  expect(nameCell, 'customer name escaped').toBe(`'${'=HYPERLINK("http://evil.test" "click")'}`);
  expect(owed.text).not.toContain('victim@qa.test');

  const itemsText = (await csv(o, 'items', { from: today, to: today })).text;
  const itemCells = parseCsv(itemsText).flat();
  expect(itemCells, 'product name starting with @').toContain("'@SUM(1+1)");
  expect(itemCells, 'product name starting with +').toContain("'+cmd|calc");
  expect(itemCells).not.toContain('@SUM(1+1)');

  const lowStock = (await csv(o, 'low-stock')).text;
  expect(lowStock).toContain("'@SUM(1+1)");

  const detail = (await csv(o, 'sales', {}, `/api/reports/sales/invoice-lines.csv?from=${today}&to=${today}`)).text;
  expect(detail, 'custom description starting with -').toContain("'-2+3 tab");
  expect(detail).not.toContain('victim@qa.test');

  const refunds = parseCsv((await csv(o, 'refunds', { from: today, to: today })).text);
  const h = refunds[0]!;
  const noteCell = refunds[1]![h.findIndex((x) => /note/i.test(x))]!;
  expect(noteCell.startsWith("'"), `refund note escaped: ${JSON.stringify(noteCell)}`).toBe(true);
  // Generated negative amounts stay numbers (no quote prefix).
  const amtCell = refunds[1]![h.findIndex((x) => /^Amount/.test(x))]!;
  expect(amtCell).toMatch(/^-\d+\.\d{2}$/);
});

test('CSV-03 rate limit: 30 exports per user per hour, the 31st is 429 with Retry-After; each export audited as report.exported', async () => {
  test.setTimeout(180_000);
  const s = await shop5('US', 'Rate', 0);
  const mgr = await member(s, 'MANAGER', 'Rate Manager');
  const today = localDate(shopTz(s.shop.id));
  for (let i = 0; i < 30; i++) {
    const c = await csv(mgr.ctx, 'payments', { from: today, to: today });
    expect(c.status, `export ${i + 1}`).toBe(200);
  }
  const over = await mgr.ctx.get(`/api/reports/payments/export.csv?from=${today}&to=${today}`);
  expect(over.status()).toBe(429);
  expect(Number(over.headers()['retry-after'])).toBeGreaterThan(0);
  const body = await over.json();
  expect(body.code).toBe('RATE_LIMITED');
  // Another user is not affected; JSON reports are not rate limited.
  expect((await csv(s.owner.ctx, 'payments', { from: today, to: today })).status).toBe(200);
  expect((await call(mgr.ctx, 'GET', `/api/reports/payments?from=${today}&to=${today}`)).status).toBe(200);
  const audits = (await auditEvents(s.owner.ctx)).filter((e) => e.action === 'report.exported');
  expect(audits.length).toBe(31);
  // Payload: report key, from, to, row count (no filter text); the refused 31st export is not audited.
  expect(Number(sql(`select count(*) from audit_logs where action='report.exported' and "actorUserId"='${mgr.userId}'`))).toBe(30);
  expect(JSON.parse(sql(`select after::text from audit_logs where action='report.exported' and "actorUserId"='${mgr.userId}' limit 1`))).toEqual({ report: 'payments', from: today, to: today, rowCount: 0 });

  // The web shows the rate-limit banner, not a toast.
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ baseURL: process.env.REAL_BASE_URL, viewport: { width: 1440, height: 900 } })).newPage();
  await signInContext(page, mgr.email);
  await page.goto('/reports/payments?preset=today');
  await page.getByRole('button', { name: 'Export CSV' }).click();
  await expect(page.getByText("You've exported a lot this hour")).toBeVisible();
  await expect(page.getByText(/You can export 30 reports an hour/)).toBeVisible();
  await page.screenshot({ path: shot6('csv-03-rate-limit-banner') });
  await browser.close();
});

test('PRN-01 print view: nav, filters and buttons hidden; print header with shop, period, timezone, filters, generated by; paper per country', async ({ page }) => {
  for (const [email, paper, shopName] of [['owner@demo.test', 'letter', 'Demo Phone Repair'], ['owner.uk@demo.test', 'a4', 'Camden Phone Fix'], ['owner.pk@demo.test', 'a4', 'Lahore Mobile Clinic']] as const) {
    await page.context().clearCookies();
    await signInContext(page, email);
    await page.goto('/reports/sales?preset=last_30_days');
    await expect(page.getByRole('heading', { level: 1, name: 'Sales summary' })).toBeVisible();
    await expect(page.getByRole('table').first()).toBeVisible();
    const root = page.locator('[data-report-root]');
    await expect(root).toHaveAttribute('data-paper', paper);
    // Sales summary has more than 7 columns → landscape.
    await expect(root).toHaveAttribute('data-orientation', 'landscape');
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByRole('navigation', { name: 'Main' })).toBeHidden();
    await expect(page.getByRole('button', { name: 'Export CSV' })).toBeHidden();
    await expect(page.getByRole('toolbar', { name: 'Report filters' })).toBeHidden();
    const header = page.locator('[data-print-only]').first();
    await expect(header).toBeVisible();
    await expect(header).toContainText(shopName);
    await expect(header).toContainText(/Sales summary · .*20\d\d, (America|Europe|Asia)\//);
    await expect(header).toContainText(/Generated .* by /);
    await expect(header).toContainText(/Filters: /);
    if (paper === 'letter') await page.screenshot({ path: shot6('prn-01-sales-print-us'), fullPage: true });
    if (email === 'owner.uk@demo.test') {
      await page.emulateMedia({ media: 'screen' });
      await page.goto('/reports/tax?preset=last_30_days');
      await expect(page.getByText(/This is not a VAT return. Your accountant/).first()).toBeVisible();
      await page.emulateMedia({ media: 'print' });
      await expect(page.getByText(/This is not a VAT return. Your accountant/).first(), 'GB tax note prints').toBeVisible();
      await page.screenshot({ path: shot6('prn-01-tax-print-gb'), fullPage: true });
    }
    await page.emulateMedia({ media: 'screen' });
  }
});

test('PRN-02 table headers repeat and rows do not split in print (thead header group, tr break-inside avoid, amounts nowrap)', async ({ page }) => {
  await signInContext(page, 'owner@demo.test');
  await page.goto('/reports/payments?preset=last_30_days');
  await expect(page.getByRole('table').first()).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  const styles = await page.evaluate(() => {
    const t = document.querySelector('table')!;
    const thead = t.querySelector('thead')!;
    const tr = t.querySelector('tbody tr')!;
    const num = t.querySelector('[data-report-num]');
    return { thead: getComputedStyle(thead).display, tr: getComputedStyle(tr).breakInside, ws: num ? getComputedStyle(num).whiteSpace : 'missing' };
  });
  expect(styles.thead).toBe('table-header-group');
  expect(styles.tr).toBe('avoid');
  expect(styles.ws).toBe('nowrap');
});
