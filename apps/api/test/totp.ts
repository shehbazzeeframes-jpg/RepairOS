import { createHmac } from 'node:crypto';

/** RFC 4648 base32 → bytes. */
function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = input.replace(/=+$/, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`bad base32 character ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The base32 secret of an `otpauth://totp/…?secret=…` URI. */
export function secretOf(totpURI: string): string {
  const secret = new URL(totpURI).searchParams.get('secret');
  if (!secret) throw new Error('no secret in the TOTP URI');
  return secret;
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s), as authenticator apps compute it. */
export function totp(base32Secret: string, at = Date.now(), step = 30, digits = 6): string {
  const counter = Math.floor(at / 1000 / step);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', base32Decode(base32Secret)).update(buf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const code = ((hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).toString();
  return code.padStart(digits, '0');
}

const lastUsedStep = new Map<string, number>();

/**
 * BUG-S7QA-03: the API accepts each TOTP time step once per user, so a test that needs several right codes asks for a
 * fresh one: the current step if this secret hasn't used it yet, else the next step (the API accepts ±1 step), else
 * it waits for the next step to start (up to 30 s; give such tests a longer timeout). Steps are remembered per secret.
 */
export async function freshTotp(base32Secret: string): Promise<string> {
  for (;;) {
    const now = Date.now();
    const current = Math.floor(now / 30_000);
    const target = Math.max(current, (lastUsedStep.get(base32Secret) ?? Number.NEGATIVE_INFINITY) + 1);
    if (target <= current + 1) {
      lastUsedStep.set(base32Secret, target);
      return totp(base32Secret, target * 30_000);
    }
    await new Promise((r) => setTimeout(r, (current + 1) * 30_000 - now + 50));
  }
}

/** Marks a step as used (a test that sent `totp(secret, at)` itself). */
export function markTotpUsed(base32Secret: string, at = Date.now()): void {
  lastUsedStep.set(base32Secret, Math.max(lastUsedStep.get(base32Secret) ?? Number.NEGATIVE_INFINITY, Math.floor(at / 30_000)));
}
