'use client';

/*
 * Sprint 7 account security (spec sprint7 §3.4, §9): Better Auth 2FA / password / verification calls and the
 * RepairOS session list. Better Auth answers `{ code, message }` bodies, not ApiError, so its calls go through
 * `authCall`, which turns any failure into an ApiRequestError with the Better Auth code.
 */

import {
  ACCOUNT_SECURITY_COPY,
  ACCOUNT_SECURITY_PATHS,
  BACKUP_CODES_LOW,
  BackupCodesResponse,
  RevokeOtherSessionsResponse,
  SessionListResponse,
  TWO_FACTOR_PROMPT_REPEAT_DAYS,
  TwoFactorBackupCodesInput,
  TwoFactorEnableResponse,
  type MeResponse,
  type SessionListItem,
} from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import type { ZodType, ZodTypeDef } from 'zod';
import { z } from 'zod';
import { ApiRequestError, apiFetch, isApiRequestError, isServiceUnavailable, responseMeta } from './api';
import { isOwner } from './flags';

export const sessionsQueryKey = ['user', 'sessions'] as const;

/** The code of any failure (ApiError or Better Auth body), or null. */
export function failureCode(err: unknown): string | null {
  return isApiRequestError(err) ? err.body.code : null;
}

/** POST JSON to a Better Auth (or RepairOS user-level) route; failures become ApiRequestError with the body's code. */
export async function authCall<T>(path: string, body: unknown, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
  } catch {
    throw new ApiRequestError({ statusCode: 0, code: 'NETWORK_ERROR', message: 'Could not reach RepairOS. Check your connection and try again.' });
  }
  const text = await res.text().catch(() => '');
  let json: unknown = undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!res.ok) {
    const o = (json && typeof json === 'object' ? json : {}) as { code?: unknown; message?: unknown; issues?: unknown };
    const code = typeof o.code === 'string' ? o.code : res.status === 429 ? 'RATE_LIMITED' : res.status === 401 ? 'UNAUTHENTICATED' : 'REQUEST_FAILED';
    // RepairOS answers (e.g. a wrong code on generate-backup-codes) carry `issues` naming the field.
    const issues = AuthIssues.safeParse(o.issues);
    throw new ApiRequestError(
      {
        statusCode: res.status,
        code,
        message: typeof o.message === 'string' ? o.message : 'Something went wrong. Please try again.',
        ...(issues.success ? { issues: issues.data } : {}),
      },
      responseMeta(res),
    );
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) throw new ApiRequestError({ statusCode: res.status, code: 'INVALID_RESPONSE', message: 'The server sent a response this app does not understand.' });
  return parsed.data;
}

const Anything = z.unknown();
const AuthIssues = z.array(z.object({ path: z.array(z.union([z.string(), z.number()])), message: z.string() }));

/** Minutes until a 429 lockout ends, from Retry-After (rounded up, at least 1); 15 (the 2FA lock) when absent. */
export function retryMinutes(err: unknown): number {
  const s = isApiRequestError(err) ? err.retryAfterSeconds : null;
  return s === null ? 15 : Math.max(1, Math.ceil(s / 60));
}

/** 429 copy: "Too many wrong codes. Try again in 15 minutes." (review B1 / S7). */
export function tooManyCopy(err: unknown, what: 'codes' | 'passwords' | 'attempts'): string {
  const m = retryMinutes(err);
  return `Too many ${what === 'attempts' ? '' : 'wrong '}${what}. Try again in ${m} minute${m === 1 ? '' : 's'}.`;
}

/** True when a failure names the `code` field (RepairOS 400 VALIDATION_FAILED on a 2FA code). */
export function isCodeFieldError(err: unknown): boolean {
  return isApiRequestError(err) && err.body.code === 'VALIDATION_FAILED' && !!err.body.issues?.some((i) => i.path[0] === 'code');
}

/** Copy for a 2FA / password failure (spec §14). `kind` picks the wording for a wrong code. */
export function securityErrorCopy(err: unknown, kind: 'totp' | 'backup' | 'password' = 'totp'): string {
  const code = failureCode(err);
  if (isApiRequestError(err) && err.status === 429) return tooManyCopy(err, kind === 'password' ? 'passwords' : 'codes');
  if (isApiRequestError(err) && isServiceUnavailable(err)) return err.body.message;
  if (code === 'PASSWORD_TOO_WEAK') return ACCOUNT_SECURITY_COPY.PASSWORD_TOO_WEAK;
  if (code === 'INVALID_PASSWORD' || code === 'INVALID_EMAIL_OR_PASSWORD') return ACCOUNT_SECURITY_COPY.INVALID_PASSWORD;
  if (code === 'INVALID_BACKUP_CODE' || (kind === 'backup' && code === 'INVALID_CODE')) return ACCOUNT_SECURITY_COPY.INVALID_BACKUP_CODE;
  if (code === 'INVALID_TWO_FACTOR_CODE' || code === 'INVALID_CODE' || code === 'INVALID_TOTP') return ACCOUNT_SECURITY_COPY.INVALID_TWO_FACTOR_CODE;
  if (code === 'NETWORK_ERROR') return 'Could not reach RepairOS. Check your connection and try again.';
  if (kind === 'password' && isApiRequestError(err) && (err.status === 400 || err.status === 401)) return ACCOUNT_SECURITY_COPY.INVALID_PASSWORD;
  if (isApiRequestError(err) && err.status >= 500) return 'Something went wrong on our side. Please try again.';
  return isApiRequestError(err) && err.body.message ? err.body.message : 'Something went wrong. Please try again.';
}

/** 429 on the 2FA step: the time sign-in unlocks ("14:32"), from Retry-After (contract ask 9); 15 minutes otherwise. */
export function lockedUntil(err: unknown, now = Date.now()): Date | null {
  if (!isApiRequestError(err) || err.status !== 429) return null;
  return new Date(now + (err.retryAfterSeconds ?? 15 * 60) * 1000);
}

export function formatClock(d: Date, locale?: string): string {
  return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

// ---------- TOTP setup ----------

/** The base32 secret of an `otpauth://totp/...?secret=` URI, or null. */
export function totpSecret(uri: string): string | null {
  try {
    const u = new URL(uri);
    return u.searchParams.get('secret');
  } catch {
    return null;
  }
}

/** "JBSWY3DPEHPK3PXP" → "JBSW Y3DP EHPK 3PXP". */
export function groupKey(secret: string): string {
  return secret.replace(/\s+/g, '').replace(/(.{4})/g, '$1 ').trim();
}

/** Digits only, at most 6 (spaces and dashes dropped as typed or pasted). */
export function normaliseTotp(v: string): string {
  return v.replace(/\D/g, '').slice(0, 6);
}

/** Backup codes keep letters, digits and one dash. */
export function normaliseBackup(v: string): string {
  return v.replace(/\s+/g, '').slice(0, 32);
}

export function backupCodesText(codes: readonly string[], email: string): string {
  return [`RepairOS backup codes for ${email}`, 'Each code works once.', '', ...codes].join('\n');
}

// ---------- calls ----------

export const enableTwoFactor = (password: string) => authCall(ACCOUNT_SECURITY_PATHS.twoFactorEnable, { password }, TwoFactorEnableResponse);
export const verifyTotp = (code: string, trustDevice?: boolean) => authCall(ACCOUNT_SECURITY_PATHS.twoFactorVerifyTotp, trustDevice === undefined ? { code } : { code, trustDevice }, Anything);
export const verifyBackupCode = (code: string, trustDevice: boolean) => authCall(ACCOUNT_SECURITY_PATHS.twoFactorVerifyBackupCode, { code, trustDevice }, Anything);
export const disableTwoFactor = (password: string, code: string) => authCall(ACCOUNT_SECURITY_PATHS.twoFactorDisable, { password, code }, Anything);
/** Review B1: the password and a current authenticator code (`TwoFactorBackupCodesInput`; backup codes are refused). */
export const regenerateBackupCodes = async (input: TwoFactorBackupCodesInput) =>
  authCall(ACCOUNT_SECURITY_PATHS.twoFactorBackupCodes, TwoFactorBackupCodesInput.parse(input), BackupCodesResponse);
export const changePassword = (currentPassword: string, newPassword: string) =>
  authCall(ACCOUNT_SECURITY_PATHS.changePassword, { currentPassword, newPassword, revokeOtherSessions: true }, Anything);
export const sendVerificationEmail = (email: string) => authCall(ACCOUNT_SECURITY_PATHS.sendVerificationEmail, { email, callbackURL: '/?verified=1' }, Anything);
export const dismissTwoFactorPrompt = () => apiFetch(ACCOUNT_SECURITY_PATHS.twoFactorPromptDismiss, Anything, { method: 'POST' });
/** `password` only after 403 SESSION_NOT_FRESH (sessions older than an hour, sprint7-api-notes §2). */
export const revokeSession = (id: string, password?: string) =>
  apiFetch(ACCOUNT_SECURITY_PATHS.session.replace(':id', encodeURIComponent(id)), Anything, { method: 'DELETE', json: password === undefined ? {} : { password } });
export const revokeOtherSessions = (password?: string) =>
  apiFetch(ACCOUNT_SECURITY_PATHS.revokeOtherSessions, RevokeOtherSessionsResponse, { method: 'POST', json: password === undefined ? {} : { password } });

export function useSessions() {
  return useQuery({ queryKey: sessionsQueryKey, queryFn: () => apiFetch(ACCOUNT_SECURITY_PATHS.sessions, SessionListResponse), staleTime: 30_000 });
}

// ---------- display ----------

/** "Chrome on Windows" / "Unknown browser". */
export function sessionName(s: Pick<SessionListItem, 'browser' | 'os'>): string {
  if (!s.browser) return 'Unknown browser';
  return s.os ? `${s.browser} on ${s.os}` : s.browser;
}

/** This device first, then newest activity first. */
export function sortSessions(items: readonly SessionListItem[]): SessionListItem[] {
  return [...items].sort((a, b) => (a.isCurrent !== b.isCurrent ? (a.isCurrent ? -1 : 1) : Date.parse(b.lastActiveAt) - Date.parse(a.lastActiveAt)));
}

export const lowBackupCodes = (left: number | null | undefined) => typeof left === 'number' && left <= BACKUP_CODES_LOW;

/**
 * §9.7: owner, 2FA off, flag `security.2faPrompt` on, not dismissed in the last 14 days. The API computes
 * `user.showTwoFactorPrompt`; the flag is checked here too so the prompt never shows with it off. Older responses
 * without the field fall back to the same rule on the client.
 */
export function showTwoFactorPrompt(me: Pick<MeResponse, 'user' | 'flags' | 'memberships' | 'activeShop' | 'permissions'>, now = Date.now()): boolean {
  if (me.flags?.['security.2faPrompt'] !== true) return false;
  if (me.user.showTwoFactorPrompt !== undefined) return me.user.showTwoFactorPrompt;
  if (!isOwner(me)) return false;
  if (me.user.twoFactorEnabled !== false) return false;
  const at = me.user.twoFactorPromptDismissedAt;
  return !at || now - Date.parse(at) >= TWO_FACTOR_PROMPT_REPEAT_DAYS * 86_400_000;
}

/** AS4 / G5: absent = verified (older API builds, invited users). */
export function emailVerified(me: Pick<MeResponse, 'user'>): boolean {
  return me.user.emailVerified !== false;
}
