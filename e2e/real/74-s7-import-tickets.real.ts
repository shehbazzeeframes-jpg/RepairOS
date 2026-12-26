import { expect, test } from '@playwright/test';
import { call, ok } from './support/sprint2';
import { openRegisterApi } from './support/sprint5';
import { sql } from './support/stack';
import { commit, csvBuf, idem, json, me, ownerShop, preview, previewOk, previewRows, waitBatch, type Ctx } from './support/sprint7qa';

/**
 * Sprint 7 QA (real stack): open-ticket import (IM4), API started with FLAGS_FORCE_ON=import.openTickets and
 * IMPORT_OPEN_TICKETS=0 (so the flag alone opens the routes). Dry run with status mapping, commit, worker, one customer
 * for duplicate new customers, deposit badge + "Paid before RepairOS" limit, no notifications, undo.
 */

const HEAD = ['external_ref', 'checked_in_at', 'due_at', 'status', 'customer_external_id', 'customer_name', 'customer_phone', 'customer_email', 'device_type', 'device_brand', 'device_model', 'imei', 'problem', 'pin', 'internal_note', 'estimate', 'deposit_paid', 'priority'];

async function mapAll(ctx: Ctx, p: { previewId: string; statusValues: { key: string; closedOnly: boolean; mappedTo: string | null; suggestedStatusId: string | null }[] }) {
  const statuses = (await ok(ctx, 'GET', '/api/ticket-statuses')).items as { id: string; category: string }[];
  const open = statuses.find((s) => s.category === 'OPEN')!.id;
  const statusMapping = Object.fromEntries(p.statusValues.map((v) => [v.key, v.closedOnly ? 'SKIP' : (v.mappedTo ?? v.suggestedStatusId ?? open)]));
  const r = await ctx.post(`/api/imports/previews/${p.previewId}/check`, { headers: json, data: { statusMapping } });
  expect(r.status(), await r.text()).toBe(200);
  return r.json();
}

function file(t: string) {
  return csvBuf([
    HEAD,
    [`R${t}1`, '12/14/2026 10:30', '12/20/2026', 'In repair', '', 'Nia New', `(332) 555-${t}`, '', 'phone', 'Apple', 'iPhone 13', '', 'Cracked screen', '1234', 'Screen ordered', '199.00', '20.00', 'normal'],
    // Same new customer, phone written differently → same customer (review S3).
    [`R${t}2`, '2026-12-18', '', 'Awaiting parts', '', 'Nia New', `+1 332 555 ${t}`, `nia.${t}@example.com`, 'tablet', 'Apple', 'iPad', '', 'Battery', '', '', '', '', 'urgent'],
    // Third row only shares the email with row 3 → still the same customer.
    [`R${t}3`, '2026-12-19', '', 'In repair', '', 'Nia N.', '', `nia.${t}@example.com`, 'laptop', 'Dell', 'XPS', '', 'Keyboard', '', '', '', '', ''],
    [`R${t}4`, '2026-12-10', '', 'Completed', '', 'Old Done', `(332) 556-${t}`, '', 'phone', 'Apple', 'iPhone 8', '', 'Done already', '', '', '', '', ''],
    [`R${t}5`, '2027-12-01', '', 'In repair', '', 'Future Fay', `(332) 557-${t}`, '', 'phone', 'Apple', 'iPhone 8', '', 'Future', '', '', '', '', ''],
    [`R${t}6`, '13/12/2026', '', 'In repair', '', 'Wrong Order', `(332) 558-${t}`, '', 'phone', 'Apple', 'iPhone 8', '', 'Date', '', '', '', '', ''],
    [`R${t}7`, '2026-12-20', '', 'In repair', '', 'Second Dep', `(332) 559-${t}`, '', 'phone', 'Google', 'Pixel 7', '', 'Port', '', '', '', '$1,234.50', '', ''],
  ]);
}

test.describe('S7 open-ticket import (IM4)', () => {
  test('IMT-01 dry run: status mapping, closed → skip, future date + wrong date order are errors, duplicate new customer → one', async () => {
    const { ctx } = await ownerShop('US', 'imt01');
    expect((await me(ctx)).flags['import.openTickets']).toBe(true);
    const t = Date.now().toString().slice(-4);
    const p0 = await previewOk(ctx, 'tickets', file(t));
    expect(p0.columns.find((c: { header: string }) => c.header === 'pin')).toMatchObject({ field: null, neverImported: true });
    const completed = p0.statusValues.find((v: { value: string }) => v.value === 'Completed');
    expect(completed.closedOnly).toBe(true);
    // Mapping "Completed" to an open status is refused.
    const statuses = (await ok(ctx, 'GET', '/api/ticket-statuses')).items as { id: string; category: string; name: string }[];
    const open = statuses.find((s) => s.category === 'OPEN')!.id;
    const done = statuses.find((s) => s.category === 'DONE' || s.category === 'CLOSED' || /collected|picked/i.test(s.name));
    const badMap = await ctx.post(`/api/imports/previews/${p0.previewId}/check`, { headers: json, data: { statusMapping: { [completed.key]: open } } });
    expect([400, 200]).toContain(badMap.status());
    if (badMap.status() === 200) expect((await badMap.json()).canCommit).toBe(false);
    if (done) {
      const toClosed = await ctx.post(`/api/imports/previews/${p0.previewId}/check`, {
        headers: json,
        data: { statusMapping: Object.fromEntries(p0.statusValues.map((v: { key: string }) => [v.key, done.id])) },
      });
      const tc = await toClosed.json();
      test.info().annotations.push({ type: 'closed-mapping', description: `${toClosed.status()} canCommit=${tc.canCommit} problems=${JSON.stringify(tc.mappingProblems)}` });
      expect(toClosed.status() === 400 || tc.canCommit === false, `mapping to a closed status: ${JSON.stringify(tc).slice(0, 400)}`).toBe(true);
    }
    const p = await mapAll(ctx, p0);
    expect(p.counts, JSON.stringify(p.counts)).toMatchObject({ createWithCustomer: 2, create: 2, skip: 1, error: 2 });
    expect(p.ticketNumberPreview).toBeTruthy();
    const r = await previewRows(ctx, p.previewId);
    const byRow = Object.fromEntries(r.map((x) => [x.rowNumber, x]));
    expect(byRow[2].outcome).toBe('CREATE_WITH_CUSTOMER');
    expect(byRow[3]).toMatchObject({ outcome: 'CREATE', mergeWithRow: 2 });
    expect(byRow[4]).toMatchObject({ outcome: 'CREATE', mergeWithRow: 2 });
    expect(byRow[5]).toMatchObject({ outcome: 'SKIP', skipReason: 'CLOSED_STATUS' });
    expect(byRow[6].messages.map((m: { code: string }) => m.code)).toContain('DATE_FUTURE');
    expect(byRow[7].messages.map((m: { code: string }) => m.code)).toEqual(expect.arrayContaining([expect.stringMatching(/DATE_(INVALID|ORDER)/)]));
  });

  test('IMT-02 commit: tickets numbered, externalRef searchable, imported deposit badge, estimate line, no notifications, one customer', async () => {
    const { ctx, shop } = await ownerShop('US', 'imt02');
    const t = Date.now().toString().slice(-4);
    const p = await mapAll(ctx, await previewOk(ctx, 'tickets', file(t)));
    const c = await commit(ctx, p.previewId);
    expect(c.status(), await c.text()).toBe(202);
    const b = await waitBatch(ctx, (await c.json()).batchId);
    expect(b.status).toBe('COMPLETED_WITH_ERRORS');
    expect(b.ticketNumbers).toBeTruthy();
    expect(b.customersCreatedCount).toBe(2);
    const tickets = sql(`select id || '|' || "externalRef" || '|' || coalesce("importedDepositMinor"::text,'') || '|' || "customerId" from tickets where "shopId"='${shop.id}' and "importBatchId"='${b.id}' order by "externalRef"`).split('\n');
    expect(tickets).toHaveLength(4);
    const nia = tickets.slice(0, 3).map((l) => l.split('|')[3]);
    expect(new Set(nia).size, 'rows naming the same new customer share one customer').toBe(1);
    const first = tickets[0]!.split('|');
    expect(first[2]).toBe('2000');
    const detail = await ok(ctx, 'GET', `/api/tickets/${first[0]}`);
    expect(detail).toMatchObject({ externalRef: `R${t}1`, importedDeposit: { amountMinor: 2000, currency: 'USD' }, intakeRecorded: false });
    expect(detail.originalCheckedInAt).toBeTruthy();
    const items = await ok(ctx, 'GET', `/api/tickets/${first[0]}/items`);
    expect(JSON.stringify(items)).toMatch(/Estimate from previous system/);
    expect(JSON.stringify(items)).toMatch(/19900/);
    // Search finds the old number.
    const s = await ok(ctx, 'GET', `/api/search?q=%23R${t}1`);
    expect(JSON.stringify(s)).toContain(first[0]);
    // No notifications, no status_changed events.
    expect(sql(`select count(*) from messages where "shopId"='${shop.id}'`)).toBe('0');
    const tl = await ok(ctx, 'GET', `/api/tickets/${first[0]}/timeline`);
    const types = (tl.items as { type: string }[]).map((x) => x.type);
    expect(types).toContain('imported');
    expect(types).not.toContain('status_changed');
    // Passcode column never reached a device.
    expect(sql(`select count(*) from devices where "shopId"='${shop.id}' and "importBatchId"='${b.id}' and "passcodeCiphertext" is not null`)).toBe('0');
    // Paid-before method exists and is active.
    const methods = sql(`select count(*) from information_schema.tables where table_name='other_payment_methods'`);
    test.info().annotations.push({ type: 'methods-table', description: methods });

    // Importing the same file again: already imported → skip.
    const again = await mapAll(ctx, await previewOk(ctx, 'tickets', file(t)));
    const rows = await previewRows(ctx, again.previewId);
    expect(rows.find((x) => x.rowNumber === 2)).toMatchObject({ outcome: 'SKIP', skipReason: 'ALREADY_IMPORTED' });
  });

  test('IMT-03 "Paid before RepairOS" is limited to the imported deposit (deposit route)', async () => {
    const { ctx, shop } = await ownerShop('US', 'imt03');
    const t = Date.now().toString().slice(-4);
    const p = await mapAll(ctx, await previewOk(ctx, 'tickets', file(t)));
    const b = await waitBatch(ctx, (await (await commit(ctx, p.previewId)).json()).batchId);
    const withDep = sql(`select id from tickets where "shopId"='${shop.id}' and "importBatchId"='${b.id}' and "externalRef"='R${t}1'`);
    const noDep = sql(`select id from tickets where "shopId"='${shop.id}' and "importBatchId"='${b.id}' and "externalRef"='R${t}2'`);
    const session = await openRegisterApi(ctx);
    const settings = await ok(ctx, 'GET', '/api/shop/sales-settings');
    const method = (settings.otherPaymentMethods as { id: string; systemKey?: string; active: boolean }[]).find((m) => m.systemKey === 'PAID_BEFORE_REPAIROS');
    expect(method, 'Paid before RepairOS method created by the import').toBeTruthy();
    expect(method!.active).toBe(true);
    const dep = (ticket: string, amountMinor: number) =>
      call(ctx, 'POST', `/api/tickets/${ticket}/deposits`, { sessionId: session.id, tender: { method: 'OTHER', otherMethodId: method!.id, amountMinor } }, { 'Idempotency-Key': idem() });
    const none = await dep(noDep, 100);
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({ code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 0 } });
    const over = await dep(withDep, 2001);
    expect(over.status).toBe(409);
    expect(over.body).toMatchObject({ code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 2000 } });
    // Parallel: two 1,500 deposits on a 2,000 imported deposit → exactly one succeeds (ticket lock).
    const [x, y] = await Promise.all([dep(withDep, 1500), dep(withDep, 1500)]);
    expect([x.status, y.status].sort(), `${JSON.stringify(x.body)} / ${JSON.stringify(y.body)}`).toEqual([201, 409]);
    const refused = x.status === 409 ? x : y;
    expect(refused.body).toMatchObject({ code: 'PAID_BEFORE_NOT_ALLOWED', details: { maxMinor: 500 } });
    const rest = await dep(withDep, 600);
    expect(rest.status).toBe(409);
    expect(rest.body.details.maxMinor).toBe(500);
    const last = await dep(withDep, 500);
    expect(last.status, JSON.stringify(last.body)).toBe(201);
    const more = await dep(withDep, 1);
    expect(more.status).toBe(409);
    expect(more.body.details?.maxMinor).toBe(0);
  });

  test('IMT-04 undo a ticket batch: tickets, created customers removed, counter reset; blocked after a later check-in', async () => {
    const { ctx, shop } = await ownerShop('US', 'imt04');
    const t = Date.now().toString().slice(-4);
    const p = await mapAll(ctx, await previewOk(ctx, 'tickets', file(t)));
    const b = await waitBatch(ctx, (await (await commit(ctx, p.previewId)).json()).batchId);
    const counterBefore = sql(`select count(*) from tickets where "shopId"='${shop.id}'`);
    expect(counterBefore).toBe('4');
    const u = await ctx.post(`/api/imports/${b.id}/undo`, { headers: json, data: { version: b.version } });
    expect(u.status(), await u.text()).toBe(202);
    const after = await waitBatch(ctx, b.id, ['UNDONE', 'COMPLETED_WITH_ERRORS']);
    expect(after.status).toBe('UNDONE');
    expect(sql(`select count(*) from tickets where "shopId"='${shop.id}'`)).toBe('0');
    expect(sql(`select count(*) from customers where "shopId"='${shop.id}' and "importBatchId"='${b.id}'`)).toBe('0');
    // Next import starts at the first number again (gapless counter reset).
    const p2 = await mapAll(ctx, await previewOk(ctx, 'tickets', file(t)));
    expect(p2.ticketNumberPreview.from).toBe(b.ticketNumbers.from);
    const b2 = await waitBatch(ctx, (await (await commit(ctx, p2.previewId)).json()).batchId);
    // A normal check-in after the batch blocks undo (LATER_TICKET).
    await ok(ctx, 'POST', '/api/tickets', { issues: [{ code: 'SCREEN_CRACKED' }], newCustomer: { kind: 'PERSON', firstName: 'Walk', email: `walk.${t}@example.com`, phones: [] }, newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' } }, { 'Idempotency-Key': idem() });
    const d = await ok(ctx, 'GET', `/api/imports/${b2.id}`);
    expect(d.undo.allowed).toBe(false);
    expect(d.undo.blockers.map((x: { code: string }) => x.code)).toContain('LATER_TICKET');
  });

  test('IMT-05 same external_ref twice in the file → both rows are errors', async () => {
    const { ctx } = await ownerShop('US', 'imt05');
    const t = Date.now().toString().slice(-4);
    const f = csvBuf([
      ['external_ref', 'status', 'customer_name', 'customer_phone', 'problem'],
      [`D${t}`, 'In repair', 'One', `(332) 560-${t}`, 'A'],
      [`D${t}`, 'In repair', 'Two', `(332) 561-${t}`, 'B'],
    ]);
    const p = await mapAll(ctx, await previewOk(ctx, 'tickets', f));
    const rows = await previewRows(ctx, p.previewId);
    expect(rows.filter((r) => r.outcome === 'ERROR')).toHaveLength(2);
    expect(rows.flatMap((r) => r.messages.map((m: { code: string }) => m.code))).toContain('REF_DUPLICATE');
  });
});

test('IMT-06 a 2,001-row ticket file → 413 IMPORT_TOO_LARGE', async () => {
  const { ctx } = await ownerShop('US', 'imt06');
  const lines = ['external_ref,problem,customer_name'];
  for (let i = 0; i < 2001; i++) lines.push(`X${i},p,c${i}`);
  const r = await preview(ctx, 'tickets', Buffer.from(lines.join('\n')));
  expect(r.status()).toBe(413);
  expect((await r.json()).code).toBe('IMPORT_TOO_LARGE');
});
