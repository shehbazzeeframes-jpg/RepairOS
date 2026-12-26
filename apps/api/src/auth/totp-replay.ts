import { createHmac, timingSafeEqual } from 'node:crypto';
import { symmetricDecrypt } from 'better-auth/crypto';
import type { RateLimitStore } from '../common/rate-limit-store';

/**
 * BUG-S7QA-03 (RFC 6238 §5.2): a TOTP code is accepted once. The last accepted time step per user is kept in the
 * shared Redis store (`{prefix}:totp-step:<userId>`), so every API instance sees it; a code from the same or an
 * earlier step is refused on sign-in, enrolment verify, disable and generate-backup-codes.
 *
 * The parameters match the Better Auth `twoFactor` plugin as configured in auth.ts (SHA-1, 6 digits, 30 s, ±1 step,
 * `@better-auth/utils/otp`), whose HMAC key is the decrypted secret string's bytes.
 */
export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const TOTP_STEP_STORE = 'totp-step';

/** Better Auth's secret prefix for secrets imported from other providers (stored as `base32:<secret>`). */
const BASE32_PREFIX = 'base32:';

function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of input.replace(/=+$/, '').toUpperCase()) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error('bad base32');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** The HMAC key of a stored (encrypted) TOTP secret, as Better Auth derives it. */
export async function totpKey(authSecret: string, encrypted: string): Promise<Buffer> {
  const secret = await symmetricDecrypt({ key: authSecret, data: encrypted });
  return secret.startsWith(BASE32_PREFIX) ? base32Decode(secret.slice(BASE32_PREFIX.length)) : Buffer.from(secret, 'utf8');
}

export function hotp(key: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(buf).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  return ((mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits).toString().padStart(digits, '0');
}

export const totpStepAt = (nowMs: number) => Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);

/** The time step `code` belongs to within ±TOTP_WINDOW of `nowMs` (the newest one if several match), or null. */
export function matchTotpStep(key: Buffer, code: string, nowMs = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const current = totpStepAt(nowMs);
  let matched: number | null = null;
  for (let i = -TOTP_WINDOW; i <= TOTP_WINDOW; i++) {
    const expected = Buffer.from(hotp(key, current + i));
    if (timingSafeEqual(expected, Buffer.from(code))) matched = current + i;
  }
  return matched;
}

/**
 * Seconds a claimed step must be remembered: it stays acceptable until the end of step `step + TOTP_WINDOW`, plus a
 * few seconds of clock margin between instances (≤ ~95 s).
 */
export function stepTtlSeconds(step: number, nowMs = Date.now()): number {
  const until = (step + TOTP_WINDOW + 1) * TOTP_PERIOD_SECONDS * 1000;
  return Math.max(1, Math.ceil((until - nowMs) / 1000)) + 5;
}

/** Records `step` as the user's last accepted step. False when that step (or a later one) was already accepted. */
export function claimTotpStep(limits: RateLimitStore, userId: string, step: number, nowMs = Date.now()): Promise<boolean> {
  return limits.advance(TOTP_STEP_STORE, userId, step, stepTtlSeconds(step, nowMs));
}
