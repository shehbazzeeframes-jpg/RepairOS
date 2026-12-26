import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@repairos/contracts';
import { ApiException } from '../common/errors';
import { COMMON_PASSWORDS } from './common-passwords';

export type PasswordProblem = 'TOO_SHORT' | 'TOO_LONG' | 'COMMON';

/**
 * Sprint 7 (S1, G4, SEC-15): new passwords need 10+ characters and must not be on the bundled common-password list
 * (case-insensitive, surrounding spaces ignored). Existing passwords are not re-checked at sign-in (grandfathered).
 */
export function passwordProblem(password: unknown): PasswordProblem | null {
  if (typeof password !== 'string') return 'TOO_SHORT';
  if (password.length < PASSWORD_MIN_LENGTH) return 'TOO_SHORT';
  if (password.length > PASSWORD_MAX_LENGTH) return 'TOO_LONG';
  if (COMMON_PASSWORDS.has(password.trim().toLowerCase())) return 'COMMON';
  return null;
}

/** `400 PASSWORD_TOO_WEAK { reason }` for a new password, or nothing. */
export function assertPasswordStrong(password: unknown, field = 'password'): void {
  const problem = passwordProblem(password);
  if (!problem) return;
  const message =
    problem === 'COMMON'
      ? 'Choose a less common password.'
      : problem === 'TOO_SHORT'
        ? `Use at least ${PASSWORD_MIN_LENGTH} characters.`
        : `Use ${PASSWORD_MAX_LENGTH} characters or fewer.`;
  throw new ApiException(400, 'PASSWORD_TOO_WEAK', message, [{ path: [field], message }], { reason: problem });
}
