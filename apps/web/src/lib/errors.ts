import {
  API_ERROR_MESSAGES,
  ApiErrorCode,
  ShopLimitReachedDetails,
  ShopReadOnlyDetails,
  SHOP_READ_ONLY_MESSAGES,
} from '@repairos/contracts';
import type { z } from 'zod';
import { isApiRequestError } from './api';

const FALLBACK = 'Something went wrong. Please try again.';

/** The contract error code of an API failure, or null (network, invalid response, unknown code). */
export function errorCode(err: unknown): ApiErrorCode | null {
  if (!isApiRequestError(err)) return null;
  const parsed = ApiErrorCode.safeParse(err.body.code);
  return parsed.success ? parsed.data : null;
}

/** `ApiError.details` of an API failure parsed with `schema` (Sprint 4 codes), or null when absent or another shape. */
export function errorDetails<T extends z.ZodTypeAny>(err: unknown, schema: T): z.infer<T> | null {
  if (!isApiRequestError(err) || err.body.details === undefined) return null;
  const parsed = schema.safeParse(err.body.details);
  return parsed.success ? (parsed.data as z.infer<T>) : null;
}

/** True when `err` is an API failure with one of the given codes. */
export function hasErrorCode(err: unknown, ...codes: ApiErrorCode[]): boolean {
  const code = errorCode(err);
  return code !== null && codes.includes(code);
}

/**
 * Sprint 6 copy (screen spec §18), ahead of the contract's API_ERROR_MESSAGES. SHOP_LIMIT_REACHED and SHOP_READ_ONLY
 * are keyed by `details.reason` below; SEAT_LIMIT_REACHED is per viewer (`lib/shop-creation` seatLimitCopy).
 */
export const SPRINT6_ERROR_COPY: Partial<Record<ApiErrorCode, string>> = {
  REPORT_RANGE_TOO_LONG: 'Pick up to one year.',
  INVALID_DATE_RANGE: 'The end date is before the start date.',
  REPORT_NOT_FOUND: "This report doesn't exist.",
  REPORT_TIMEOUT: 'This report took too long. Pick a shorter period.',
  EXPORT_TOO_LARGE: 'This export has more than 100,000 rows. Pick a shorter period.',
  SUBSCRIPTION_EXISTS: 'This shop already has a subscription.',
  SUBSCRIPTION_REQUIRED: 'Subscribe to buy SMS bundles.',
  PLAN_CHANGE_NOT_ALLOWED: 'To switch back to monthly, contact support.',
  SEATS_IN_USE: 'You have {used} users. Deactivate {n} before removing a seat.',
  SMS_BUNDLE_UNAVAILABLE: "SMS bundles aren't available in Pakistan yet. WhatsApp messages don't use SMS.",
  BILLING_NOT_CONFIGURED: "Billing isn't set up on this server yet.",
  BILLING_PROVIDER_ERROR: 'Stripe is not responding. Try again in a minute.',
};

/** §12.2: SHOP_LIMIT_REACHED by `details.reason` ({shopName} = the owned shop to subscribe first). */
export const SHOP_LIMIT_COPY = {
  UNPAID_SHOP: 'Each shop has its own subscription and free trial. Subscribe {shopName} before you create another shop.',
  CAP: "You own 10 shops. That's the most for now. Contact support if you need more.",
  RATE: "You've created several shops in the last hour. Try again later.",
} as const;

/** Reason-keyed copy for SHOP_LIMIT_REACHED / SHOP_READ_ONLY, or null for any other error. */
function reasonCopy(err: unknown): string | null {
  const code = errorCode(err);
  if (code === 'SHOP_LIMIT_REACHED') {
    const d = errorDetails(err, ShopLimitReachedDetails);
    if (!d) return null;
    if (d.reason === 'UNPAID_SHOP') return SHOP_LIMIT_COPY.UNPAID_SHOP.replace('{shopName}', d.blockingShop?.name ?? 'your other shop');
    return SHOP_LIMIT_COPY[d.reason];
  }
  if (code === 'SHOP_READ_ONLY') {
    const d = errorDetails(err, ShopReadOnlyDetails);
    return d ? SHOP_READ_ONLY_MESSAGES[d.reason] : null;
  }
  return null;
}

/** Fill `{placeholders}` in a template; null if any stays unfilled. */
export function fillTemplate(
  template: string,
  vars: Record<string, string | undefined>,
): string | null {
  const filled = template.replace(/\{(\w+)\}/g, (match, key: string) => vars[key] ?? match);
  return /\{\w+\}/.test(filled) ? null : filled;
}

/**
 * User-facing copy for an error: `API_ERROR_MESSAGES[code]` with placeholders filled from `vars`.
 * Falls back to the API's own (already substituted) message when a placeholder is unknown or the
 * code has no copy.
 */
export function errorMessage(err: unknown, vars: Record<string, string | undefined> = {}): string {
  if (!isApiRequestError(err)) return err instanceof Error && err.message ? err.message : FALLBACK;
  const byReason = reasonCopy(err);
  if (byReason) return byReason;
  const code = errorCode(err);
  const template = code ? (SPRINT6_ERROR_COPY[code] ?? API_ERROR_MESSAGES[code]) : undefined;
  if (template) {
    const filled = fillTemplate(template, vars);
    if (filled) return filled;
  }
  return err.body.message || FALLBACK;
}
