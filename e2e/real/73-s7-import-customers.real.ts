import { expect, test } from '@playwright/test';
import { call, ok } from './support/sprint2';
import { sql } from './support/stack';
import { addMember7, commit, csvBuf, json, ownerShop, preview, previewOk, previewRows, waitBatch } from './support/sprint7qa';

/**
 * Sprint 7 QA (real stack): customer + device import (IM3, §3.3) through the real API and the API's BullMQ import
 * worker: dry run, commit (202), background processing, errors.csv, existing-customer modes, undo and its blockers,
 * roles and limits.
 */

const HEAD = ['first_name', 'last_name', 'phone', 'phone_2', 'email', 'external_id', 'device_type', 'device_brand', 'device_model', 'imei', 'passcode', 'marketing_consent', 'marketing_consent_date', 'notes'];

function rows() {
  const t = Date.now().toString().slice(-6);
  return {
    t,
    file: csvBuf([
      HEAD,
      ['Ann', 'Alpha', `(212) 555-${t.slice(0, 4)}`, '', `ann.${t}@example.com`, `A-${t}`, 'phone', 'Apple', 'iPhone 12', '356938035643809', '1234', 'yes', '2025-03-04', ''],
      ['', '', '', '', '', `A-${t}`, 'tablet', 'Apple', 'iPad Air', '', '', '', '', ''],
      ['Bob', 'Beta', `+1 212 555 ${t.slice(2, 6)}`, '', '', `B-${t}`, '', '', '', '3.52E+14', '', 'no', '', ''],
      ['Cat', 'Gamma', 'not-a-phone', '', '', `C-${t}`, '', '', '', '', '', '', '', ''],
      ['=HYPERLINK("http://evil")', 'Formula', `646-555-${t.slice(1, 5)}`, '', '', `D-${t}`, '', '', '', '', '', 'true', '', '@SUM(1+1)'],
      // Same person as Ann written differently → merges into one customer.
      ['Annie', 'Alpha', `212.555.${t.slice(0, 4)}`, '', '', '', 'watch', 'Apple', 'Watch 7', '', '', '', '', ''],
    ]),
  };
}

test.describe('S7 customer import (IM3)', () => {
  test('IMC-01 dry run → commit → worker → done; E.164, consent IMPORT, devices, merge, passcode ignored, errors.csv value-free', async () => {
    const { ctx, shop } = await ownerShop('US', 'imc01');
    const { t, file } = rows();
    const p = await previewOk(ctx, 'customers', file);
    expect(p.rowCount).toBe(6);
    expect(p.columns.find((c: { header: string }) => c.header === 'passcode')).toMatchObject({ field: null, neverImported: true });
    expect(p.notices.map((n: { code: string }) => n.code)).toContain('PASSCODE_IGNORED');
    expect(p.counts).toMatchObject({ create: 2, merge: 2, error: 2 });
    expect(p.canCommit).toBe(true);
    const r = await previewRows(ctx, p.previewId);
    const byRow = Object.fromEntries(r.map((x) => [x.rowNumber, x]));
    expect(byRow[3]).toMatchObject({ outcome: 'MERGE', mergeWithRow: 2 });
    expect(byRow[4].messages.map((m: { code: string }) => m.code)).toContain('IMEI_EXCEL');
    expect(byRow[5].messages.map((m: { code: string }) => m.code)).toContain('PHONE_INVALID');
    expect(byRow[7]).toMatchObject({ outcome: 'MERGE', mergeWithRow: 2 });
    expect(byRow[7].messages.map((m: { code: string }) => m.code)).toContain('NAME_CONFLICT');

    // Dry-run CSV: passcode blanked, formula cells escaped.
    const dry = await ctx.get(`/api/imports/previews/${p.previewId}/result.csv`);
    expect(dry.status()).toBe(200);
    const dryText = await dry.text();
    expect(dryText).not.toMatch(/,1234,/);
    expect(dryText).not.toMatch(/(^|,)"?=HYPERLINK/m);
    expect(dryText).not.toMatch(/(^|,)"?@SUM/m);

    const c = await commit(ctx, p.previewId);
    expect(c.status(), await c.text()).toBe(202);
    const { batchId, status } = await c.json();
    expect(status).toBe('QUEUED');
    const done = await waitBatch(ctx, batchId);
    expect(done.status).toBe('COMPLETED_WITH_ERRORS');
    expect(done).toMatchObject({ rowCount: 6, errorCount: 2, customersCreatedCount: 2, devicesCreatedCount: 3 });
    expect(done.undo.allowed).toBe(true);

    // What was written.
    const custs = sql(`select coalesce((select string_agg(e164, ',') from customer_phones p where p."customerId"=c.id),'') || '|' || coalesce("externalId",'') || '|' || "firstName" from customers c where "shopId"='${shop.id}' and "importBatchId"='${batchId}' order by 1`).split('\n');
    expect(custs).toHaveLength(2);
    expect(custs.every((l) => /^\+1\d{10}\|/.test(l))).toBe(true);
    // The formula is stored as text.
    expect(custs.some((l) => l.endsWith('|=HYPERLINK("http://evil")'))).toBe(true);
    const ann = sql(`select id from customers where "shopId"='${shop.id}' and "externalId"='A-${t}'`);
    expect(ann).not.toBe('');
    expect(sql(`select count(*) from devices where "customerId"='${ann}' and "importBatchId"='${batchId}'`)).toBe('3');
    expect(sql(`select count(*) from devices where "shopId"='${shop.id}' and "importBatchId"='${batchId}' and "passcodeCiphertext" is not null`).replace(/ERROR.*/, '0')).toBe('0');
    const consent = await ok(ctx, 'GET', `/api/customers/${ann}`);
    expect(JSON.stringify(consent)).toMatch(/IMPORT/);

    // errors.csv: row numbers and reasons, no values from the file.
    const err = await ctx.get(`/api/imports/${batchId}/errors.csv`);
    expect(err.status()).toBe(200);
    const errText = await err.text();
    expect(errText).toMatch(/row/i);
    expect(errText).toContain('4');
    expect(errText).toContain('5');
    expect(errText).not.toContain('not-a-phone');
    expect(errText).not.toContain('3.52E+14');
    expect(errText).not.toContain('Gamma');

    // The audit has counts, not names.
    const audit = sql(`select after::text from audit_logs where "shopId"='${shop.id}' and action='customers.imported'`);
    expect(audit).toContain(batchId);
    expect(audit).not.toContain('Alpha');

    // History lists it; no customer messages were sent by the import.
    const list = await ok(ctx, 'GET', '/api/imports?kind=customers');
    expect(list.items[0].id).toBe(batchId);
    expect(sql(`select count(*) from messages where "shopId"='${shop.id}'`).replace(/ERROR.*/, '0')).toBe('0');
  });

  test('IMC-02 importing the same file again: existing customers are skipped; FILL_EMPTY only fills blanks', async () => {
    const { ctx, shop } = await ownerShop('US', 'imc02');
    const t = Date.now().toString().slice(-4);
    const first = csvBuf([
      ['first_name', 'last_name', 'phone', 'email', 'notes'],
      ['Ed', 'Echo', `(917) 555-${t}`, '', ''],
    ]);
    const p1 = await previewOk(ctx, 'customers', first);
    await waitBatch(ctx, (await (await commit(ctx, p1.previewId)).json()).batchId);
    const again = csvBuf([
      ['first_name', 'last_name', 'phone', 'email', 'notes'],
      ['Edward', 'Echo', `917-555-${t}`, `ed.${t}@example.com`, 'from file'],
    ]);
    const skip = await previewOk(ctx, 'customers', again);
    expect(skip.counts).toMatchObject({ skip: 1, create: 0 });
    const fill = await previewOk(ctx, 'customers', again, { existingMode: 'FILL_EMPTY' });
    expect(fill.counts).toMatchObject({ fill: 1 });
    const b = await waitBatch(ctx, (await (await commit(ctx, fill.previewId)).json()).batchId);
    expect(b.status).toBe('COMPLETED');
    const row = sql(`select "firstName" || '|' || coalesce(email,'') from customers c where "shopId"='${shop.id}' and exists (select 1 from customer_phones p where p."customerId"=c.id and p.e164 like '%555${t}')`);
    expect(row).toBe(`Ed|ed.${t}@example.com`);
  });

  test('IMC-03 undo: deletes what the batch created; blocked once a customer is used (ticket); fill updates are kept', async () => {
    const { ctx, shop } = await ownerShop('US', 'imc03');
    const t = Date.now().toString().slice(-4);
    const file = csvBuf([
      ['first_name', 'last_name', 'phone', 'device_type', 'device_brand', 'device_model'],
      ['Fay', 'Fox', `(917) 555-${t}`, 'phone', 'Samsung', 'S21'],
      ['Gus', 'Gale', `(917) 556-${t}`, '', '', ''],
    ]);
    const p = await previewOk(ctx, 'customers', file);
    const b = await waitBatch(ctx, (await (await commit(ctx, p.previewId)).json()).batchId);
    expect(b.undo).toMatchObject({ allowed: true, deletes: { customers: 2, devices: 1 } });
    const u = await ctx.post(`/api/imports/${b.id}/undo`, { headers: json, data: { version: b.version } });
    expect(u.status(), await u.text()).toBe(202);
    const undone = await waitBatch(ctx, b.id, ['UNDONE', 'COMPLETED', 'COMPLETED_WITH_ERRORS']);
    expect(undone.status).toBe('UNDONE');
    expect(sql(`select count(*) from customers where "shopId"='${shop.id}' and "importBatchId"='${b.id}'`)).toBe('0');
    expect(sql(`select count(*) from audit_logs where "shopId"='${shop.id}' and action='import.undone'`)).toBe('1');
    // Undo twice → refused.
    const twice = await ctx.post(`/api/imports/${b.id}/undo`, { headers: json, data: {} });
    expect(twice.status()).toBe(409);

    // Second batch, then use one of its customers on a ticket → undo blocked with CUSTOMERS_USED.
    const p2 = await previewOk(ctx, 'customers', file);
    const b2 = await waitBatch(ctx, (await (await commit(ctx, p2.previewId)).json()).batchId);
    const cust = sql(`select id from customers where "shopId"='${shop.id}' and "importBatchId"='${b2.id}' and "firstName"='Gus'`);
    const tk = await call(ctx, 'POST', '/api/tickets', {
      customerId: cust,
      issues: [{ code: 'SCREEN_CRACKED' }],
      newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 11' },
    }, { 'Idempotency-Key': crypto.randomUUID() });
    expect(tk.status, JSON.stringify(tk.body)).toBeLessThan(300);
    const d = await ok(ctx, 'GET', `/api/imports/${b2.id}`);
    expect(d.undo.allowed).toBe(false);
    expect(d.undo.blockers.map((x: { code: string }) => x.code)).toContain('CUSTOMERS_USED');
    const blocked = await ctx.post(`/api/imports/${b2.id}/undo`, { headers: json, data: { version: d.version } });
    expect(blocked.status()).toBe(409);
    expect((await blocked.json()).code).toBe('IMPORT_UNDO_BLOCKED');
  });

  test('IMC-04 undo after 7 days → IMPORT_UNDO_EXPIRED; stale version → STALE_RECORD', async () => {
    const { ctx, shop } = await ownerShop('US', 'imc04');
    const t = Date.now().toString().slice(-4);
    const p = await previewOk(ctx, 'customers', csvBuf([['first_name', 'phone'], ['Hal', `(917) 557-${t}`]]));
    const b = await waitBatch(ctx, (await (await commit(ctx, p.previewId)).json()).batchId);
    const stale = await ctx.post(`/api/imports/${b.id}/undo`, { headers: json, data: { version: b.version + 5 } });
    expect(stale.status()).toBe(409);
    expect((await stale.json()).code).toBe('STALE_RECORD');
    sql(`update import_batches set "completedAt" = now() - interval '8 days' where id='${b.id}' and "shopId"='${shop.id}'`);
    const late = await ctx.post(`/api/imports/${b.id}/undo`, { headers: json, data: {} });
    expect(late.status()).toBe(409);
    expect((await late.json()).code).toBe('IMPORT_UNDO_EXPIRED');
  });

  test('IMC-05 limits: no data rows, too many rows, file too large, bad mapping JSON', async () => {
    const { ctx } = await ownerShop('US', 'imc05');
    const empty = await preview(ctx, 'customers', Buffer.from('first_name,phone\r\n'));
    expect(empty.status()).toBe(400);
    expect((await empty.json()).code).toBe('CSV_INVALID');
    const many = ['first_name,phone'];
    for (let i = 0; i < 20_001; i++) many.push(`P${i},`);
    const tooMany = await preview(ctx, 'customers', Buffer.from(many.join('\n')));
    expect(tooMany.status()).toBe(413);
    const tm = await tooMany.json();
    expect(tm.code).toBe('IMPORT_TOO_LARGE');
    expect(tm.message).toMatch(/20,001 rows.*20,000/);
    const big = await preview(ctx, 'customers', Buffer.concat([Buffer.from('first_name,notes\n'), Buffer.alloc(4 * 1024 * 1024 + 10, 'a')]));
    expect(big.status()).toBe(413);
    const badMap = await preview(ctx, 'customers', csvBuf([['first_name'], ['X']]), { mapping: '{not json' });
    expect(badMap.status()).toBe(400);
    expect((await badMap.json()).code).toBe('IMPORT_MAPPING_INVALID');
  });

  test('IMC-06 roles: front desk and technician get 403 on every import route; manager can import', async () => {
    const { ctx } = await ownerShop('US', 'imc06');
    const fd = await addMember7(ctx, 'FRONT_DESK');
    const tech = await addMember7(ctx, 'TECHNICIAN');
    const mgr = await addMember7(ctx, 'MANAGER');
    const file = csvBuf([['first_name', 'phone'], ['Ivy', '(917) 558-0001']]);
    for (const who of [fd, tech]) {
      expect((await who.ctx.get('/api/imports')).status()).toBe(403);
      expect((await who.ctx.get('/api/imports/customers/template.csv')).status()).toBe(403);
      expect((await preview(who.ctx, 'customers', file)).status()).toBe(403);
    }
    expect((await preview(mgr.ctx, 'customers', file)).status()).toBe(200);
  });

  test('IMC-07 committing a preview twice with the same Idempotency-Key gives the same batch; a second import while one runs → 409', async () => {
    const { ctx } = await ownerShop('US', 'imc07');
    const big = [['first_name', 'phone']];
    for (let i = 0; i < 3000; i++) big.push([`Q${i}`, `+1 646 55${String(i).padStart(5, '0')}`]);
    const p = await previewOk(ctx, 'customers', csvBuf(big));
    const key = crypto.randomUUID();
    const a = await commit(ctx, p.previewId, key);
    const b = await commit(ctx, p.previewId, key);
    expect(a.status()).toBe(202);
    expect([202, 200]).toContain(b.status());
    expect((await b.json()).batchId).toBe((await a.json()).batchId);
    const p2 = await previewOk(ctx, 'customers', csvBuf([['first_name', 'phone'], ['Zed', '(917) 559-0001']]));
    const other = await commit(ctx, p2.previewId);
    // Either the first one is still running (409) or it already finished (202): record which.
    test.info().annotations.push({ type: 'second-commit', description: String(other.status()) });
    if (other.status() !== 202) {
      expect(other.status()).toBe(409);
      expect((await other.json()).code).toBe('IMPORT_IN_PROGRESS');
    }
    const done = await waitBatch(ctx, (await a.json()).batchId);
    expect(done.status).toBe('COMPLETED');
    expect(done.createdCount).toBe(3000);
  });

  test('IMC-08 PK and UK formats: 03xx → +92, UK 07… → +44, Windows-1252 file converted with a warning', async () => {
    const pk = await ownerShop('PK', 'imc08pk');
    const t = Date.now().toString().slice(-4);
    const p = await previewOk(pk.ctx, 'customers', csvBuf([['first_name', 'phone'], ['Ali', `0300 123${t}`]]));
    const b = await waitBatch(pk.ctx, (await (await commit(pk.ctx, p.previewId)).json()).batchId);
    expect(b.status).toBe('COMPLETED');
    expect(sql(`select e164 from customer_phones where "shopId"='${pk.shop.id}'`)).toBe(`+92300123${t}`);
    const uk = await ownerShop('GB', 'imc08uk');
    const latin1 = Buffer.from(`first_name,last_name,phone\r\nZo\xeb,M\xfcller,07911 12${t}\r\n`, 'latin1');
    const pu = await previewOk(uk.ctx, 'customers', latin1);
    expect(pu.encodingConverted).toBe(true);
    expect(pu.notices.map((n: { code: string }) => n.code)).toContain('ENCODING_CONVERTED');
    const bu = await waitBatch(uk.ctx, (await (await commit(uk.ctx, pu.previewId)).json()).batchId);
    expect(bu.status).toBe('COMPLETED');
    expect(sql(`select "firstName" || ' ' || "lastName" from customers where "shopId"='${uk.shop.id}'`)).toBe('Zoë Müller');
    expect(sql(`select e164 from customer_phones where "shopId"='${uk.shop.id}'`)).toBe(`+44791112${t}`);
  });
});
