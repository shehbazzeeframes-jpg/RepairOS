'use client';

/*
 * Billing API client (spec sprint6 §9–§11; contracts `BILLING_PATHS`). Every call the Billing page, the fake
 * checkout/portal pages and the Test controls card make is here, so the paths and shapes can be reconciled with the
 * billing API in one place:
 *   GET  /api/billing                     → BillingDetails (owner, billing.manage)
 *   GET  /api/billing/status              → BillingStatusResponse (any member)
 *   POST /api/billing/checkout {interval} → { url }                (Idempotency-Key)
 *   POST /api/billing/sync {sessionId}    → BillingStatusResponse
 *   POST /api/billing/portal              → { url }
 *   POST /api/billing/plan {interval:year}→ BillingDetails
 *   PUT  /api/billing/seats {extraSeats, version} → BillingDetails (Idempotency-Key)
 *   POST /api/billing/resume              → BillingDetails
 *   POST /api/billing/sms-bundles/checkout {quantity:1} → { url } (Idempotency-Key)
 *   POST /api/billing/test/:action {session?} → BillingDetails | { url } (fake provider only)
 * Mutations whose 2xx body is not parsed accept any JSON (`z.unknown()`), then refetch the details.
 */

import {
  BILLING_PATHS,
  BillingDetails,
  BillingRedirectResponse,
  BillingStatusResponse,
  type BillingInterval,
  type FakeBillingAction,
} from '@repairos/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { apiFetch } from './api';
import { newIdempotencyKey } from './check-in';
import { meQueryKey } from './me';
import { SHOP_SCOPE } from './queries';
import { useShopId } from './shop-context';

export const billingKeys = {
  all: (shopId: string) => [SHOP_SCOPE, shopId, 'billing'] as const,
  details: (shopId: string) => [SHOP_SCOPE, shopId, 'billing', 'details'] as const,
  status: (shopId: string) => [SHOP_SCOPE, shopId, 'billing', 'status'] as const,
};

const idem = () => ({ 'Idempotency-Key': newIdempotencyKey() });

export function fetchBillingDetails() {
  return apiFetch(BILLING_PATHS.details, BillingDetails);
}

export function fetchBillingStatus() {
  return apiFetch(BILLING_PATHS.status, BillingStatusResponse);
}

export function useBillingDetails(enabled: boolean) {
  const shopId = useShopId();
  return useQuery({ queryKey: billingKeys.details(shopId), queryFn: fetchBillingDetails, enabled });
}

export function useBillingStatus(enabled: boolean, refetchInterval?: number | false) {
  const shopId = useShopId();
  return useQuery({ queryKey: billingKeys.status(shopId), queryFn: fetchBillingStatus, enabled, refetchInterval });
}

/** After any billing change: the page, the status and `me` (banners, `useCanWrite`) all update at once. */
export function useRefreshBilling() {
  const qc = useQueryClient();
  const shopId = useShopId();
  return () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: billingKeys.all(shopId) }),
      qc.invalidateQueries({ queryKey: meQueryKey }),
    ]);
}

export function startCheckout(interval: BillingInterval) {
  return apiFetch(BILLING_PATHS.checkout, BillingRedirectResponse, { method: 'POST', json: { interval }, headers: idem() });
}

export function syncCheckout(sessionId: string) {
  return apiFetch(BILLING_PATHS.sync, BillingStatusResponse, { method: 'POST', json: { sessionId } });
}

export function openPortal() {
  return apiFetch(BILLING_PATHS.portal, BillingRedirectResponse, { method: 'POST', json: {} });
}

export function switchToAnnual() {
  return apiFetch(BILLING_PATHS.plan, z.unknown(), { method: 'POST', json: { interval: 'year' }, headers: idem() });
}

export function updateSeats(extraSeats: number, version: number) {
  return apiFetch(BILLING_PATHS.seats, z.unknown(), { method: 'PUT', json: { extraSeats, version }, headers: idem() });
}

export function resumeSubscription() {
  return apiFetch(BILLING_PATHS.resume, z.unknown(), { method: 'POST', json: {}, headers: idem() });
}

export function startSmsBundleCheckout() {
  return apiFetch(BILLING_PATHS.smsBundleCheckout, BillingRedirectResponse, { method: 'POST', json: { quantity: 1 }, headers: idem() });
}

/** Fake provider test actions; checkout ones carry the session and answer `{ url }` (the return URL). */
export function runTestAction(action: FakeBillingAction, body: Record<string, unknown> = {}) {
  return apiFetch(BILLING_PATHS.test(action), z.union([BillingRedirectResponse, z.unknown()]), { method: 'POST', json: body });
}

/** `window.location.assign`, behind a seam so e2e and unit tests can see where the browser was sent. */
export function goTo(url: string): void {
  window.location.assign(url);
}
