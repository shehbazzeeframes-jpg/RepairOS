import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeKey,
  buildTicketObjectKey,
  createStorageProvider,
  keyBelongsTo,
  loadStorageConfig,
  LocalDiskStorageProvider,
  parseTicketObjectKey,
  S3StorageProvider,
  StorageError,
  ticketPhotoKeys,
} from './index';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('object keys', () => {
  it('builds shops/<shopId>/tickets/<ticketId>/<uuid>.<ext> from ids only', () => {
    const k = ticketPhotoKeys('shop_1', 'tkt-9');
    expect(k.id).toMatch(UUID);
    expect(k.image).toBe(`shops/shop_1/tickets/tkt-9/${k.id}.webp`);
    expect(k.thumbnail).toBe(`shops/shop_1/tickets/tkt-9/${k.id}.thumb.webp`);
    expect(k.upload).toBe(`shops/shop_1/tickets/tkt-9/${k.id}.upload`);
    expect(ticketPhotoKeys('s', 't', 'jpg').image).toMatch(/\.jpg$/);
    expect(buildTicketObjectKey('s', 't', 'png')).toMatch(/^shops\/s\/tickets\/t\/[0-9a-f-]{36}\.png$/);
  });

  it('refuses ids that could escape the prefix', () => {
    for (const bad of ['../x', 'a/b', '', 'a b', 'x'.repeat(65), 'shop.1']) {
      expect(() => ticketPhotoKeys(bad, 't')).toThrow(StorageError);
      expect(() => ticketPhotoKeys('s', bad)).toThrow(StorageError);
    }
    expect(() => buildTicketObjectKey('s', 't', 'php/x')).toThrow(StorageError);
    expect(() => ticketPhotoKeys('s', 't', 'webp', 'not-a-uuid')).toThrow(StorageError);
  });

  it('parses keys and guards tenants', () => {
    const k = ticketPhotoKeys('shopA', 't1');
    expect(parseTicketObjectKey(k.thumbnail)).toEqual({ shopId: 'shopA', ticketId: 't1', id: k.id, variant: 'thumb', ext: 'webp' });
    expect(parseTicketObjectKey(k.upload)?.variant).toBe('upload');
    expect(parseTicketObjectKey(k.image)?.variant).toBe('image');
    expect(keyBelongsTo(k.image, 'shopA')).toBe(true);
    expect(keyBelongsTo(k.image, 'shopA', 't1')).toBe(true);
    expect(keyBelongsTo(k.image, 'shopB')).toBe(false);
    expect(keyBelongsTo(k.image, 'shopA', 't2')).toBe(false);
    expect(keyBelongsTo(`shops/shopA/tickets/t1/../../shopB/x.webp`, 'shopA')).toBe(false);
    expect(keyBelongsTo('shops/shopA/tickets/t1/photo.jpg', 'shopA')).toBe(false);
  });

  it('assertSafeKey blocks traversal and odd segments', () => {
    for (const bad of ['../etc/passwd', '/abs', 'a//b', 'a/./b', 'a/../b', '.meta/x', 'a/.hidden', 'a\\b', 'a/b/', 'a%2Fb', '']) {
      expect(() => assertSafeKey(bad)).toThrow(StorageError);
    }
    expect(() => assertSafeKey('shops/s/tickets/t/a.thumb.webp')).not.toThrow();
  });
});

describe('LocalDiskStorageProvider', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  const secret = 'x'.repeat(32);
  let clock = new Date('2026-12-09T10:00:00Z');
  const make = async () => {
    dir = await mkdtemp(join(tmpdir(), 'storage-'));
    clock = new Date('2026-12-09T10:00:00Z');
    return new LocalDiskStorageProvider({ rootDir: dir, signingSecret: secret, publicBaseUrl: 'http://localhost:4000/api/storage/local/', now: () => clock });
  };
  const split = (url: string) => {
    const u = new URL(url);
    return { key: u.pathname.replace('/api/storage/local/', ''), query: u.searchParams };
  };

  it('signed upload → verify → write → head → signed download → delete', async () => {
    const p = await make();
    const key = ticketPhotoKeys('s1', 't1').upload;
    const body = Buffer.from('fake-jpeg-bytes');
    const up = await p.createUploadUrl({ key, contentType: 'image/jpeg', contentLength: body.length, maxBytes: 1000, expiresInSeconds: 60 });
    expect(up).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, enforced: { contentType: true, contentLength: true } });
    expect(up.expiresAt).toEqual(new Date('2026-12-09T10:01:00Z'));
    expect(up.url.startsWith(`http://localhost:4000/api/storage/local/${key}?op=put&`)).toBe(true);

    const { key: k, query } = split(up.url);
    const verified = p.verifyRequest(k, query, 'PUT');
    expect(verified).toMatchObject({ op: 'put', key, contentType: 'image/jpeg', contentLength: body.length });
    await expect(p.writeUpload(verified, body, 'image/png')).rejects.toMatchObject({ code: 'BAD_CONTENT_TYPE' });
    await expect(p.writeUpload(verified, Buffer.concat([body, Buffer.from('x')]), 'image/jpeg')).rejects.toMatchObject({ code: 'TOO_LARGE' });
    const head = await p.writeUpload(verified, body, 'image/jpeg; charset=binary');
    expect(head).toMatchObject({ key, size: body.length, contentType: 'image/jpeg' });

    const down = await p.createDownloadUrl({ key, downloadFileName: 'Ali’s phone <1>.jpg' });
    const d = split(down.url);
    const served = await p.readForDownload(p.verifyRequest(d.key, d.query, 'GET'));
    expect(served?.body.equals(body)).toBe(true);
    expect(served?.contentType).toBe('image/jpeg');
    expect(served?.contentDisposition).toBe('attachment; filename="Ali-s-phone-1-.jpg"');

    expect(await p.get(key, 5).catch((e: unknown) => (e as StorageError).code)).toBe('TOO_LARGE');
    await p.delete(key);
    await p.delete(key); // idempotent
    expect(await p.head(key)).toBeNull();
    expect(await p.get(key)).toBeNull();
    expect(await readdir(join(dir as string, '.meta', 'shops', 's1', 'tickets', 't1'))).toEqual([]);
  });

  it('rejects tampered, expired, wrong-method and cross-key URLs', async () => {
    const p = await make();
    const key = ticketPhotoKeys('s1', 't1').image;
    const other = ticketPhotoKeys('s2', 't1').image;
    const { key: k, query } = split((await p.createDownloadUrl({ key, expiresInSeconds: 30 })).url);
    expect(p.verifyRequest(k, query, 'HEAD').op).toBe('get');
    expect(() => p.verifyRequest(other, query, 'GET')).toThrow(/Invalid signature/);
    expect(() => p.verifyRequest(k, query, 'PUT')).toThrow(/Method/);
    const tampered = new URLSearchParams(query);
    tampered.set('exp', String(Number(query.get('exp')) + 3600));
    expect(() => p.verifyRequest(k, tampered, 'GET')).toThrow(/Invalid signature/);
    const upgraded = new URLSearchParams(query);
    upgraded.set('op', 'put');
    expect(() => p.verifyRequest(k, upgraded, 'PUT')).toThrow(/Invalid signature/);
    clock = new Date(clock.getTime() + 31_000);
    expect(() => p.verifyRequest(k, query, 'GET')).toThrow(expect.objectContaining({ code: 'EXPIRED' }));

    const up = split((await p.createUploadUrl({ key, contentType: 'image/jpeg', contentLength: 10, maxBytes: 100 })).url);
    const bigger = new URLSearchParams(up.query);
    bigger.set('len', '99');
    expect(() => p.verifyRequest(up.key, bigger, 'PUT')).toThrow(/Invalid signature/);
  });

  it('refuses oversized declarations, bad content types, traversal keys and short secrets', async () => {
    const p = await make();
    const key = ticketPhotoKeys('s1', 't1').upload;
    await expect(p.createUploadUrl({ key, contentType: 'image/jpeg', contentLength: 101, maxBytes: 100 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(p.createUploadUrl({ key, contentType: 'image/jpeg', contentLength: 0, maxBytes: 100 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(p.createUploadUrl({ key, contentType: 'text/html\r\nX: y', contentLength: 1, maxBytes: 100 })).rejects.toMatchObject({ code: 'BAD_CONTENT_TYPE' });
    await expect(p.createDownloadUrl({ key: '../../etc/passwd' })).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(p.put('a/../../x', Buffer.from('x'), 'text/plain')).rejects.toMatchObject({ code: 'INVALID_KEY' });
    await expect(p.createDownloadUrl({ key, expiresInSeconds: 8 * 24 * 3600 })).rejects.toThrow(/lifetime/);
    expect(() => new LocalDiskStorageProvider({ rootDir: '/tmp', signingSecret: 'short', publicBaseUrl: 'x' })).toThrow(/32/);
  });
});

// ---------------------------------------------------------------- S3 (mocked HTTP)

interface Recorded {
  method: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
}

type MockResponse = { statusCode: number; headers?: Record<string, string>; body?: string };

function mockHandler(respond: (req: Recorded) => MockResponse) {
  const calls: Recorded[] = [];
  return {
    calls,
    handler: {
      async handle(request: { method: string; hostname: string; path: string; headers: Record<string, string> }) {
        const rec = { method: request.method, hostname: request.hostname, path: request.path, headers: request.headers };
        calls.push(rec);
        const r = respond(rec);
        return { response: { statusCode: r.statusCode, reason: '', headers: r.headers ?? {}, body: Readable.from([Buffer.from(r.body ?? '')]) } };
      },
      updateHttpClientConfig() {},
      httpHandlerConfigs() {
        return {};
      },
    },
  };
}

const s3 = (handler?: unknown) =>
  new S3StorageProvider({
    bucket: 'repairos-test',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    endpoint: 'https://acct123.r2.cloudflarestorage.com',
    region: 'auto',
    requestHandler: handler as never,
    now: () => new Date('2026-12-09T10:00:00Z'),
  });

describe('S3StorageProvider (R2)', () => {
  it('presigns a PUT with Content-Type and Content-Length as signed headers', async () => {
    const key = ticketPhotoKeys('s1', 't1').upload;
    const up = await s3().createUploadUrl({ key, contentType: 'image/jpeg', contentLength: 12345, maxBytes: 15_000_000, expiresInSeconds: 300 });
    const u = new URL(up.url);
    expect(u.host).toBe('repairos-test.acct123.r2.cloudflarestorage.com');
    expect(u.pathname).toBe(`/${key}`);
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(u.searchParams.get('X-Amz-Credential')).toBe('AKIDEXAMPLE/20261209/auto/s3/aws4_request');
    expect(u.searchParams.get('X-Amz-Date')).toBe('20261209T100000Z');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(u.searchParams.get('X-Amz-SignedHeaders')?.split(';').sort()).toEqual(['content-length', 'content-type', 'host']);
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(u.searchParams.has('x-amz-checksum-crc32')).toBe(false);
    expect(up.headers).toEqual({ 'Content-Type': 'image/jpeg', 'Content-Length': '12345' });
    expect(up.expiresAt).toEqual(new Date('2026-12-09T10:05:00Z'));
    await expect(s3().createUploadUrl({ key, contentType: 'image/jpeg', contentLength: 16_000_000, maxBytes: 15_000_000 })).rejects.toMatchObject({ code: 'TOO_LARGE' });
  });

  it('presigns a GET with expiry and an optional attachment name', async () => {
    const key = ticketPhotoKeys('s1', 't1').image;
    const d = await s3().createDownloadUrl({ key, expiresInSeconds: 600, downloadFileName: 'photo 1.webp' });
    const u = new URL(d.url);
    expect(u.searchParams.get('X-Amz-Expires')).toBe('600');
    expect(u.searchParams.get('response-content-disposition')).toBe('attachment; filename="photo-1.webp"');
    expect(d.expiresAt).toEqual(new Date('2026-12-09T10:10:00Z'));
    await expect(s3().createDownloadUrl({ key: '../x' })).rejects.toMatchObject({ code: 'INVALID_KEY' });
  });

  it('head / get / put / delete go through the SDK (mocked HTTP)', async () => {
    const key = ticketPhotoKeys('s1', 't1').image;
    const { handler, calls } = mockHandler((req): MockResponse => {
      if (req.method === 'HEAD') return { statusCode: 200, headers: { 'content-length': '42', 'content-type': 'image/webp', etag: '"abc"', 'last-modified': 'Wed, 09 Dec 2026 10:00:00 GMT' } };
      if (req.method === 'GET') return { statusCode: 200, headers: { 'content-length': '5', 'content-type': 'image/webp' }, body: 'hello' };
      if (req.method === 'PUT') return { statusCode: 200, headers: { etag: '"e"' } };
      return { statusCode: 204 };
    });
    const p = s3(handler);
    expect(await p.head(key)).toEqual({ key, size: 42, contentType: 'image/webp', etag: '"abc"', lastModified: new Date('2026-12-09T10:00:00Z') });
    expect((await p.get(key))?.toString()).toBe('hello');
    await expect(p.get(key, 4)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await p.put(key, Buffer.from('data'), 'image/webp');
    await p.delete(key);
    expect(calls.map((c) => c.method)).toEqual(['HEAD', 'GET', 'GET', 'PUT', 'DELETE']);
    const put = calls[3] as Recorded;
    expect(put.hostname).toBe('repairos-test.acct123.r2.cloudflarestorage.com');
    expect(put.path).toBe(`/${key}`);
    expect(put.headers['content-type']).toBe('image/webp');
    expect(put.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\//);
  });

  it('maps 404 to null (head/get) and success (delete); other errors become BACKEND', async () => {
    const key = ticketPhotoKeys('s1', 't1').image;
    const notFound = mockHandler(() => ({ statusCode: 404, headers: { 'content-type': 'application/xml' }, body: '<?xml version="1.0"?><Error><Code>NoSuchKey</Code><Message>nope</Message></Error>' }));
    const p = s3(notFound.handler);
    expect(await p.head(key)).toBeNull();
    expect(await p.get(key)).toBeNull();
    await expect(p.delete(key)).resolves.toBeUndefined();

    const denied = mockHandler(() => ({ statusCode: 403, headers: { 'content-type': 'application/xml' }, body: '<?xml version="1.0"?><Error><Code>AccessDenied</Code><Message>denied</Message></Error>' }));
    await expect(s3(denied.handler).head(key)).rejects.toMatchObject({ code: 'BACKEND' });
    await expect(s3(denied.handler).put(key, Buffer.from('x'), 'image/webp')).rejects.toMatchObject({ code: 'BACKEND' });
  });
});

describe('storage config', () => {
  const prod = { NODE_ENV: 'production', STORAGE_PROVIDER: 's3', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'k', S3_SECRET_ACCESS_KEY: 's', R2_ACCOUNT_ID: 'acct' };

  it('dev/test default to local disk under <repo>/.storage with the API route as base URL', () => {
    const c = loadStorageConfig({ NODE_ENV: 'test', API_URL: 'http://localhost:4100/' });
    expect(c.provider).toBe('local');
    expect(c.local?.rootDir).toMatch(/\.storage$/);
    expect(c.local?.publicBaseUrl).toBe('http://localhost:4100/api/storage/local');
    expect(c.local?.ephemeralSecret).toBe(true);
    expect(c.maxUploadBytes).toBe(15 * 1024 * 1024);
    expect(createStorageProvider(c).name).toBe('local');
    expect(() => loadStorageConfig({ NODE_ENV: 'test', STORAGE_SIGNING_SECRET: 'short' })).toThrow(/32/);
    expect(loadStorageConfig({ NODE_ENV: 'test', STORAGE_SIGNING_SECRET: 'y'.repeat(40) }).local?.ephemeralSecret).toBe(false);
  });

  it('production requires s3 with bucket and keys; local is refused', () => {
    expect(() => loadStorageConfig({ NODE_ENV: 'production' })).toThrow(/STORAGE_PROVIDER/);
    expect(() => loadStorageConfig({ NODE_ENV: 'production', STORAGE_PROVIDER: 'local' })).toThrow(/only allowed in development/);
    expect(() => loadStorageConfig({ ...prod, S3_SECRET_ACCESS_KEY: '' })).toThrow(/S3_SECRET_ACCESS_KEY/);
    expect(() => loadStorageConfig({ NODE_ENV: 'production', STORAGE_PROVIDER: 's3' })).toThrow(/S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY/);
    const c = loadStorageConfig(prod);
    expect(c.s3).toMatchObject({ bucket: 'b', endpoint: 'https://acct.r2.cloudflarestorage.com', region: 'auto', forcePathStyle: false });
    expect(createStorageProvider(c).name).toBe('s3');
    expect(loadStorageConfig({ ...prod, S3_ENDPOINT: 'http://minio:9000', S3_FORCE_PATH_STYLE: 'true' }).s3).toMatchObject({ endpoint: 'http://minio:9000', forcePathStyle: true });
    expect(() => loadStorageConfig({ ...prod, STORAGE_MAX_UPLOAD_BYTES: 'lots' })).toThrow(/STORAGE_MAX_UPLOAD_BYTES/);
  });
});
