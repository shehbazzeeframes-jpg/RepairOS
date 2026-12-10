import { EmailSendError } from '@repairos/email';
import { describe, expect, it } from 'vitest';
import { emailSendError } from './engine';

describe('emailSendError (review M2: only pre-send failures, 429 and 503 are retried)', () => {
  it.each<[EmailSendError, string, boolean]>([
    [new EmailSendError('refused', undefined, 'pre_send'), 'PROVIDER_UNAVAILABLE', true],
    [new EmailSendError('timeout', undefined, 'interrupted'), 'INTERRUPTED', false],
    [new EmailSendError('unknown'), 'INTERRUPTED', false],
    [new EmailSendError('busy', 429), 'RATE_LIMITED', true],
    [new EmailSendError('down', 503), 'PROVIDER_UNAVAILABLE', true],
    [new EmailSendError('oops', 500), 'PROVIDER_UNAVAILABLE', false],
    [new EmailSendError('gateway', 504), 'PROVIDER_UNAVAILABLE', false],
    [new EmailSendError('bad', 422), 'BAD_REQUEST', false],
    [new EmailSendError('key', 401), 'AUTH', false],
    [new EmailSendError('no id', 200), 'INTERRUPTED', false],
  ])('%s → %s (retryable %s)', (err, code, retryable) => {
    expect(emailSendError(err)).toMatchObject({ code, retryable });
  });
});
