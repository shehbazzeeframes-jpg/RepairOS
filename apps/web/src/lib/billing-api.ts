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
 *   GET  /api/billing/plan/preview?interval=year         → BillingChangePreview
 *   GET  /api/billing/seats/preview?extraSeats=N         → BillingChangePreview
 *   GET  /api/billing/test/checkout?session=…            → FakeCheckoutSession (fake provider only, else 404)
 *   POST /api/billing/test/:action {sessionId?, segments?} → FakeBillingActionResult (fake provider only)
 * Reconciled with apps/api/src/billing (billing.controller.ts, billing.service.ts, fake.provider.ts):
 * - the fake checkout URL the API returns is `${WEB_ORIGIN}/settings/billing/test-checkout?session=<signed id>`; the
 *   page reads kind / interval / price / first charge from GET /api/billing/test/checkout, not from the URL;
 * - the fake portal URL is `${WEB_ORIGIN}/settings/billing/test-portal`;
 * - a test action that does not apply to the current state answers 409 CONFLICT (`details.test[action]` is false);
 *   an expired or replaced checkout answers `expired: true` (GET) or 409 (POST); someone else's session 404.
 * Mutations whose 2xx body is not parsed accept any JSON (`z.unknown()`), then refetch the details.
 */

import {
  BILLING_PATHS,
  BillingChangePreview,
  BillingDetails,
  BillingRedirectResponse,
  BillingStatusResponse,
  type BillingInterval,
  type FakeBillingAction,
  FakeBillingActionResult,
  type FakeBillingActionInput,
  FakeCheckoutSession,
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
  planPreview: (shopId: string) => [SHOP_SCOPE, shopId, 'billing', 'preview', 'plan'] as const,
  seatsPreview: (shopId: string, extraSeats: number) => [SHOP_SCOPE, shopId, 'billing', 'preview', 'seats', extraSeats] as const,
  fakeCheckout: (shopId: string, session: string) => [SHOP_SCOPE, shopId, 'billing', 'test-checkout', session] as const,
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

/** G11: what switching to annual charges today. */
export function usePlanPreview(enabled: boolean) {
  const shopId = useShopId();
  return useQuery({
    queryKey: billingKeys.planPreview(shopId),
    queryFn: () => apiFetch(`${BILLING_PATHS.planPreview}?interval=year`, BillingChangePreview),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

/** G12: what changing the extra users to `extraSeats` charges today. */
export function useSeatsPreview(extraSeats: number, enabled: boolean) {
  const shopId = useShopId();
  return useQuery({
    queryKey: billingKeys.seatsPreview(shopId, extraSeats),
    queryFn: () => apiFetch(`${BILLING_PATHS.seatsPreview}?extraSeats=${extraSeats}`, BillingChangePreview),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

/** The fake checkout page's session (kind, interval, price, first charge, expired). */
export function useFakeCheckoutSession(session: string | null, enabled: boolean) {
  const shopId = useShopId();
  return useQuery({
    queryKey: billingKeys.fakeCheckout(shopId, session ?? ''),
    queryFn: () => apiFetch(`${BILLING_PATHS.testCheckout}?session=${encodeURIComponent(session ?? '')}`, FakeCheckoutSession),
    enabled: enabled && !!session,
    retry: false,
  });
}

/** Fake provider test actions. Checkout ones carry `sessionId` and answer `redirectUrl` (pay) or `declined` (fail). */
export function runTestAction(action: FakeBillingAction, body: FakeBillingActionInput = {}) {
  return apiFetch(BILLING_PATHS.test(action), FakeBillingActionResult, { method: 'POST', json: body });
}

/** `window.location.assign`, behind a seam so e2e and unit tests can see where the browser was sent. */
export function goTo(url: string): void {
  window.location.assign(url);
}
