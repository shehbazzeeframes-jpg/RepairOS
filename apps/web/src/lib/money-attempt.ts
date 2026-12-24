'use client';

/**
 * Idempotency for money dialogs (spec sprint5 §0.2, E29, D9): one key when the dialog opens, sent on every attempt;
 * a new key only after a success, after the user changes the request following a failed attempt, or on reopen. A
 * network failure (no response) is retried with the SAME key after 1 s, 3 s and 6 s before the "Don't take the money
 * again" error shows.
 */
import { useCallback, useRef, useState } from 'react';
import { isApiRequestError } from './api';
import { newIdempotencyKey } from './check-in';

export const NETWORK_RETRY_DELAYS_MS = [1_000, 3_000, 6_000] as const;

export const isNetworkError = (err: unknown) => isApiRequestError(err) && err.status === 0;

/** Runs `fn` and retries it on network errors only (pure; `sleep` injectable for tests). */
export async function withNetworkRetry<T>(
  fn: () => Promise<T>,
  delays: readonly number[] = NETWORK_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  onRetry?: (attempt: number) => void,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isNetworkError(err) || attempt >= delays.length) throw err;
      await sleep(delays[attempt]!);
      attempt += 1;
      onRetry?.(attempt);
    }
  }
}

export interface MoneyAttempt {
  key: string;
  /** After a success or "Start the payment again". */
  renew: () => void;
  /** Call when a request failed (non-network): the next change to the request gets a new key. */
  markFailed: () => void;
  /** Call on any change of the request (cart, tender, field). */
  markChanged: () => void;
}

export function useMoneyAttempt(): MoneyAttempt {
  const [key, setKey] = useState(newIdempotencyKey);
  const failed = useRef(false);
  const renew = useCallback(() => {
    failed.current = false;
    setKey(newIdempotencyKey());
  }, []);
  const markFailed = useCallback(() => {
    failed.current = true;
  }, []);
  const markChanged = useCallback(() => {
    if (failed.current) renew();
  }, [renew]);
  return { key, renew, markFailed, markChanged };
}
