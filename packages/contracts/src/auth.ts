import { z } from 'zod';

/**
 * Auth extras (D4). These routes are served by Better Auth under basePath /api/auth (the web app proxies them,
 * same origin). Its JSON error bodies are Better Auth's, except 429 RATE_LIMITED / 400 VALIDATION_FAILED from the
 * per-IP+email rate-limit layer in front of it.
 */

/** Sprint 7 (S1, G4): 10 characters plus the common-password check (server only, `400 PASSWORD_TOO_WEAK`). */
export const PASSWORD_MIN_LENGTH = 10;
export const PASSWORD_MAX_LENGTH = 128;

/**
 * Minimum password policy, identical to Better Auth's config (minPasswordLength 10, maxPasswordLength 128). Existing
 * shorter passwords keep working for sign-in until changed (G4). The API also refuses the bundled common passwords.
 */
export const PasswordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, `Use at least ${PASSWORD_MIN_LENGTH} characters`)
  .max(PASSWORD_MAX_LENGTH, `Use ${PASSWORD_MAX_LENGTH} characters or fewer`);

export const AUTH_PATHS = {
  signUp: '/api/auth/sign-up/email',
  signIn: '/api/auth/sign-in/email',
  signOut: '/api/auth/sign-out',
  /** POST `ForgotPasswordInput` → 200 `{ status: true }` whether or not the email exists (no account enumeration). */
  requestPasswordReset: '/api/auth/request-password-reset',
  /**
   * GET, the link inside the reset email: Better Auth validates the token and redirects to
   * `{redirectTo}?token=…` (or `{redirectTo}?error=INVALID_TOKEN`).
   */
  resetPasswordCallback: '/api/auth/reset-password/:token',
  /** POST `ResetPasswordInput` → 200 `{ status: true }`; 400 INVALID_TOKEN when expired/used. */
  resetPassword: '/api/auth/reset-password',
  /** POST `{ currentPassword, newPassword }`: the API forces `revokeOtherSessions: true` (S1, SEC-02). */
  changePassword: '/api/auth/change-password',
  /** POST `{ email, callbackURL? }` → 200: resend the verification email (rate limited like password reset). */
  sendVerificationEmail: '/api/auth/send-verification-email',
  /** GET, the link in the verification email; redirects to `EMAIL_VERIFIED_REDIRECT` / `EMAIL_VERIFY_ERROR_REDIRECT`. */
  verifyEmail: '/api/auth/verify-email',
  // Two-step verification (Better Auth twoFactor plugin; see docs/stories/sprint7-api-notes.md):
  /** POST `{ password }` → `{ totpURI, backupCodes[10] }`; 2FA is on only after the first verifyTotp. */
  twoFactorEnable: '/api/auth/two-factor/enable',
  /** POST `{ password }` → `{ status: true }` (the API also requires a fresh code, see `TwoFactorDisableInput`). */
  twoFactorDisable: '/api/auth/two-factor/disable',
  /** POST `{ code, trustDevice? }`: sign-in step (2FA cookie) or enrolment confirmation (session). */
  twoFactorVerifyTotp: '/api/auth/two-factor/verify-totp',
  /** POST `{ code, trustDevice? }`: sign-in with a backup code (single use). */
  twoFactorVerifyBackupCode: '/api/auth/two-factor/verify-backup-code',
  /** POST `{ password }` → `{ status: true, backupCodes[10] }`: the old set stops working. */
  twoFactorGenerateBackupCodes: '/api/auth/two-factor/generate-backup-codes',
} as const;

/** Sign-in answers this when 2FA is on: `{ twoFactorRedirect: true, twoFactorMethods: ['totp'] }` and no session yet. */
export const TwoFactorSignInChallenge = z.object({ twoFactorRedirect: z.literal(true), twoFactorMethods: z.array(z.string()) });
export type TwoFactorSignInChallenge = z.infer<typeof TwoFactorSignInChallenge>;

/** Where the verification link lands (screen spec §17 ask 21). */
export const EMAIL_VERIFIED_REDIRECT = '/?verified=1';
export const EMAIL_VERIFY_ERROR_REDIRECT = '/sign-in?verifyError=1';

/** Web page that receives the token and shows the new-password form. */
export const RESET_PASSWORD_PAGE = '/reset-password';

/** Body for POST /api/auth/request-password-reset. `redirectTo` = `${APP_URL}/reset-password`. */
export const ForgotPasswordInput = z.object({
  email: z.string().trim().min(1, 'Enter your email address').max(254).email('Enter a valid email address'),
  redirectTo: z.string().optional(),
});
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordInput>;

/** Body for POST /api/auth/reset-password. */
export const ResetPasswordInput = z.object({ newPassword: PasswordSchema, token: z.string().min(1) });
export type ResetPasswordInput = z.infer<typeof ResetPasswordInput>;
