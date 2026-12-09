import { randomUUID } from 'node:crypto';
import { StorageError } from './provider';

/**
 * Object keys. Layout: `shops/<shopId>/tickets/<ticketId>/<uuid>.<ext>`. Keys are built only from ids and a
 * server-generated UUID: a user-supplied file name never reaches a key (it may be stored as display metadata).
 */

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const EXT = /^[a-z0-9]{1,10}$/;

export type ObjectVariant = 'upload' | 'image' | 'thumb';

const TICKET_KEY = new RegExp(`^shops/([A-Za-z0-9_-]{1,64})/tickets/([A-Za-z0-9_-]{1,64})/(${UUID})(\\.thumb)?\\.([a-z0-9]{1,10})$`);

function assertId(label: string, value: string): void {
  if (!ID.test(value)) throw new StorageError(`${label} must match ${ID}`, 'INVALID_KEY');
}

export interface TicketPhotoKeys {
  /** Server-generated photo id (UUID v4); store it with the attachment row. */
  id: string;
  /** Where the browser PUTs the raw file (`<uuid>.upload`); deleted after processing. */
  upload: string;
  /** Processed image (`<uuid>.<ext>`). */
  image: string;
  /** Thumbnail (`<uuid>.thumb.<ext>`). */
  thumbnail: string;
}

/** New keys for one ticket photo. `ext` is the processed output format ("webp" or "jpg"). */
export function ticketPhotoKeys(shopId: string, ticketId: string, ext: 'webp' | 'jpg' = 'webp', id: string = randomUUID()): TicketPhotoKeys {
  assertId('shopId', shopId);
  assertId('ticketId', ticketId);
  if (!new RegExp(`^${UUID}$`).test(id)) throw new StorageError('id must be a lowercase UUID', 'INVALID_KEY');
  const base = `shops/${shopId}/tickets/${ticketId}/${id}`;
  return { id, upload: `${base}.upload`, image: `${base}.${ext}`, thumbnail: `${base}.thumb.${ext}` };
}

/** Generic key builder for other per-ticket files (e.g. a signature PNG): `shops/<shopId>/tickets/<ticketId>/<uuid>.<ext>`. */
export function buildTicketObjectKey(shopId: string, ticketId: string, ext: string): string {
  assertId('shopId', shopId);
  assertId('ticketId', ticketId);
  if (!EXT.test(ext)) throw new StorageError('ext must be 1-10 lowercase letters/digits', 'INVALID_KEY');
  return `shops/${shopId}/tickets/${ticketId}/${randomUUID()}.${ext}`;
}

export interface ParsedTicketKey {
  shopId: string;
  ticketId: string;
  id: string;
  variant: ObjectVariant;
  ext: string;
}

export function parseTicketObjectKey(key: string): ParsedTicketKey | null {
  const m = TICKET_KEY.exec(key);
  if (!m) return null;
  const [, shopId, ticketId, id, thumb, ext] = m as unknown as [string, string, string, string, string | undefined, string];
  return { shopId, ticketId, id, ext, variant: thumb ? 'thumb' : ext === 'upload' ? 'upload' : 'image' };
}

/**
 * Tenant guard: true only when `key` is a well-formed key of this shop (and, when given, this ticket). Call it
 * before signing a URL for, reading or deleting a key that came from a request or a database row.
 */
export function keyBelongsTo(key: string, shopId: string, ticketId?: string): boolean {
  const parsed = parseTicketObjectKey(key);
  return parsed !== null && parsed.shopId === shopId && (ticketId === undefined || parsed.ticketId === ticketId);
}

/**
 * Any key this package will touch: `/`-separated segments of letters, digits, `_`, `-` and inner dots, no empty
 * segment, no `.`/`..`, no leading slash, at most 512 characters. (Guards the local-disk adapter against traversal.)
 */
export function assertSafeKey(key: string): void {
  const ok =
    key.length > 0 &&
    key.length <= 512 &&
    key.split('/').every((seg) => /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(seg));
  if (!ok) throw new StorageError('Invalid object key', 'INVALID_KEY');
}
