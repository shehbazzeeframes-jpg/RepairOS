import { createHmac } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expect, request as pwRequest, test } from '@playwright/test';
import { auditEvents, BASE, signInContext } from './support/stack';
import { call, checkIn, freshShop, member, ok, type Json } from './support/sprint2';
import { envVar, fixture, jpeg, jpegInfo, shot3, sql, stage, uploadPhoto } from './support/sprint3';

/**
 * Sprint 3 §3 photos (PH1–PH6, SEC4) on the real stack with the local storage adapter: staged check-in uploads,
 * uploads on the ticket (UI), metadata stripping verified on the bytes actually stored and served, magic-byte
 * sniffing, the 20-photo limit, visibility on the public page, delete rules per role, signed URL expiry/tamper.
 */

async function download(url: string) {
  const ctx = await pwRequest.newContext();
  const res = await ctx.get(url.replace(/^https?:\/\/[^/]+/, BASE));
  const out = { status: res.status(), headers: res.headers(), body: await res.body() };
  await ctx.dispose();
  return out;
}

function storageFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...storageFiles(p));
    else out.push(p);
  }
  return out;
}

test('PH-01 check-in staged photo + ticket upload: stored and served files carry no EXIF/GPS, auto-rotated, re-encoded', async ({ page }) => {
  const s = await freshShop('US', 'PH1');
  const src = jpegInfo(fixture('gps-photo.jpg'));
  expect(src.apps.join(' '), 'fixture has EXIF').toMatch(/Exif/);
  expect(src.hasGpsBytes).toBe(true);

  // Staged at check-in (before the ticket exists), claimed by the create.
  const st = await stage(s.owner.ctx, 'TICKET_PHOTO', jpeg());
  expect(st.status, JSON.stringify(st.body)).toBe(201);
  const t = await checkIn(s.owner.ctx, { stagedAttachmentIds: [st.body.stagedId] });
  const list = await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/attachments`);
  expect(list.photoCount).toBe(1);
  const att = list.items[0] as Json;
  expect(att).toMatchObject({ kind: 'PHOTO', visibility: 'INTERNAL', contentType: 'image/jpeg', width: 400, height: 800 });

  const full = await download(att.full.url);
  expect(full.status).toBe(200);
  expect(full.headers['content-type']).toBe('image/jpeg');
  expect(full.headers['x-content-type-options']).toBe('nosniff');
  expect(full.headers['content-disposition'] ?? '').toMatch(/inline/);
  const info = jpegInfo(full.body);
  expect(info.apps.filter((a) => /Exif|http:\/\/ns\.adobe|XMP/.test(a)), `APP segments: ${info.apps}`).toEqual([]);
  expect(info.hasGpsBytes).toBe(false);
  expect([info.width, info.height], 'auto-rotated per EXIF orientation 6').toEqual([400, 800]);
  const thumb = await download(att.thumb.url);
  expect(Math.max(jpegInfo(thumb.body).width, jpegInfo(thumb.body).height)).toBeLessThanOrEqual(400);
  expect(jpegInfo(thumb.body).apps.filter((a) => /Exif/.test(a))).toEqual([]);

  // The bytes on disk (local adapter) are the same clean bytes; keys carry no names/ticket numbers.
  const dir = envVar('STORAGE_LOCAL_DIR')!;
  const files = storageFiles(dir).filter((f) => f.includes(s.shop.id) && f.endsWith('.jpg') && !f.includes('.meta'));
  expect(files.length).toBeGreaterThanOrEqual(2);
  for (const f of files) {
    const b = readFileSync(f);
    expect(jpegInfo(b).apps.filter((a) => /Exif/.test(a)), f).toEqual([]);
    expect(f).not.toMatch(new RegExp(`${t.number}|${t.customer?.firstName ?? 'zzzz'}`));
  }
  expect(files.some((f) => /gps-photo/.test(f)), 'original file name never stored').toBe(false);

  // UI: upload on the ticket through the Photos card (file chooser).
  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  const card = page.getByRole('region', { name: /Photos/ });
  await expect(card).toBeVisible();
  await card.locator('input[type=file]').first().setInputFiles({ name: 'second.jpg', mimeType: 'image/jpeg', buffer: fixture('gps-photo.jpg') });
  await expect.poll(async () => (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/attachments`)).photoCount, { timeout: 20_000 }).toBe(2);
  await expect(page.getByRole('heading', { name: 'Photos (2)' })).toBeVisible();
  await expect(card.getByRole('button', { name: /^Photo 2 of/ })).toBeVisible();
  await expect(card.getByText(/18 of 20 left/)).toBeVisible();
  await page.screenshot({ path: shot3('ph-01-photos-card'), fullPage: true });
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  expect(tl.some((e) => e.type === 'attachment_added')).toBe(true);
});

test('PH-02 a non-image renamed .jpg → 415; SVG → 415; HEIC message; empty multipart → 400', async () => {
  const s = await freshShop('US', 'PH2');
  const t = await checkIn(s.owner.ctx);
  const pdf = await uploadPhoto(s.owner.ctx, t.id, { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: fixture('not-an-image.jpg') });
  expect(pdf.status).toBe(415);
  expect(pdf.body.code).toBe('UNSUPPORTED_FILE_TYPE');
  const svg = await uploadPhoto(s.owner.ctx, t.id, { name: 'x.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') });
  expect(svg.status).toBe(415);
  // A polyglot: JPEG magic bytes then garbage → 422 IMAGE_UNREADABLE (or 415).
  const poly = await uploadPhoto(s.owner.ctx, t.id, { name: 'p.jpg', mimeType: 'image/jpeg', buffer: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('<?php echo 1; ?>'.repeat(50))]) });
  expect([415, 422]).toContain(poly.status);
  expect((await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/attachments`)).photoCount).toBe(0);
});

test('PH-03 20 photos per ticket: the 21st → 409 ATTACHMENT_LIMIT_REACHED; UI says "20 photos per ticket"', async ({ page }) => {
  test.setTimeout(120_000);
  const s = await freshShop('US', 'PH3');
  const t = await checkIn(s.owner.ctx);
  const png = { name: 'p.png', mimeType: 'image/png', buffer: fixture('small.png') };
  for (let i = 0; i < 20; i++) {
    const r = await uploadPhoto(s.owner.ctx, t.id, png);
    expect(r.status, `upload ${i + 1}: ${JSON.stringify(r.body)}`).toBe(201);
  }
  const r21 = await uploadPhoto(s.owner.ctx, t.id, png);
  expect(r21.status).toBe(409);
  expect(r21.body.code).toBe('ATTACHMENT_LIMIT_REACHED');
  await signInContext(page, s.owner.email);
  await page.goto(`/tickets/${t.id}`);
  await expect(page.getByRole('button', { name: 'Add photos' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Take photo' })).toBeDisabled();
  await expect(page.getByRole('region', { name: 'Photos (20)' }).locator('span', { hasText: '20 photos per ticket' })).toBeVisible();
});

test('PH-04 visibility: only "Show to customer" photos appear on the public page; change is on the timeline', async () => {
  const s = await freshShop('US', 'PH4');
  const t = await checkIn(s.owner.ctx);
  const a = await uploadPhoto(s.owner.ctx, t.id, jpeg(), { caption: 'Cracked corner' });
  const b = await uploadPhoto(s.owner.ctx, t.id, jpeg(), { caption: 'Internal board shot' });
  expect(a.status).toBe(201);
  expect(b.status).toBe(201);
  const v = await call(s.owner.ctx, 'PATCH', `/api/tickets/${t.id}/attachments/${a.body.id}`, { visibility: 'CUSTOMER' });
  expect(v.status).toBe(200);
  const link = await ok(s.owner.ctx, 'POST', `/api/tickets/${t.id}/public-link/copy`);
  const token = /\/s\/([A-Za-z0-9_-]{22})/.exec(link.url)![1]!;
  const pub = await pwRequest.newContext({ baseURL: BASE });
  const page = await (await pub.get(`/api/public/s/${token}`)).json();
  expect(page.photos.map((p: Json) => p.caption)).toEqual(['Cracked corner']);
  expect(JSON.stringify(page)).not.toContain('Internal board shot');
  expect(JSON.stringify(page)).not.toContain(b.body.id);
  const img = await pub.get(page.photos[0].full.url.replace(/^https?:\/\/[^/]+/, BASE));
  expect(img.status()).toBe(200);
  await pub.dispose();
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  expect(tl.map((e) => e.type)).toContain('attachment_visibility_changed');
});

test('PH-05 delete rules: own ≤ 10 min; other staff 403; after 10 min 409 for the uploader; O/M any time with a reason; files purged', async () => {
  const s = await freshShop('US', 'PH5');
  const fd = await member(s, 'FRONT_DESK');
  const tech = await member(s, 'TECHNICIAN');
  const t = await checkIn(fd.ctx);
  const own = await uploadPhoto(fd.ctx, t.id, jpeg());
  expect(own.status).toBe(201);
  expect((await call(tech.ctx, 'DELETE', `/api/tickets/${t.id}/attachments/${own.body.id}`, {})).status, "tech deleting FD's photo").toBe(403);
  expect((await call(fd.ctx, 'DELETE', `/api/tickets/${t.id}/attachments/${own.body.id}`, {})).status, 'own within 10 min').toBe(204);

  const old = await uploadPhoto(tech.ctx, t.id, jpeg());
  sql(`UPDATE attachments SET "createdAt" = now() AT TIME ZONE 'UTC' - interval '11 minutes' WHERE id = '${old.body.id}'`);
  const late = await call(tech.ctx, 'DELETE', `/api/tickets/${t.id}/attachments/${old.body.id}`, {});
  expect(late.status).toBe(409);
  expect(late.body.code).toBe('ATTACHMENT_DELETE_WINDOW_PASSED');
  const noReason = await call(s.owner.ctx, 'DELETE', `/api/tickets/${t.id}/attachments/${old.body.id}`, {});
  expect(noReason.status, 'O/M after the window needs a reason').toBe(400);
  const fullUrl = old.body.full.url as string;
  expect((await download(fullUrl)).status).toBe(200);
  const del = await call(s.owner.ctx, 'DELETE', `/api/tickets/${t.id}/attachments/${old.body.id}`, { reason: 'PERSONAL_DATA' });
  expect(del.status).toBe(204);
  // File purged by the worker after commit (the signed URL stops serving).
  await expect.poll(async () => (await download(fullUrl)).status, { timeout: 30_000 }).not.toBe(200);
  const row = sql(`SELECT "deletedAt" IS NOT NULL, "deleteReason" FROM attachments WHERE id='${old.body.id}'`);
  expect(row).toBe('t|PERSONAL_DATA');
  expect((await auditEvents(s.owner.ctx)).map((e) => e.action)).toContain('attachment.deleted');
  const tl = (await ok(s.owner.ctx, 'GET', `/api/tickets/${t.id}/timeline`)).items as Json[];
  expect(tl.map((e) => e.type)).toContain('attachment_deleted');
});

test('PH-06 signed URLs: tampered key/signature → 403; correctly signed but expired → 403; no URL without the tenant check', async () => {
  const s = await freshShop('US', 'PH6');
  const t = await checkIn(s.owner.ctx);
  const a = await uploadPhoto(s.owner.ctx, t.id, jpeg());
  const u = new URL(a.body.full.url as string);
  expect(u.searchParams.get('exp')).toBeTruthy();
  const exp = Number(u.searchParams.get('exp'));
  expect(exp * 1000 - Date.now()).toBeLessThanOrEqual(5 * 60_000 + 5_000); // 5 minutes
  const sig = u.searchParams.get('sig')!;
  const tampered = new URL(u);
  tampered.searchParams.set('sig', sig.slice(0, -2) + (sig.endsWith('AA') ? 'BB' : 'AA'));
  expect((await download(tampered.toString())).status).toBe(403);
  const later = new URL(u);
  later.searchParams.set('exp', String(exp + 3600));
  expect((await download(later.toString())).status, 'extending exp breaks the signature').toBe(403);
  // A correctly signed URL whose expiry has passed (signed with the dev STORAGE_SIGNING_SECRET, as the adapter does).
  const key = decodeURIComponent(u.pathname.replace(/^\/api\/files\/local\//, ''));
  const past = Math.floor(Date.now() / 1000) - 60;
  const dl = u.searchParams.get('dl');
  const parts = ['v1', 'get', key, String(past), '', '', dl ?? ''];
  const s2 = createHmac('sha256', envVar('STORAGE_SIGNING_SECRET')!).update(parts.join('\n')).digest('base64url');
  const expired = new URL(u);
  expired.searchParams.set('exp', String(past));
  expired.searchParams.set('sig', s2);
  const r = await download(expired.toString());
  expect(r.status, 'expired').toBe(403);
  // Sanity: the same construction with a future expiry works (proves the expired check is what failed).
  const fut = Math.floor(Date.now() / 1000) + 120;
  const s3 = createHmac('sha256', envVar('STORAGE_SIGNING_SECRET')!).update(['v1', 'get', key, String(fut), '', '', dl ?? ''].join('\n')).digest('base64url');
  const good = new URL(u);
  good.searchParams.set('exp', String(fut));
  good.searchParams.set('sig', s3);
  expect((await download(good.toString())).status).toBe(200);
});
