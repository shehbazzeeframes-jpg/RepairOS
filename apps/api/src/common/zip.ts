import { crc32, deflateRawSync } from 'node:zlib';

/** Sink of a streamed archive: resolves when the chunk may be followed by the next one (backpressure). */
export type ZipSink = (chunk: Buffer) => Promise<void>;

/**
 * Minimal streaming ZIP writer (PKWARE APPNOTE 6.3, no ZIP64): JSON entries are deflated, images are stored (already
 * compressed). Each entry is written to the sink as soon as it is added, so only ONE entry body is in memory at a time
 * plus the small central directory (review SEC-09: the customer export used to build the whole archive in memory).
 * Names are ASCII paths built by the API, never user input. No ZIP64: callers cap the archive well under 4 GiB.
 */
export class ZipStream {
  private readonly central: Buffer[] = [];
  private offset = 0;
  private finished = false;

  constructor(
    private readonly sink: ZipSink,
    private readonly when = new Date(),
  ) {}

  /** Bytes written so far. */
  get bytesWritten(): number {
    return this.offset;
  }

  private dosTime(): { time: number; date: number } {
    const d = this.when;
    return {
      time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
      date: ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
    };
  }

  async add(name: string, data: Buffer, opts: { compress?: boolean } = {}): Promise<void> {
    if (this.finished) throw new Error('Zip already finished');
    if (!/^[\x20-\x7e]+$/.test(name) || name.startsWith('/') || name.includes('..')) throw new Error(`Unsafe zip entry name: ${name}`);
    const nameBuf = Buffer.from(name, 'ascii');
    const crc = crc32(data);
    const compress = opts.compress ?? true;
    const body = compress ? deflateRawSync(data) : data;
    const method = compress ? 8 : 0;
    const { time, date } = this.dosTime();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0, 6); // flags
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4); // version made by
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(body.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(this.offset, 42);
    this.central.push(cd, nameBuf);
    await this.sink(Buffer.concat([local, nameBuf]));
    await this.sink(body);
    this.offset += local.length + nameBuf.length + body.length;
  }

  /** Writes the central directory and the end record. */
  async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    const cd = Buffer.concat(this.central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    const count = this.central.length / 2;
    end.writeUInt16LE(count, 8);
    end.writeUInt16LE(count, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(this.offset, 16);
    await this.sink(Buffer.concat([cd, end]));
    this.offset += cd.length + end.length;
  }
}

/** In-memory ZIP (small archives and tests): a `ZipStream` into an array. */
export class ZipWriter {
  private readonly chunks: Buffer[] = [];
  private readonly zip: ZipStream;
  private pending: Promise<void> = Promise.resolve();

  constructor(when = new Date()) {
    this.zip = new ZipStream(async (c) => {
      this.chunks.push(c);
    }, when);
  }

  add(name: string, data: Buffer, opts: { compress?: boolean } = {}): void {
    this.pending = this.pending.then(() => this.zip.add(name, data, opts));
  }

  async toBuffer(): Promise<Buffer> {
    await this.pending;
    await this.zip.finish();
    return Buffer.concat(this.chunks);
  }
}

/** Reads a ZIP written by `ZipWriter` (or any non-ZIP64 archive without data descriptors). Tests and tooling. */
export async function readZip(buf: Buffer): Promise<Map<string, Buffer>> {
  const { inflateRawSync } = await import('node:zlib');
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new Error('Not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + size);
    out.set(name, method === 8 ? inflateRawSync(data) : Buffer.from(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
