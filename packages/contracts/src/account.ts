import { z } from 'zod';
import { IsoDateTime } from './common';

/**
 * Sprint 7 §1.4: account security for pilots (AS1–AS4). Personal routes: any signed-in user, for their own account
 * only (no shop permission). Better Auth serves the 2FA endpoints (`AUTH_PATHS.twoFactor*`); the API serves the rest.
 */

// ---------- Sessions (AS2) ----------

export const SessionDeviceKind = z.enum(['desktop', 'tablet', 'phone', 'unknown']);
export type SessionDeviceKind = z.infer<typeof SessionDeviceKind>;

/**
 * One active session of the signed-in user. Never carries the session token (SEC-03). `ipAddress` is the client IP
 * by the API's TRUST_PROXY rule (no geolocation); `browser` / `os` are parsed server-side (`parseUserAgent`).
 */
export const SessionListItem = z.object({
  id: z.string(),
  isCurrent: z.boolean(),
  userAgent: z.string().nullable(),
  browser: z.string().nullable(),
  os: z.string().nullable(),
  deviceKind: SessionDeviceKind,
  ipAddress: z.string().nullable(),
  createdAt: IsoDateTime,
  /** Last time the session was used or refreshed (Better Auth `updatedAt`, refreshed at most daily). */
  lastActiveAt: IsoDateTime,
});
export type SessionListItem = z.infer<typeof SessionListItem>;

/** GET /api/me/sessions → 200: current session first, then newest activity first. */
export const SessionListResponse = z.object({ items: z.array(SessionListItem) });
export type SessionListResponse = z.infer<typeof SessionListResponse>;

/** A session older than this needs the password again to revoke sessions (AS2.2, Better Auth fresh-session rule). */
export const SESSION_FRESH_SECONDS = 60 * 60;

/**
 * Body of DELETE /api/me/sessions/:id and POST /api/me/sessions/revoke-others. `password` is needed when the current
 * session is older than `SESSION_FRESH_SECONDS` (else 403 SESSION_NOT_FRESH; wrong password → 400 PASSWORD_INCORRECT).
 * DELETE → 204; revoke-others → 200 `{ revoked }`. Revoking the current session via DELETE is refused (404): sign out.
 */
export const RevokeSessionsInput = z.object({ password: z.string().min(1).max(128).optional() }).strict();
export type RevokeSessionsInput = z.infer<typeof RevokeSessionsInput>;
export const RevokeOtherSessionsResponse = z.object({ revoked: z.number().int().min(0) });
export type RevokeOtherSessionsResponse = z.infer<typeof RevokeOtherSessionsResponse>;

/** Parses a user agent into display names. Small on purpose: the common browsers and systems only. */
export function parseUserAgent(ua: string | null | undefined): { browser: string | null; os: string | null; deviceKind: SessionDeviceKind } {
  if (!ua) return { browser: null, os: null, deviceKind: 'unknown' };
  const browser = /Edg(e|A|iOS)?\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /SamsungBrowser\//.test(ua)
        ? 'Samsung Internet'
        : /Firefox\/|FxiOS\//.test(ua)
          ? 'Firefox'
          : /Chrome\/|CriOS\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua) && /Version\//.test(ua)
              ? 'Safari'
              : null;
  const os = /iPad/.test(ua)
    ? 'iPadOS'
    : /iPhone|iPod/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /CrOS/.test(ua)
          ? 'ChromeOS'
          : /Windows NT/.test(ua)
            ? 'Windows'
            : /Mac OS X|Macintosh/.test(ua)
              ? 'macOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  const deviceKind: SessionDeviceKind = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua))
    ? 'tablet'
    : /iPhone|iPod|Mobile/.test(ua)
      ? 'phone'
      : os
        ? 'desktop'
        : 'unknown';
  return { browser, os, deviceKind };
}

// ---------- Two-step verification (AS1) ----------

/** Backup codes issued per set (AS1.1). */
export const BACKUP_CODE_COUNT = 10;
/** Wrong codes before the 2FA step locks (AS1.2), and how long it locks. */
export const TWO_FACTOR_MAX_FAILURES = 5;
export const TWO_FACTOR_LOCK_SECONDS = 15 * 60;
/** "Trust this device" lasts this long when ticked (off by default, G3). */
export const TRUST_DEVICE_DAYS = 30;
/** The owner banner comes back this many days after it was dismissed (AS1.5). */
export const TWO_FACTOR_PROMPT_REPEAT_DAYS = 14;

/**
 * POST /api/auth/two-factor/disable body. Better Auth needs only the password; the API also requires a current
 * authenticator code or a backup code (AS1.4): missing or wrong → 400 VALIDATION_FAILED / 401 from Better Auth.
 */
export const TwoFactorDisableInput = z.object({ password: z.string().min(1).max(128), code: z.string().trim().min(6).max(32) });
export type TwoFactorDisableInput = z.infer<typeof TwoFactorDisableInput>;

/**
 * POST /api/auth/two-factor/generate-backup-codes body (review B1). New backup codes need the password and a current
 * authenticator code: a backup code is refused here, so a password alone can never mint codes that turn 2FA off.
 * Missing or wrong → 400 VALIDATION_FAILED; 5 wrong codes (shared with the sign-in step and disable) → 429.
 */
export const TwoFactorBackupCodesInput = z.object({
  password: z.string().min(1).max(128),
  code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code from your authenticator app.'),
});
export type TwoFactorBackupCodesInput = z.infer<typeof TwoFactorBackupCodesInput>;

/** Review S7: wrong passwords on the session re-check (revoke sessions) per user / per IP, per 15 minutes. */
export const PASSWORD_RECHECK_MAX_FAILURES = 5;
export const PASSWORD_RECHECK_IP_MAX_FAILURES = 20;
export const PASSWORD_RECHECK_WINDOW_SECONDS = 15 * 60;

/** POST /api/me/2fa-prompt-dismiss → 204 (sets `users.twoFactorPromptDismissedAt = now`). */
export const TWO_FACTOR_PROMPT_DISMISS_PATH = '/api/me/2fa-prompt-dismiss';

/** True when the dashboard banner should show: owner, 2FA off, flag on, never dismissed or dismissed ≥ 14 days ago. */
export function shouldPromptTwoFactor(input: {
  isOwner: boolean;
  twoFactorEnabled: boolean;
  flagOn: boolean;
  dismissedAt: Date | null;
  now?: Date;
}): boolean {
  if (!input.isOwner || input.twoFactorEnabled || !input.flagOn) return false;
  if (!input.dismissedAt) return true;
  const now = input.now ?? new Date();
  return now.getTime() - input.dismissedAt.getTime() >= TWO_FACTOR_PROMPT_REPEAT_DAYS * 86_400_000;
}

// ---------- Me additions (screen spec §17 ask 1) ----------

/** Extra `MeResponse.user` fields (Sprint 7). */
export const MeUserSecurity = z.object({
  emailVerified: z.boolean(),
  twoFactorEnabled: z.boolean(),
  /** Unused backup codes left (count only); 0 when 2FA is off. */
  backupCodesLeft: z.number().int().min(0),
  twoFactorPromptDismissedAt: IsoDateTime.nullable(),
  /** Computed with `shouldPromptTwoFactor` for the active shop. */
  showTwoFactorPrompt: z.boolean(),
  lastSeenChangelogAt: IsoDateTime.nullable(),
});
export type MeUserSecurity = z.infer<typeof MeUserSecurity>;

/** POST /api/me/changelog-seen → 204 (`users.lastSeenChangelogAt = now`). */
export const CHANGELOG_SEEN_PATH = '/api/me/changelog-seen';
/** POST /api/me/announcements/:id/dismiss → 204 (idempotent). `:id` = the announcement file's slug. */
export const AnnouncementId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,99}$/, 'Use the announcement slug');
/** `dismissedAnnouncementIds` in `/api/me` lists dismissals from the last this-many days (the active window). */
export const ANNOUNCEMENT_DISMISSAL_WINDOW_DAYS = 90;
/** POST /api/me/welcome-seen → 204 (`memberships.welcomeSeenAt`, active shop's membership, idempotent). */
export const WELCOME_SEEN_PATH = '/api/me/welcome-seen';
