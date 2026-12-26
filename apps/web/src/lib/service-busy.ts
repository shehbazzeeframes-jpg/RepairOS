/*
 * PERF-02: 503 SERVICE_UNAVAILABLE ("RepairOS is busy right now, so this may not have finished. Check, then try again
 * in a few seconds."). The query client reports every such failure here (after a read's one retry; writes are never
 * retried), and the app shows the server's message once as a calm info toast, not as a red error. Screens that toast
 * the same failure themselves go through `@/lib/toast`, which folds their toast into this one.
 */

import type { ToastOptions } from '@astryxdesign/core/Toast';
import { isApiRequestError, isServiceUnavailable } from './api';
import { SERVICE_BUSY_MESSAGE } from './errors';

/** One toast for every busy failure at once (Astryx `uniqueID`): a burst of 503s never stacks up. */
export const SERVICE_BUSY_TOAST_ID = 'service-unavailable';

type Listener = (message: string) => void;
const listeners = new Set<Listener>();
/** The sentences the server used for 503s, so a screen's own toast of one is recognised. */
const busyMessages = new Set<string>([SERVICE_BUSY_MESSAGE]);

/** Called by the query client's error hooks; ignores anything but a 503 SERVICE_UNAVAILABLE. */
export function noteServiceBusy(err: unknown): boolean {
  if (!isApiRequestError(err) || !isServiceUnavailable(err)) return false;
  const message = err.body.message || SERVICE_BUSY_MESSAGE;
  busyMessages.add(message);
  for (const l of listeners) l(message);
  return true;
}

export function onServiceBusy(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** The toast for a busy server: info (non-destructive), deduplicated, auto-hiding after 8 s. */
export function serviceBusyToast(message: string): ToastOptions {
  return { body: message, type: 'info', uniqueID: SERVICE_BUSY_TOAST_ID, collisionBehavior: 'overwrite', isAutoHide: true, autoHideDuration: 8_000 };
}

/** A screen's error toast whose text is the busy message becomes the shared busy toast; others pass through. */
export function softenBusyToast(options: ToastOptions): ToastOptions {
  if (options.type === 'error' && typeof options.body === 'string' && busyMessages.has(options.body)) {
    return { ...serviceBusyToast(options.body), endContent: options.endContent };
  }
  return options;
}
