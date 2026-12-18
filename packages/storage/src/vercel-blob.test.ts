import { BlobNotFoundError } from '@vercel/blob';
import { describe, expect, it } from 'vitest';
import { createStorageProvider, loadStorageConfig } from './config';
import { StorageError } from './provider';
import { type VercelBlobClient, VercelBlobStorageProvider } from './vercel-blob';

/** In-memory fake of the four @vercel/blob calls, recording the options it was given. */
function fakeClient() {
  const objects = new Map<string, { body: Buffer; contentType: string; uploadedAt: Date }>();
  const calls: { op: string; key: string; options: unknown }[] = [];
  const client = {
    put: async (key: string, body: Buffer, options: { contentType: string }) => {
      calls.push({ op: 'put', key, options });
      objects.set(key, { body: Buffer.from(body), contentType: options.contentType, uploadedAt: new Date(0) });
      return { url: `https://store.private.blob.vercel-storage.com/${key}`, pathname: key };
    },
    get: async (key: string, options: unknown) => {
      calls.push({ op: 'get', key, options });
      const o = objects.get(key);
      if (!o) return null;
      return {
        statusCode: 200,
        stream: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new Uint8Array(o.body));
            c.close();
          },
        }),
        headers: new Headers(),
        blob: { size: o.body.length, contentType: o.contentType },
      };
    },
    head: async (key: string) => {
      const o = objects.get(key);
      if (!o) throw new BlobNotFoundError();
      return { size: o.body.length, contentType: o.contentType, uploadedAt: o.uploadedAt, pathname: key };
    },
    del: async (key: string) => {
      calls.push({ op: 'del', key, options: null });
      objects.delete(key);
    },
  };
  return { client: client as unknown as VercelBlobClient, objects, calls };
}

const KEY = 'shops/shop_a/tickets/t1/photo.jpg';

function provider(now = () => new Date('2026-12-18T12:00:00Z')) {
  const f = fakeClient();
  const p = new VercelBlobStorageProvider({
    token: 'vercel_blob_rw_test',
    signingSecret: 's'.repeat(40),
    publicBaseUrl: 'https://repairos.example/api/files/local',
    client: f.client,
    now,
  });
  return { p, ...f };
}

describe('VercelBlobStorageProvider (private store, downloads through the API)', () => {
  it('writes private objects with our key (no random suffix) and reads them back', async () => {
    const { p, calls } = provider();
    await p.put(KEY, Buffer.from('jpeg-bytes'), 'image/jpeg');
    expect(calls[0]).toMatchObject({ op: 'put', key: KEY, options: { access: 'private', addRandomSuffix: false, contentType: 'image/jpeg', token: 'vercel_blob_rw_test' } });
    expect((await p.get(KEY))?.toString()).toBe('jpeg-bytes');
    expect(calls.find((c) => c.op === 'get')?.options).toMatchObject({ access: 'private' });
    expect(await p.head(KEY)).toMatchObject({ key: KEY, size: 10, contentType: 'image/jpeg' });
    expect(await p.head('shops/shop_a/missing.jpg')).toBeNull();
    expect(await p.get('shops/shop_a/missing.jpg')).toBeNull();
  });

  it('refuses objects over maxBytes and unsafe keys', async () => {
    const { p } = provider();
    await p.put(KEY, Buffer.alloc(2048), 'image/jpeg');
    await expect(p.get(KEY, 1024)).rejects.toMatchObject({ code: 'TOO_LARGE' });
    await expect(p.put('../etc/passwd', Buffer.from('x'), 'text/plain')).rejects.toBeInstanceOf(StorageError);
    await expect(p.get('shops//x')).rejects.toBeInstanceOf(StorageError);
  });

  it('issues our signed, expiring URL (never a Blob URL) and serves it only with a valid signature', async () => {
    let now = new Date('2026-12-18T12:00:00Z');
    const { p } = provider(() => now);
    await p.put(KEY, Buffer.from('jpeg-bytes'), 'image/jpeg');
    const { url } = await p.createDownloadUrl({ key: KEY, expiresInSeconds: 300 });
    expect(url.startsWith(`https://repairos.example/api/files/local/${KEY}?`)).toBe(true);
    expect(url).not.toContain('blob.vercel-storage.com');
    const query = new URL(url).searchParams;
    const file = await p.readForDownload(p.verifyRequest(KEY, query, 'GET'));
    expect(file).toMatchObject({ contentType: 'image/jpeg', contentDisposition: 'inline' });
    expect(file?.body.toString()).toBe('jpeg-bytes');
    // Another key with this signature, a tampered signature, or an expired URL: refused.
    expect(() => p.verifyRequest('shops/shop_b/tickets/t1/photo.jpg', query, 'GET')).toThrow(/Invalid signature/);
    const tampered = new URLSearchParams(query);
    tampered.set('sig', 'x'.repeat(43));
    expect(() => p.verifyRequest(KEY, tampered, 'GET')).toThrow(/Invalid signature/);
    now = new Date('2026-12-18T12:06:00Z');
    expect(() => p.verifyRequest(KEY, query, 'GET')).toThrow(/expired/);
  });

  it('delete is idempotent; presigned uploads are refused (uploads go through the API)', async () => {
    const { p, objects } = provider();
    await p.put(KEY, Buffer.from('x'), 'image/jpeg');
    await p.delete(KEY);
    await p.delete(KEY);
    expect(objects.size).toBe(0);
    await expect(p.createUploadUrl()).rejects.toMatchObject({ code: 'BACKEND' });
  });
});

describe('STORAGE_PROVIDER=vercel-blob config', () => {
  const prod = { NODE_ENV: 'production', STORAGE_PROVIDER: 'vercel-blob', APP_URL: 'https://repairos.example' };

  it('production refuses to start without the Blob token (or store id) and the signing secret', () => {
    expect(() => loadStorageConfig(prod)).toThrow(/BLOB_READ_WRITE_TOKEN/);
    expect(() => loadStorageConfig({ ...prod, BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x' })).toThrow(/STORAGE_SIGNING_SECRET/);
    expect(() => loadStorageConfig({ ...prod, BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x', STORAGE_SIGNING_SECRET: 'short' })).toThrow(/at least 32/);
  });

  it('builds the adapter with the API file route under APP_URL', () => {
    const config = loadStorageConfig({ ...prod, BLOB_READ_WRITE_TOKEN: 'vercel_blob_rw_x', STORAGE_SIGNING_SECRET: 'k'.repeat(44) });
    expect(config).toMatchObject({
      provider: 'vercel-blob',
      vercelBlob: { token: 'vercel_blob_rw_x', publicBaseUrl: 'https://repairos.example/api/files/local' },
    });
    expect(createStorageProvider(config).name).toBe('vercel-blob');
    // OIDC instead of a token.
    expect(loadStorageConfig({ ...prod, BLOB_STORE_ID: 'store_1', STORAGE_SIGNING_SECRET: 'k'.repeat(44) }).vercelBlob?.token).toBeNull();
  });
});
