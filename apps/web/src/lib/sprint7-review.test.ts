import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelOutcome } from '@/components/imports/ImportParts';
import { ApiRequestError, apiFetch, isServiceUnavailable } from './api';
import { isCodeFieldError, regenerateBackupCodes, retryMinutes, securityErrorCopy, tooManyCopy } from './account-security';
import { SERVICE_BUSY_MESSAGE, errorMessage, moneyWriteError, paidBeforeCopy } from './errors';
import { formatMoney } from './format';
import { keepsKey } from './money-attempt';
import { SERVICE_BUSY_TOAST_ID, noteServiceBusy, onServiceBusy, softenBusyToast } from './service-busy';
import { z } from 'zod';

/** Sprint 7 code-review follow-ups in the web app (B1, S5, S7, N6, PERF-02). */

const apiErr = (statusCode: number, code: string, message = 'server says', extra: Partial<ApiRequestError['body']> = {}, retryAfterSeconds?: number) =>
  new ApiRequestError({ statusCode, code, message, ...extra }, { retryAfterSeconds: retryAfterSeconds ?? null });

const usd = (minor: number) => formatMoney(minor, { currency: 'USD', locale: 'en-US' });
const BUSY = 'RepairOS is busy right now, so this may not have finished. Check, then try again in a few seconds.';

afterEach(() => vi.unstubAllGlobals());

function stubFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('new backup codes need a current authenticator code (review B1)', () => {
  it('sends the password and the 6-digit code', async () => {
    const fetchMock = stubFetch(200, { status: true, backupCodes: ['aaaaa-bbbbb'] });
    await expect(regenerateBackupCodes({ password: 'correct horse', code: '123456' })).resolves.toEqual({ status: true, backupCodes: ['aaaaa-bbbbb'] });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/auth/two-factor/generate-backup-codes');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ password: 'correct horse', code: '123456' });
  });

  it('never sends a backup code or a missing code (shared contract)', async () => {
    const fetchMock = stubFetch(200, {});
    await expect(regenerateBackupCodes({ password: 'x', code: 'abcde-fghij' })).rejects.toThrow();
    await expect(regenerateBackupCodes({ password: 'x', code: '' })).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the field of a wrong code, so the dialog can mark the code input', async () => {
    stubFetch(400, { statusCode: 400, code: 'VALIDATION_FAILED', message: "That code isn't right.", issues: [{ path: ['code'], message: "That code isn't right" }] });
    const e = await regenerateBackupCodes({ password: 'correct horse', code: '000000' }).catch((x: unknown) => x);
    expect(isCodeFieldError(e)).toBe(true);
    expect(isCodeFieldError(apiErr(400, 'INVALID_PASSWORD'))).toBe(false);
  });

  it('turns a 429 lockout into minutes from Retry-After', async () => {
    stubFetch(429, { statusCode: 429, code: 'RATE_LIMITED', message: 'Too many wrong codes. Try again in 15 minutes.' }, { 'retry-after': '840' });
    const e = await regenerateBackupCodes({ password: 'correct horse', code: '000000' }).catch((x: unknown) => x);
    expect(retryMinutes(e)).toBe(14);
    expect(tooManyCopy(e, 'codes')).toBe('Too many wrong codes. Try again in 14 minutes.');
    expect(securityErrorCopy(e)).toBe('Too many wrong codes. Try again in 14 minutes.');
  });

  it('rounds up, says "1 minute", and falls back to 15 minutes without Retry-After', () => {
    expect(tooManyCopy(apiErr(429, 'RATE_LIMITED', 'x', {}, 30), 'codes')).toBe('Too many wrong codes. Try again in 1 minute.');
    expect(tooManyCopy(apiErr(429, 'RATE_LIMITED', 'x', {}, 61), 'passwords')).toBe('Too many wrong passwords. Try again in 2 minutes.');
    expect(tooManyCopy(apiErr(429, 'RATE_LIMITED'), 'codes')).toBe('Too many wrong codes. Try again in 15 minutes.');
  });
});

describe('revoke other sessions: password re-check limit (review S7)', () => {
  it('says "Too many wrong passwords" with the minutes left', () => {
    const e = apiErr(429, 'RATE_LIMITED', 'Too many wrong passwords. Try again later.', {}, 600);
    expect(securityErrorCopy(e, 'password')).toBe('Too many wrong passwords. Try again in 10 minutes.');
  });
});

describe('"Paid before RepairOS" limit (review N6)', () => {
  it('names the most that can still be recorded, in the shop currency', () => {
    const e = apiErr(409, 'PAID_BEFORE_NOT_ALLOWED', 'x', { details: { maxMinor: 2000 } });
    expect(paidBeforeCopy(e, usd)).toBe('You can record at most $20.00 as paid before RepairOS for this ticket.');
    expect(moneyWriteError(e, usd)).toEqual({ status: 'error', title: 'You can record at most $20.00 as paid before RepairOS for this ticket.' });
  });

  it('explains the method when the ticket has no imported deposit left', () => {
    const e = apiErr(409, 'PAID_BEFORE_NOT_ALLOWED', 'x', { details: { maxMinor: 0 } });
    expect(paidBeforeCopy(e, usd)).toMatch(/can only be used for a repair imported with a deposit/);
  });

  it('leaves other errors alone', () => {
    expect(paidBeforeCopy(apiErr(409, 'CONFLICT'), usd)).toBeNull();
    expect(moneyWriteError(apiErr(409, 'CONFLICT', 'Busy elsewhere'), usd)).toEqual({ status: 'error', title: 'Busy elsewhere' });
  });
});

describe('503 SERVICE_UNAVAILABLE (PERF-02)', () => {
  it('keeps the server message, Retry-After and the code through the shared client', async () => {
    stubFetch(503, { statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: BUSY }, { 'retry-after': '2' });
    const e = await apiFetch('/api/tickets', z.unknown()).catch((x: unknown) => x);
    expect(isServiceUnavailable(e)).toBe(true);
    expect((e as ApiRequestError).retryAfterSeconds).toBe(2);
    expect(errorMessage(e)).toBe(BUSY);
    expect(securityErrorCopy(e)).toBe(BUSY);
    expect(SERVICE_BUSY_MESSAGE).toBe(BUSY);
  });

  it('is a warning on money dialogs, and keeps the Idempotency-Key for the next press', () => {
    const e = apiErr(503, 'SERVICE_UNAVAILABLE', BUSY);
    expect(moneyWriteError(e, usd)).toEqual({ status: 'warning', title: BUSY });
    expect(keepsKey(e)).toBe(true);
    expect(keepsKey(apiErr(0, 'NETWORK_ERROR'))).toBe(true);
    expect(keepsKey(apiErr(409, 'CONFLICT'))).toBe(false);
    expect(keepsKey(apiErr(500, 'INTERNAL'))).toBe(false);
  });

  it('notifies the app once per failure and folds screen error toasts into one info toast', () => {
    const seen: string[] = [];
    const off = onServiceBusy((m) => seen.push(m));
    expect(noteServiceBusy(apiErr(503, 'SERVICE_UNAVAILABLE', BUSY))).toBe(true);
    expect(noteServiceBusy(apiErr(500, 'INTERNAL', 'boom'))).toBe(false);
    expect(noteServiceBusy(new Error('x'))).toBe(false);
    off();
    expect(noteServiceBusy(apiErr(503, 'SERVICE_UNAVAILABLE', BUSY))).toBe(true);
    expect(seen).toEqual([BUSY]);

    expect(softenBusyToast({ body: BUSY, type: 'error' })).toMatchObject({ body: BUSY, type: 'info', uniqueID: SERVICE_BUSY_TOAST_ID });
    expect(softenBusyToast({ body: 'Something else', type: 'error' })).toEqual({ body: 'Something else', type: 'error' });
    expect(softenBusyToast({ body: BUSY })).toEqual({ body: BUSY });
  });

  it('recognises a different server sentence once a 503 carried it', () => {
    const other = 'The API could not start. Check the deployment logs.';
    expect(softenBusyToast({ body: other, type: 'error' }).type).toBe('error');
    noteServiceBusy(apiErr(503, 'SERVICE_UNAVAILABLE', other));
    expect(softenBusyToast({ body: other, type: 'error' }).type).toBe('info');
  });
});

describe('stuck imports: cancel outcome (review S5)', () => {
  it('explains that applied rows stay and Resume continues', () => {
    const o = cancelOutcome({ status: 'RUNNING', kind: 'customers' });
    expect(o.title).toBe('Cancel this import?');
    expect(o.actionLabel).toBe('Cancel import');
    expect(o.description).toMatch(/Customers already imported stay\. You can resume it later/);
    expect(cancelOutcome({ status: 'QUEUED', kind: 'tickets' }).description).toMatch(/Repairs already imported stay/);
  });

  it('explains both undo outcomes', () => {
    const o = cancelOutcome({ status: 'UNDOING', kind: 'customers' });
    expect(o.title).toBe('Cancel the undo?');
    expect(o.description).toMatch(/If nothing was deleted yet.*try the undo again.*already deleted stays deleted/);
  });

  it('fills the IMPORT_NOT_STUCK minutes', () => {
    expect(errorMessage(apiErr(409, 'IMPORT_NOT_STUCK', 'x'), { minutes: '10' })).toBe(
      "This import is still moving. If it hasn't changed for 10 minutes, you can retry or cancel it.",
    );
  });
});
