import { z } from 'zod';
import { PASSWORD_MIN_LENGTH, PasswordSchema } from './auth';

/*
 * Sprint 7 account security, web-side helpers (story §1.4 AS1–AS4, S1; screen spec sprint7 §3.4, §9). The API shapes
 * live in account.ts (sessions, MeUserSecurity, TwoFactorDisableInput) and auth.ts (PasswordSchema); this file holds
 * the Better Auth request/response shapes the security screens parse, their paths and their copy.
 */

/** Every field where a new password is chosen (sign-up, reset, change, invite accept). */
export const PASSWORD_RULES_DESCRIPTION = `At least ${PASSWORD_MIN_LENGTH} characters. Avoid common passwords and your shop name.`;

/** The shared policy (auth.ts) for new passwords. */
export const NewPasswordSchema = PasswordSchema;

/** At this many left or fewer, the Security page warns. */
export const BACKUP_CODES_LOW = 2;
/** Owner prompt snooze. */
export const TWO_FACTOR_PROMPT_SNOOZE_DAYS = 14;

/** Better Auth (basePath /api/auth) plus the RepairOS additions. */
export const ACCOUNT_SECURITY_PATHS = {
  /**
   * POST `{ password }` → `TwoFactorEnableResponse`. The secret stays unverified until verifyTotp. 409 CONFLICT while
   * 2FA is already on (review B1: turn it off first; new codes come from twoFactorBackupCodes).
   */
  twoFactorEnable: '/api/auth/two-factor/enable',
  /**
   * POST `{ code, trustDevice? }`: enrolment (signed in) and the sign-in step (half session). A code is accepted once
   * (BUG-S7QA-03): a code from an already used time step → 400 VALIDATION_FAILED on `code` ("already used").
   */
  twoFactorVerifyTotp: '/api/auth/two-factor/verify-totp',
  /** POST `{ code, trustDevice? }` at sign-in. */
  twoFactorVerifyBackupCode: '/api/auth/two-factor/verify-backup-code',
  /**
   * POST `{ password }` (RepairOS also requires a fresh TOTP/backup code: `code`, contract ask). The password is
   * checked first (BUG-S7QA-02): wrong → 400 PASSWORD_INCORRECT, the code untouched; too many wrong → 429 (the
   * password re-check limits). Then a wrong or already used code → 400 VALIDATION_FAILED on `code`.
   */
  twoFactorDisable: '/api/auth/two-factor/disable',
  /**
   * POST `TwoFactorBackupCodesInput` `{ password, code }` → `BackupCodesResponse` (the old codes stop working). `code`
   * must be a current authenticator code; backup codes are refused (review B1). Password first, as for disable.
   */
  twoFactorBackupCodes: '/api/auth/two-factor/generate-backup-codes',
  /** POST `ChangePasswordInput` → 200. */
  changePassword: '/api/auth/change-password',
  /** POST `{ email, callbackURL: '/?verified=1' }`; 429 when sent less than a minute ago. */
  sendVerificationEmail: '/api/auth/send-verification-email',
  /** GET → `SessionListResponse` (contract ask 10). */
  sessions: '/api/me/sessions',
  /** DELETE `RevokeSessionsInput` → 204. 403 SESSION_NOT_FRESH (session older than 1 hour) without `password`. */
  session: '/api/me/sessions/:id',
  /** POST `RevokeSessionsInput` → `{ revoked: number }`. 403 SESSION_NOT_FRESH as above; 400 PASSWORD_INCORRECT. */
  revokeOtherSessions: '/api/me/sessions/revoke-others',
  /** POST → 204 (owner prompt "Remind me in 14 days"). */
  twoFactorPromptDismiss: '/api/me/2fa-prompt-dismiss',
} as const;

export const TwoFactorEnableInput = z.object({ password: z.string().min(1, 'Enter your password.') });
export type TwoFactorEnableInput = z.infer<typeof TwoFactorEnableInput>;

/** Better Auth `twoFactor.enable`: the `otpauth://` URI and the 10 backup codes (held in memory by the web only). */
export const TwoFactorEnableResponse = z.object({ totpURI: z.string().min(1), backupCodes: z.array(z.string()) });
export type TwoFactorEnableResponse = z.infer<typeof TwoFactorEnableResponse>;

export const BackupCodesResponse = z.object({ status: z.boolean().optional(), backupCodes: z.array(z.string()) });
export type BackupCodesResponse = z.infer<typeof BackupCodesResponse>;

/** 6 digits, spaces and dashes stripped by the field. */
export const TotpCode = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code.');
/** Better Auth backup codes look like `xxxxx-xxxxx`. */
export const BackupCode = z.string().trim().min(8, 'Enter a backup code.').max(32);

export const TwoFactorVerifyInput = z.object({ code: z.string().min(1), trustDevice: z.boolean().optional() });
export type TwoFactorVerifyInput = z.infer<typeof TwoFactorVerifyInput>;

/** S1: changing the password always signs out every other session. */
export const ChangePasswordInput = z.object({
  currentPassword: z.string().min(1, 'Enter your current password.'),
  newPassword: NewPasswordSchema,
  revokeOtherSessions: z.literal(true),
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordInput>;

/**
 * Error codes the security screens branch on. Better Auth's own codes (`INVALID_TWO_FACTOR_CODE`, …) arrive in its
 * JSON bodies; the RepairOS ones in `ApiError.code`.
 */
export const ACCOUNT_SECURITY_ERROR_CODES = {
  passwordTooWeak: 'PASSWORD_TOO_WEAK',
  emailNotVerified: 'EMAIL_NOT_VERIFIED',
  sessionNotFresh: 'SESSION_NOT_FRESH',
  passwordIncorrect: 'PASSWORD_INCORRECT',
  invalidTotp: 'INVALID_TWO_FACTOR_CODE',
  invalidBackupCode: 'INVALID_BACKUP_CODE',
  invalidPassword: 'INVALID_PASSWORD',
  /** Better Auth's half-session cookie expired (> 10 minutes on the code step). */
  twoFactorExpired: 'INVALID_TWO_FACTOR_COOKIE',
} as const;

/** UI copy for the codes above (screen spec §14). */
export const ACCOUNT_SECURITY_COPY = {
  PASSWORD_TOO_WEAK: 'Choose a less common password.',
  EMAIL_NOT_VERIFIED: 'Verify your email first.',
  INVALID_TWO_FACTOR_CODE: "That code didn't work. Check the time on your phone and try again.",
  INVALID_BACKUP_CODE: "That backup code didn't work. Each code works once.",
  INVALID_PASSWORD: "That password isn't right.",
  PASSWORD_INCORRECT: "That password isn't right.",
} as const;

/** Better Auth `signIn.email` answers this instead of a session when the user has 2FA on. */
export const TwoFactorRedirect = z.object({ twoFactorRedirect: z.literal(true) });

/** Sign-in page query flags (contract asks 21–22): set by the web on a mid-session 401 and by Better Auth redirects. */
export const SIGN_IN_NOTICE_PARAMS = { signedOut: 'signedOut', verifyError: 'verifyError', passwordReset: 'passwordReset' } as const;
