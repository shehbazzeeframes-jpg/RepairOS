import { createHash, randomBytes } from 'node:crypto';
import { publicLinkState, publicStatusUrl, PUBLIC_LINK_VALID_DAYS_AFTER_CLOSE } from '@repairos/contracts';
import { decryptField, encryptField, type FieldKeyring, type ScopedTx } from '@repairos/db';

/**
 * Public link tokens (SEC1, B31): 128-bit CSPRNG, base64url (22 chars). Lookups use SHA-256(token) only; the token
 * is stored AES-256-GCM encrypted (AAD binds it to its row) so links can be re-sent, never logged.
 */

export function newToken(): string {
  return randomBytes(16).toString('base64url');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

const aad = (shopId: string, linkId: string) => `public-link:${shopId}:${linkId}`;

export interface LinkRow {
  id: string;
  shopId: string;
  purpose: string;
  ticketId: string | null;
  customerId: string | null;
  tokenEnc: Uint8Array;
  tokenIv: Uint8Array;
  tokenTag: Uint8Array;
  tokenKeyVersion: number;
  revokedAt: Date | null;
}

export function decryptToken(keyring: FieldKeyring, row: LinkRow): string {
  return decryptField(
    keyring,
    { ciphertext: Buffer.from(row.tokenEnc), iv: Buffer.from(row.tokenIv), tag: Buffer.from(row.tokenTag), keyVersion: row.tokenKeyVersion },
    aad(row.shopId, row.id),
  );
}

function linkId(): string {
  return `pl_${randomBytes(12).toString('hex')}`;
}

/**
 * The ticket's active status link, created on first use (lock order level 7: callers lock the ticket before, never
 * after). Concurrent first uses converge on one row through the partial unique index. Returns the token.
 */
export async function ensureStatusLink(tx: ScopedTx, keyring: FieldKeyring, shopId: string, ticketId: string): Promise<{ token: string; createdNew: boolean; linkId: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await tx.publicTicketLink.findFirst({ where: { ticketId, purpose: 'STATUS', revokedAt: null } });
    if (existing) return { token: decryptToken(keyring, existing), createdNew: false, linkId: existing.id };
    const token = newToken();
    const id = linkId();
    const enc = encryptField(keyring, token, aad(shopId, id));
    const inserted = await tx.$executeRaw`
      INSERT INTO "public_ticket_links" ("id", "shopId", "purpose", "ticketId", "tokenHash", "tokenEnc", "tokenIv", "tokenTag", "tokenKeyVersion", "createdAt")
      VALUES (${id}, ${shopId}, 'STATUS', ${ticketId}, ${hashToken(token)}, ${enc.ciphertext}, ${enc.iv}, ${enc.tag}, ${enc.keyVersion}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("ticketId") WHERE "purpose" = 'STATUS' AND "revokedAt" IS NULL DO NOTHING`;
    if (inserted === 1) return { token, createdNew: true, linkId: id };
  }
  throw new Error('Could not create the public link');
}

/** The customer's email opt-out token (no expiry, one thing only, RFC 8058), created on first use. */
export async function ensureOptOutLink(tx: ScopedTx, keyring: FieldKeyring, shopId: string, customerId: string): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const existing = await tx.publicTicketLink.findFirst({ where: { customerId, purpose: 'EMAIL_OPT_OUT', revokedAt: null } });
    if (existing) return decryptToken(keyring, existing);
    const token = newToken();
    const id = linkId();
    const enc = encryptField(keyring, token, aad(shopId, id));
    const inserted = await tx.$executeRaw`
      INSERT INTO "public_ticket_links" ("id", "shopId", "purpose", "customerId", "tokenHash", "tokenEnc", "tokenIv", "tokenTag", "tokenKeyVersion", "createdAt")
      VALUES (${id}, ${shopId}, 'EMAIL_OPT_OUT', ${customerId}, ${hashToken(token)}, ${enc.ciphertext}, ${enc.iv}, ${enc.tag}, ${enc.keyVersion}, now() AT TIME ZONE 'UTC')
      ON CONFLICT ("customerId") WHERE "purpose" = 'EMAIL_OPT_OUT' AND "revokedAt" IS NULL DO NOTHING`;
    if (inserted === 1) return token;
  }
  throw new Error('Could not create the unsubscribe link');
}

/** When the status link stops working: closedAt + 30 days (null while the ticket is open). */
export function linkExpiresAt(closedAt: Date | null): Date | null {
  return closedAt ? new Date(closedAt.getTime() + PUBLIC_LINK_VALID_DAYS_AFTER_CLOSE * 86_400_000) : null;
}

export { publicLinkState, publicStatusUrl };
