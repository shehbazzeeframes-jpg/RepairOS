import { AsyncLocalStorage } from 'node:async_hooks';
import { BACKUP_CODE_COUNT, EMAIL_VERIFIED_REDIRECT, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH, TRUST_DEVICE_DAYS, TWO_FACTOR_LOCK_SECONDS, TWO_FACTOR_MAX_FAILURES } from '@repairos/contracts';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { twoFactor } from 'better-auth/plugins';
import type { PrismaClient } from '@repairos/db';
import { accountExistsEmail, type EmailMessage, passwordResetEmail, verifyEmailEmail } from '@repairos/email';
import type { Logger as PinoLogger } from 'pino';
import { redactSecrets } from '../common/log-redact';
import type { AppConfig } from '../config';

/** Password-reset links are valid for one hour (Better Auth default, stated in the email). */
export const RESET_PASSWORD_TOKEN_TTL_SECONDS = 60 * 60;
/** Email verification links (AS4) are valid for 24 hours. */
export const VERIFY_EMAIL_TOKEN_TTL_SECONDS = 24 * 60 * 60;

export const AUTH = Symbol('AUTH');

/**
 * Header the auth front (auth-front.ts) sets to the client IP by the API's TRUST_PROXY / SSR rule before Better Auth
 * runs (any value the client sent is overwritten), so `sessions.ipAddress` follows the same rule as the rate limits.
 */
export const AUTH_CLIENT_IP_HEADER = 'x-repairos-auth-client-ip';

/**
 * Per-request state shared between the auth front (express) and Better Auth's database hooks: the pilot code reserved
 * for this sign-up (PB1) and whether a user row took it.
 */
export interface AuthRequestState {
  pilotCodeId?: string;
  pilotCodeBound?: boolean;
}
export const authRequestState = new AsyncLocalStorage<AuthRequestState>();

/**
 * L4: reset tokens Better Auth issued for this user in the last hour, from any IP. Better Auth stores one
 * `verifications` row per request (`identifier = reset-password:<token>`, `value = userId`) before it calls
 * `sendResetPassword`, so this count includes the current request and survives restarts. Rows of tokens that were
 * used are deleted, so only unused requests count.
 */
export async function recentResetRequests(prisma: PrismaClient, userId: string, now = Date.now()): Promise<number> {
  return prisma.verification.count({
    where: { value: userId, identifier: { startsWith: 'reset-password:' }, createdAt: { gt: new Date(now - 60 * 60 * 1000) } },
  });
}

export interface AuthHooks {
  /** SEC-06: someone signed up with an existing email (the answer is the same as for a new account). */
  existingUserSignUp?: (user: { id: string; email: string; name: string }) => Promise<boolean>;
}

/**
 * Better Auth: email + password, sessions stored in Postgres (sessions table), httpOnly cookies.
 * The browser reaches /api/auth/* through the web app's same-origin proxy, so baseURL is APP_URL.
 * Only the routes in `auth-front.ts` ALLOWED_AUTH_ROUTES are reachable; the front also applies the rate limits, the
 * password policy (min 10 + common list), pilot codes and strips session tokens from responses (SEC-03).
 */
export function createAuth(
  prisma: PrismaClient,
  config: AppConfig,
  sendEmail: (message: EmailMessage) => Promise<void>,
  logger?: PinoLogger,
  hooks: AuthHooks = {},
) {
  return betterAuth({
    appName: 'RepairOS',
    baseURL: config.appUrl,
    basePath: '/api/auth',
    secret: config.authSecret,
    trustedOrigins: [config.appUrl],
    database: prismaAdapter(prisma, { provider: 'postgresql' }),
    emailAndPassword: {
      enabled: true,
      // Sprint 7 (S1, G4): 10 for new passwords (the auth front checks first, with the common list); sign-in never
      // checks the minimum, so existing shorter passwords keep working until changed.
      minPasswordLength: PASSWORD_MIN_LENGTH,
      maxPasswordLength: PASSWORD_MAX_LENGTH,
      // SEC-06: sign-up never signs in, so a new and an existing email get the same answer (`{ token: null, user }`).
      // The web app signs in right after a successful sign-up.
      autoSignIn: false,
      onExistingUserSignUp: async ({ user }) => {
        try {
          if (hooks.existingUserSignUp && !(await hooks.existingUserSignUp(user))) return;
          const email = accountExistsEmail({
            name: user.name,
            signInUrl: `${config.appUrl}/sign-in`,
            resetUrl: `${config.appUrl}/forgot-password`,
          });
          await sendEmail({ to: user.email, ...email });
        } catch (err) {
          logger?.warn(`account-exists email failed (${err instanceof Error ? err.message : String(err)})`);
        }
      },
      // D4: "Forgot password". The emailed link is Better Auth's callback ({APP_URL}/api/auth/reset-password/<token>
      // ?callbackURL=<redirectTo>), which redirects to `${APP_URL}/reset-password?token=…`.
      resetPasswordTokenExpiresIn: RESET_PASSWORD_TOKEN_TTL_SECONDS,
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => {
        // L4: at most `passwordResetPerEmailHour` reset emails per account per hour across all IPs. Over the cap the
        // email is silently skipped: the response stays the same 200, so it reveals nothing about the account.
        if ((await recentResetRequests(prisma, user.id)) > config.passwordResetPerEmailHour) {
          logger?.warn({ userId: user.id }, 'password reset email skipped: per-account hourly cap reached');
          return;
        }
        const email = passwordResetEmail({ name: user.name, url, expiresIn: '1 hour' });
        await sendEmail({ to: user.email, ...email });
      },
    },
    // AS4 (G5, SEC-17): a verification email on sign-up; unverified users can use the trial but not Subscribe or
    // Invite (403 EMAIL_NOT_VERIFIED). The link lands on `/?verified=1` (errors: auth-front rewrites to the sign-in page).
    emailVerification: {
      sendOnSignUp: true,
      autoSignInAfterVerification: false,
      expiresIn: VERIFY_EMAIL_TOKEN_TTL_SECONDS,
      sendVerificationEmail: async ({ user, url }) => {
        await sendEmail({ to: user.email, ...verifyEmailEmail({ name: user.name, url }) });
      },
    },
    user: {
      additionalFields: {
        // PB1: set from the sign-up's reserved pilot code (database hook below), never from client input.
        pendingPilotCodeId: { type: 'string', required: false, input: false, returned: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const state = authRequestState.getStore();
            if (!state?.pilotCodeId) return;
            state.pilotCodeBound = true;
            return { data: { ...user, pendingPilotCodeId: state.pilotCodeId } };
          },
        },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30, // 30 days
      updateAge: 60 * 60 * 24, // refresh expiry at most daily
      additionalFields: {
        // Set only by POST /api/shops and POST /api/me/active-shop; membership is re-checked per request.
        activeShopId: { type: 'string', required: false, input: false },
      },
    },
    plugins: [
      // AS1 (G2, G3): TOTP + 10 single-use backup codes (encrypted at rest with BETTER_AUTH_SECRET), no SMS/email OTP.
      // 5 wrong codes lock the 2FA step for 15 minutes (per user, in the database so every instance sees it).
      // "Trust this device" is only set when the client sends `trustDevice: true` (the UI's checkbox is off by default).
      twoFactor({
        issuer: 'RepairOS',
        totpOptions: { digits: 6, period: 30 },
        backupCodeOptions: { amount: BACKUP_CODE_COUNT, length: 10 },
        trustDeviceMaxAge: TRUST_DEVICE_DAYS * 24 * 60 * 60,
        accountLockout: { enabled: true, maxFailedAttempts: TWO_FACTOR_MAX_FAILURES, durationSeconds: TWO_FACTOR_LOCK_SECONDS },
      }),
    ],
    // Rate limiting for auth routes is done in front of the handler (auth-front.ts, Redis store) so it also applies
    // in development and returns the ApiError shape.
    rateLimit: { enabled: false },
    advanced: {
      // L3: Better Auth turns its Origin / callbackURL / redirectTo checks off when NODE_ENV=test. Keep them on
      // everywhere, so tests exercise the production behaviour.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      cookiePrefix: 'repairos',
      useSecureCookies: config.appUrl.startsWith('https://'),
      ipAddress: { ipAddressHeaders: [AUTH_CLIENT_IP_HEADER] },
    },
    telemetry: { enabled: false },
    // Better Auth's messages go to the app's pino logger, token-scrubbed, and without the extra arguments
    // (they can hold request details). BUG-01.
    logger: {
      disabled: config.logLevel === 'silent',
      log: (level, message) => {
        const text = `[better-auth] ${redactSecrets(String(message))}`;
        if (!logger) return;
        if (level === 'error') logger.error(text);
        else if (level === 'warn') logger.warn(text);
        else if (level === 'debug') logger.debug(text);
        else logger.info(text);
      },
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;

/** Where the verification link lands (absolute; Better Auth checks it against the trusted origin). */
export function verifiedRedirect(config: Pick<AppConfig, 'appUrl'>): string {
  return `${config.appUrl}${EMAIL_VERIFIED_REDIRECT}`;
}
