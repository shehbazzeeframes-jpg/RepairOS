import { symmetricEncrypt } from 'better-auth/crypto';
import { describe, expect, it, vi } from 'vitest';
import type { RateLimitStore } from '../common/rate-limit-store';
import { claimTotpStep, hotp, matchTotpStep, stepTtlSeconds, TOTP_STEP_STORE, totpKey, totpStepAt } from './totp-replay';

const AUTH_SECRET = 'unit-test-auth-secret-unit-test-auth-secret';

describe('totp-replay (BUG-S7QA-03)', () => {
  it('RFC 6238 SHA-1 test vectors (6 digits) from the decrypted stored secret', async () => {
    const raw = '12345678901234567890';
    const key = await totpKey(AUTH_SECRET, await symmetricEncrypt({ key: AUTH_SECRET, data: raw }));
    expect(key.equals(Buffer.from(raw))).toBe(true);
    expect(hotp(key, totpStepAt(59_000))).toBe('287082');
    expect(hotp(key, totpStepAt(1_111_111_109_000))).toBe('081804');
    expect(hotp(key, totpStepAt(1_234_567_890_000))).toBe('005924');
    expect(matchTotpStep(key, '287082', 59_000)).toBe(1);
    // Secrets imported from other providers are stored as `base32:<secret>`.
    const imported = await totpKey(AUTH_SECRET, await symmetricEncrypt({ key: AUTH_SECRET, data: 'base32:GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }));
    expect(imported.equals(Buffer.from(raw))).toBe(true);
  });

  it('matches ±1 step only and returns the step', async () => {
    const key = Buffer.from('another-secret-value-0123456789');
    const now = 1_800_000_000_000;
    const step = totpStepAt(now);
    expect(matchTotpStep(key, hotp(key, step - 1), now)).toBe(step - 1);
    expect(matchTotpStep(key, hotp(key, step + 1), now)).toBe(step + 1);
    expect(matchTotpStep(key, hotp(key, step - 3), now)).toBeNull();
    expect(matchTotpStep(key, 'abcdef', now)).toBeNull();
    expect(matchTotpStep(key, '12345', now)).toBeNull();
  });

  it('remembers a step until it can no longer be accepted (≤ ~95 s)', () => {
    const start = 1_800_000_000_000 - (1_800_000_000_000 % 30_000);
    const step = totpStepAt(start);
    // Claimed at the start of its own step: acceptable for this step and the next → 60 s + margin.
    expect(stepTtlSeconds(step, start)).toBe(65);
    // A "next step" code claimed at the start of the previous step: 90 s + margin.
    expect(stepTtlSeconds(step + 1, start)).toBe(95);
    expect(stepTtlSeconds(step - 5, start)).toBeGreaterThanOrEqual(1);
  });

  it('claims through the shared store with the step and its TTL', async () => {
    const advance = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const limits = { advance } as unknown as RateLimitStore;
    const now = 1_800_000_000_000;
    expect(await claimTotpStep(limits, 'user-1', totpStepAt(now), now)).toBe(true);
    expect(await claimTotpStep(limits, 'user-1', totpStepAt(now), now)).toBe(false);
    expect(advance).toHaveBeenCalledWith(TOTP_STEP_STORE, 'user-1', totpStepAt(now), stepTtlSeconds(totpStepAt(now), now));
  });
});
