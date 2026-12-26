import { describe, expect, it } from 'vitest';
import { readZip, ZipStream, ZipWriter } from './zip';

describe('ZipStream (review SEC-09)', () => {
  it('writes each entry to the sink as it is added and waits for the sink (backpressure)', async () => {
    const chunks: Buffer[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const zip = new ZipStream(async (c) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      chunks.push(c);
      inFlight--;
    });
    await zip.add('a.json', Buffer.from('{"a":1}'));
    const afterFirst = chunks.length;
    expect(afterFirst).toBeGreaterThan(0);
    await zip.add('files/b.jpg', Buffer.alloc(64 * 1024, 7), { compress: false });
    expect(chunks.length).toBeGreaterThan(afterFirst);
    await zip.finish();
    expect(maxInFlight).toBe(1);
    const all = Buffer.concat(chunks);
    expect(zip.bytesWritten).toBe(all.length);
    const files = await readZip(all);
    expect(JSON.parse(files.get('a.json')!.toString())).toEqual({ a: 1 });
    expect(files.get('files/b.jpg')!.equals(Buffer.alloc(64 * 1024, 7))).toBe(true);
  });

  it('refuses unsafe names and adds after finish; ZipWriter still builds small archives in memory', async () => {
    const zip = new ZipStream(async () => undefined);
    await expect(zip.add('../x', Buffer.from('x'))).rejects.toThrow(/Unsafe/);
    await zip.finish();
    await expect(zip.add('y', Buffer.from('y'))).rejects.toThrow(/finished/);
    const w = new ZipWriter();
    w.add('m.json', Buffer.from('[]'));
    expect((await readZip(await w.toBuffer())).get('m.json')!.toString()).toBe('[]');
  });
});
