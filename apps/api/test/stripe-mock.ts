/**
 * In-memory stand-in for the parts of the Stripe SDK the billing provider uses (no network in tests). `webhooks` is
 * the real SDK implementation (signature verification is local), so signed fixtures are checked exactly as in
 * production. Payload shapes follow the recorded fixtures in test/fixtures/stripe.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLAN_DISPLAY_PRICES, PRICE_LOOKUP_KEYS, type PriceRegion } from '@repairos/contracts';
import Stripe from 'stripe';
import type { StripeClient } from '../src/billing/stripe.provider';

const here = dirname(fileURLToPath(import.meta.url));

/** A recorded Stripe payload with every `REPLACED_BY_TEST` swapped for `shopId`. */
export function fixture<T = Record<string, unknown>>(name: string, shopId = 'shop_x'): T {
  return JSON.parse(
    readFileSync(join(here, 'fixtures/stripe', `${name}.json`), 'utf8').replaceAll(
      'REPLACED_BY_TEST',
      shopId,
    ),
  ) as T;
}

export const TEST_WEBHOOK_SECRET = 'whsec_test_repairos_fixture_secret';
const sdk = new Stripe('sk_test_dummy_never_used');

/** A signed webhook body like Stripe sends (timestamp in seconds; default now). */
export function signedEvent(
  event: object,
  opts: { secret?: string; timestamp?: number } = {},
): { body: string; signature: string } {
  const body = JSON.stringify(event);
  const signature = sdk.webhooks.generateTestHeaderString({
    payload: body,
    secret: opts.secret ?? TEST_WEBHOOK_SECRET,
    timestamp: opts.timestamp,
  });
  return { body, signature };
}

export function eventOf(
  type: string,
  object: object,
  id = `evt_${Math.random().toString(36).slice(2)}`,
) {
  return {
    id,
    object: 'event',
    type,
    api_version: '2026-12-16.endive',
    created: Math.floor(Date.now() / 1000),
    data: { object },
    livemode: false,
  };
}

function priceFor(key: string) {
  const region: PriceRegion = key.endsWith('_usd') ? 'US' : key.endsWith('_gbp') ? 'GB' : 'PK';
  const p = PLAN_DISPLAY_PRICES[region];
  const interval = key.includes('_year_') ? 'year' : 'month';
  const amount = key.startsWith('standard_')
    ? p.standard[interval]
    : key.startsWith('extra_user_')
      ? p.extraUser[interval]
      : (p.smsBundle?.amountMinor ?? 0);
  return {
    id: `price_${key}`,
    object: 'price',
    active: true,
    lookup_key: key,
    product: key.startsWith('standard_')
      ? 'repairos_standard'
      : key.startsWith('extra_user_')
        ? 'repairos_extra_user'
        : 'repairos_sms_bundle',
    currency: p.currency.toLowerCase(),
    unit_amount: amount,
    recurring: key.startsWith('sms_') ? null : { interval },
  };
}

export interface SubParams {
  id: string;
  customer: string;
  shopId: string;
  status: string;
  created?: number;
  lookupKey?: string;
  extraSeats?: number;
  periodEnd?: number;
  cancelAtPeriodEnd?: boolean;
  trialEnd?: number | null;
  /**
   * A grandfathered plan / extra-user price: the lookup key moved to a newer price (stripe-setup's
   * transfer_lookup_key), so this one has no lookup key, only its product and amount.
   */
  grandfathered?: { planAmount: number; extraAmount?: number };
}

/** A price whose lookup key was transferred away (old amount, same product and interval). */
export function grandfatheredPrice(key: string, amount: number) {
  return { ...priceFor(key), id: `price_old_${key}`, lookup_key: null, unit_amount: amount };
}

/** A subscription in the 2026-12 API shape (period end on the items). */
export function makeSubscription(p: SubParams) {
  const created = p.created ?? Math.floor(Date.now() / 1000);
  const periodEnd = p.periodEnd ?? created + 30 * 86_400;
  const key = p.lookupKey ?? 'standard_month_usd';
  const items: Record<string, unknown>[] = [
    {
      id: `si_${p.id}_plan`,
      object: 'subscription_item',
      current_period_end: periodEnd,
      quantity: 1,
      price: p.grandfathered ? grandfatheredPrice(key, p.grandfathered.planAmount) : priceFor(key),
    },
  ];
  const extraKey = key.replace('standard_', 'extra_user_');
  if (p.extraSeats)
    items.push({
      id: `si_${p.id}_extra`,
      object: 'subscription_item',
      current_period_end: periodEnd,
      quantity: p.extraSeats,
      price: p.grandfathered?.extraAmount
        ? grandfatheredPrice(extraKey, p.grandfathered.extraAmount)
        : priceFor(extraKey),
    });
  return {
    id: p.id,
    object: 'subscription',
    customer: p.customer,
    status: p.status,
    created,
    cancel_at_period_end: p.cancelAtPeriodEnd ?? false,
    trial_end: p.trialEnd ?? null,
    default_payment_method: 'pm_test',
    metadata: { shopId: p.shopId },
    items: { object: 'list', data: items },
  };
}

type Obj = Record<string, unknown>;
const missing = () =>
  Object.assign(new Error('No such object'), {
    type: 'StripeInvalidRequestError',
    code: 'resource_missing',
  });

export class StripeMock {
  customers = new Map<string, Obj>();
  sessions = new Map<string, Obj>();
  subscriptions = new Map<string, Obj>();
  calls: { method: string; params: unknown; options?: unknown }[] = [];
  expired: string[] = [];
  /** Lookup keys `prices.list` leaves out (startup must fail naming them). */
  missingPrices = new Set<string>();
  /** Make the next calls fail like a Stripe outage. */
  down = false;
  /**
   * The customer's card declines the next charge-now update: with `payment_behavior: pending_if_incomplete` Stripe
   * keeps the items and sets `pending_update`; without it (the default `allow_incomplete`) the items change anyway and
   * the invoice stays open.
   */
  declineNextUpdate = false;
  /** Delay `subscriptions.update` (race tests: a request runs while the Stripe call is in flight). */
  updateDelayMs = 0;
  /** Make the next `subscriptions.update` fail (card error / outage after the reservation). */
  failNextUpdate = false;
  private n = 0;
  private idem = new Map<string, Obj>();

  private next(prefix: string) {
    this.n += 1;
    return `${prefix}_${this.n.toString(36)}${Date.now().toString(36)}`;
  }

  private guard() {
    if (this.down)
      throw Object.assign(new Error('connect ETIMEDOUT'), { type: 'StripeConnectionError' });
  }

  private once<T extends Obj>(key: string | undefined, make: () => T): T {
    if (key && this.idem.has(key)) return this.idem.get(key) as T;
    const v = make();
    if (key) this.idem.set(key, v);
    return v;
  }

  client(): StripeClient {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the object-literal methods below mimic the SDK shape
    const self = this;
    const opt = (o: unknown) => (o as { idempotencyKey?: string } | undefined)?.idempotencyKey;
    return {
      customers: {
        async create(params: Obj, options?: unknown) {
          self.guard();
          self.calls.push({ method: 'customers.create', params, options });
          return self.once(opt(options), () => {
            const c = { id: self.next('cus'), object: 'customer', ...params };
            self.customers.set(c.id, c);
            return c;
          });
        },
      },
      checkout: {
        sessions: {
          async create(params: Obj, options?: unknown) {
            self.guard();
            self.calls.push({ method: 'checkout.sessions.create', params, options });
            return self.once(opt(options), () => {
              const id = self.next('cs_test');
              const s = {
                id,
                object: 'checkout.session',
                status: 'open',
                payment_status: 'unpaid',
                url: `https://checkout.stripe.test/c/${id}`,
                subscription: null,
                ...params,
              };
              self.sessions.set(id, s);
              return s;
            });
          },
          async expire(id: string) {
            self.calls.push({ method: 'checkout.sessions.expire', params: id });
            self.expired.push(id);
            const s = self.sessions.get(id);
            if (!s) throw missing();
            s.status = 'expired';
            return s;
          },
          async retrieve(id: string) {
            self.guard();
            const s = self.sessions.get(id);
            if (!s) throw missing();
            return s;
          },
        },
      },
      subscriptions: {
        async retrieve(id: string) {
          self.guard();
          const s = self.subscriptions.get(id);
          if (!s) throw missing();
          return structuredClone(s);
        },
        async update(id: string, params: Obj, options?: unknown) {
          self.guard();
          self.calls.push({ method: 'subscriptions.update', params, options });
          if (self.updateDelayMs) await new Promise((r) => setTimeout(r, self.updateDelayMs));
          if (self.failNextUpdate) {
            self.failNextUpdate = false;
            throw Object.assign(new Error('connect ETIMEDOUT'), { type: 'StripeConnectionError' });
          }
          const s = self.subscriptions.get(id);
          if (!s) throw missing();
          if (
            self.declineNextUpdate &&
            params.proration_behavior === 'always_invoice' &&
            params.payment_behavior === 'pending_if_incomplete'
          ) {
            self.declineNextUpdate = false;
            return structuredClone({
              ...s,
              pending_update: { expires_at: Math.floor(Date.now() / 1000) + 23 * 3600, subscription_items: params.items },
            });
          }
          self.declineNextUpdate = false;
          if (typeof params.cancel_at_period_end === 'boolean')
            s.cancel_at_period_end = params.cancel_at_period_end;
          const items = params.items as
            { id?: string; price?: string; quantity?: number; deleted?: boolean }[] | undefined;
          if (items) {
            const data = (s.items as { data: Obj[] }).data;
            const periodEnd =
              (data[0]?.current_period_end as number) ??
              Math.floor(Date.now() / 1000) + 30 * 86_400;
            for (const it of items) {
              const key = it.price?.replace(/^price_/, '');
              const existing = it.id ? data.find((d) => d.id === it.id) : undefined;
              if (it.deleted && existing) data.splice(data.indexOf(existing), 1);
              else if (existing) {
                if (key) existing.price = priceFor(key);
                if (it.quantity !== undefined) existing.quantity = it.quantity;
              } else if (key)
                data.push({
                  id: self.next('si'),
                  object: 'subscription_item',
                  current_period_end: periodEnd,
                  quantity: it.quantity ?? 1,
                  price: priceFor(key),
                });
            }
          }
          return structuredClone(s);
        },
      },
      billingPortal: {
        sessions: {
          async create(params: Obj) {
            self.guard();
            self.calls.push({ method: 'billingPortal.sessions.create', params });
            return { id: self.next('bps'), url: `https://billing.stripe.test/p/session_${self.n}` };
          },
        },
      },
      invoices: {
        async createPreview(params: Obj) {
          self.guard();
          self.calls.push({ method: 'invoices.createPreview', params });
          return { amount_due: 43_400, lines: { data: [{ amount: -4_600 }, { amount: 48_000 }] } };
        },
      },
      prices: {
        async list(params: { lookup_keys?: string[] }) {
          self.guard();
          const keys = (params.lookup_keys ?? [...PRICE_LOOKUP_KEYS]).filter(
            (k) => !self.missingPrices.has(k),
          );
          return { object: 'list', data: keys.map(priceFor), has_more: false };
        },
      },
      webhooks: sdk.webhooks,
    } as unknown as StripeClient;
  }

  /** Marks a stored session complete (what Stripe does when the customer pays). */
  complete(sessionId: string, patch: Obj = {}) {
    const s = this.sessions.get(sessionId)!;
    Object.assign(s, { status: 'complete', payment_status: 'paid' }, patch);
    return s;
  }
}
