'use client';

/*
 * Contact support context (spec sprint7 §6, CS1.2): what the dialog lists under "We'll include". Shop, role, market
 * and billing are added by the API; the browser only sends the page path, app version, browser and the request id of
 * the last error the app showed this session.
 */

import { SUPPORT_PATHS, type SupportRequestInput, type SupportTopic } from '@repairos/contracts';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import { apiFetch } from './api';

let lastErrorRequestId: string | null = null;
const listeners = new Set<() => void>();

/** Called by the error states (PageLoadError) whenever they show a request id. */
export function noteErrorRequestId(id: string | null): void {
  if (!id || id === lastErrorRequestId) return;
  lastErrorRequestId = id;
  listeners.forEach((l) => l());
}

export function useLastErrorRequestId(): string | null {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => lastErrorRequestId,
    () => null,
  );
}

export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || 'dev';

/** "Chrome 131 on Windows" from a user agent (best effort; "Unknown browser" otherwise). */
export function describeBrowser(ua: string): string {
  const browser =
    /Edg\/(\d+)/.exec(ua)?.[1] !== undefined
      ? `Edge ${/Edg\/(\d+)/.exec(ua)![1]}`
      : /Firefox\/(\d+)/.test(ua)
        ? `Firefox ${/Firefox\/(\d+)/.exec(ua)![1]}`
        : /Chrome\/(\d+)/.test(ua)
          ? `Chrome ${/Chrome\/(\d+)/.exec(ua)![1]}`
          : /Version\/(\d+).*Safari/.test(ua)
            ? `Safari ${/Version\/(\d+)/.exec(ua)![1]}`
            : null;
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPad/.test(ua)
      ? 'iPadOS'
      : /iPhone/.test(ua)
        ? 'iOS'
        : /Android/.test(ua)
          ? 'Android'
          : /Mac OS X/.test(ua)
            ? 'macOS'
            : /CrOS/.test(ua)
              ? 'ChromeOS'
              : /Linux/.test(ua)
                ? 'Linux'
                : null;
  if (!browser) return 'Unknown browser';
  return os ? `${browser} on ${os}` : browser;
}

/** The route template for a path ("/tickets/tkt_123" → "/tickets/[id]") so ids never travel (and help lookups match). */
export function routeTemplate(pathname: string): string {
  const path = pathname.split('?')[0]!.split('#')[0]!;
  const fixed = new Set(['new', 'import', 'edit', 'receive', 'movements', 'products', 'suppliers', 'purchase-orders', 'stock-take', 'register', 'sessions', 'invoices', 'credit-notes', 'security', 'imports']);
  const parts = path.split('/').map((seg, i, all) => {
    if (i === 0 || !seg) return seg;
    const parent = all[i - 1];
    if (parent === 'reports') return '[key]';
    if (parent === 'imports' && all[i - 2] === 'settings') return '[batchId]';
    if (fixed.has(seg) || /^[a-z-]+$/.test(seg)) return seg;
    return '[id]';
  });
  return parts.join('/') || '/';
}

export function sendSupportRequest(input: SupportRequestInput) {
  return apiFetch(SUPPORT_PATHS.requests, z.unknown(), { method: 'POST', json: input });
}

// ---------- opener (Help menu, panel footer, import pages, error page, read-only banner, /?support=1) ----------

export interface SupportOpenOptions {
  topic?: SupportTopic;
  message?: string;
}

let opener: ((o: SupportOpenOptions) => void) | null = null;

export function registerSupportOpener(fn: ((o: SupportOpenOptions) => void) | null): void {
  opener = fn;
}

/** Opens the frame's Contact support dialog; false when no frame is mounted (signed-out pages). */
export function openSupport(o: SupportOpenOptions = {}): boolean {
  if (!opener) return false;
  opener(o);
  return true;
}
