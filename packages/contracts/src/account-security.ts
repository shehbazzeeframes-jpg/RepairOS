import { z } from 'zod';

/*
 * Sprint 7 account security (story §1.4 AS1–AS4, S1; screen spec sprint7 §3.4, §9, contract asks 1, 6–10, 21–22).
 *
 * Written by the web build (feat/s7-app) ahead of the accounts API branch: where the API's names differ, the API wins
 * and the web is reconciled at merge. Better Auth serves the 2FA, password and verification routes; RepairOS serves the
 * session list (parsed user agents, no raw session tokens in the browser) and the owner prompt dismissal.
 */

const IsoDateTime = z.string().datetime({ offset: true });

/** S1 / G4: new passwords are at least 10 characters (existing 8–9 character passwords still sign in). */
export const NEW_PASSWORD_MIN_LENGTH = 10;
export const NEW_PASSWORD_MAX_LENGTH = 128;

/** Every field where a new password is chosen (sign-up, reset, change, invite accept). */
export const PASSWORD_RULES_DESCRIPTION = 'At least 10 characters. Avoid common passwords and your shop name.';

export const NewPasswordSchema = z
  .string()
  .min(NEW_PASSWORD_MIN_LENGTH, 'Use at least 10 characters.')
  .max(NEW_PASSWORD_MAX_LENGTH, `Use ${NEW_PASSWORD_MAX_LENGTH} characters or fewer.`);

/** Fields added to `MeResponse.user` (contract asks 1 and 6). All optional so older responses still parse. */
export const MeUserSecurityShape = {
  /** AS4: false until the owner clicks the verification link (invited users are verified). Absent = verified. */
  emailVerified: z.boolean().optional(),
  twoFactorEnabled: z.boolean().optional(),
  /** "Turned on 20 Dec 2026." */
  twoFactorEnabledAt: IsoDateTime.nullable().optional(),
  /** Count only, never the codes. */
  backupCodesLeft: z.number().int().min(0).nullable().optional(),
  /** Owner dashboard prompt (AS1.5): hidden for 14 days after this. */
  twoFactorPromptDismissedAt: IsoDateTime.nullable().optional(),
  /** PB2.1: What's new dot. */
  lastSeenChangelogAt: IsoDateTime.nullable().optional(),
} as const;

export const BACKUP_CODE_COUNT = 10;
/** At this many left or fewer, the Security page warns. */
export const BACKUP_CODES_LOW = 2;
/** Owner prompt snooze. */
export const TWO_FACTOR_PROMPT_SNOOZE_DAYS = 14;

/** Better Auth (basePath /api/auth) plus the RepairOS additions. */
export const ACCOUNT_SECURITY_PATHS = {
  /** POST `{ password }` → `TwoFactorEnableResponse`. The secret stays unverified until verifyTotp. */
  twoFactorEnable: '/api/auth/two-factor/enable',
  /** POST `{ code, trustDevice? }`: enrolment (signed in) and the sign-in step (half session). */
  twoFactorVerifyTotp: '/api/auth/two-factor/verify-totp',
  /** POST `{ code, trustDevice? }` at sign-in. */
  twoFactorVerifyBackupCode: '/api/auth/two-factor/verify-backup-code',
  /** POST `{ password }` (RepairOS also requires a fresh TOTP/backup code: `code`, contract ask). */
  twoFactorDisable: '/api/auth/two-factor/disable',
  /** POST `{ password }` → `BackupCodesResponse`. */
  twoFactorBackupCodes: '/api/auth/two-factor/generate-backup-codes',
  /** POST `ChangePasswordInput` → 200. */
  changePassword: '/api/auth/change-password',
  /** POST `{ email, callbackURL: '/?verified=1' }`; 429 when sent less than a minute ago. */
  sendVerificationEmail: '/api/auth/send-verification-email',
  /** GET → `SessionListResponse` (contract ask 10). */
  sessions: '/api/me/sessions',
  /** DELETE → 204. 403 SESSION_NOT_FRESH when the current session is older than 1 hour. */
  session: '/api/me/sessions/:id',
  /** POST → `{ revoked: number }`. 403 SESSION_NOT_FRESH as above. */
  revokeOtherSessions: '/api/me/sessions/revoke-others',
  /** POST `{ password }` → 204: refreshes the session so the retried action passes the fresh-session rule. */
  confirmPassword: '/api/me/confirm-password',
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

export const TwoFactorDisableInput = z.object({ password: z.string().min(1, 'Enter your password.'), code: z.string().min(1, 'Enter a code.') });
export type TwoFactorDisableInput = z.infer<typeof TwoFactorDisableInput>;

/** S1: changing the password always signs out every other session. */
export const ChangePasswordInput = z.object({
  currentPassword: z.string().min(1, 'Enter your current password.'),
  newPassword: NewPasswordSchema,
  revokeOtherSessions: z.literal(true),
});
export type ChangePasswordInput = z.infer<typeof ChangePasswordInput>;

export const SessionDeviceKind = z.enum(['desktop', 'tablet', 'phone', 'unknown']);
export type SessionDeviceKind = z.infer<typeof SessionDeviceKind>;

/** Contract ask 10: parsed on the server so every client names devices the same way. IP only, no geo lookup (U33). */
export const SessionDto = z.object({
  id: z.string(),
  isCurrent: z.boolean(),
  userAgent: z.string().nullable(),
  /** "Chrome", null when unparsable ("Unknown browser"). */
  browser: z.string().nullable(),
  /** "Windows". */
  os: z.string().nullable(),
  deviceKind: SessionDeviceKind,
  ipAddress: z.string().nullable(),
  createdAt: IsoDateTime,
  lastActiveAt: IsoDateTime,
});
export type SessionDto = z.infer<typeof SessionDto>;

/** Up to 50 sessions, this device first then newest activity; `total` counts all of them. */
export const SessionListResponse = z.object({ items: z.array(SessionDto), total: z.number().int().min(0) });
export type SessionListResponse = z.infer<typeof SessionListResponse>;

export const RevokeOtherSessionsResponse = z.object({ revoked: z.number().int().min(0) });
export type RevokeOtherSessionsResponse = z.infer<typeof RevokeOtherSessionsResponse>;

/**
 * Error codes the security screens branch on. Better Auth's own codes (`INVALID_TWO_FACTOR_CODE`, …) arrive in its
 * JSON bodies; the RepairOS ones in `ApiError.code`.
 */
export const ACCOUNT_SECURITY_ERROR_CODES = {
  passwordTooWeak: 'PASSWORD_TOO_WEAK',
  emailNotVerified: 'EMAIL_NOT_VERIFIED',
  sessionNotFresh: 'SESSION_NOT_FRESH',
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
} as const;

/** Better Auth `signIn.email` answers this instead of a session when the user has 2FA on. */
export const TwoFactorRedirect = z.object({ twoFactorRedirect: z.literal(true) });

/** Sign-in page query flags (contract asks 21–22): set by the web on a mid-session 401 and by Better Auth redirects. */
export const SIGN_IN_NOTICE_PARAMS = { signedOut: 'signedOut', verifyError: 'verifyError', passwordReset: 'passwordReset' } as const;
