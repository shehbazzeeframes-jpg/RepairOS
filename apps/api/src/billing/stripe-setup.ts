import {
  BillingInterval,
  PLAN_DISPLAY_PRICES,
  priceLookupKey,
  PriceRegion,
  SMS_BUNDLE_SEGMENTS,
} from '@repairos/contracts';
import type Stripe from 'stripe';
import type { StripeClient } from './stripe.provider';

/**
 * F24 / F27: `pnpm billing:stripe-setup` creates the Products, Prices (by lookup key) and the Customer Portal
 * configuration in the Stripe account of the key it is given, idempotently. Stripe Prices are immutable, so a price
 * whose amount, currency or interval changed is created again with `transfer_lookup_key` (the old one is archived).
 * Never run by tests: they test the pure `planStripePrices`.
 */

export type SetupProduct = 'standard' | 'extra_user' | 'sms_bundle';

export const SETUP_PRODUCTS: Record<
  SetupProduct,
  { id: string; name: string; description: string }
> = {
  standard: {
    id: 'repairos_standard',
    name: 'RepairOS Standard',
    description: '1 location, 5 users, 300 SMS a month',
  },
  extra_user: {
    id: 'repairos_extra_user',
    name: 'RepairOS extra user',
    description: 'One more user on the Standard plan',
  },
  sms_bundle: {
    id: 'repairos_sms_bundle',
    name: `RepairOS SMS bundle (${SMS_BUNDLE_SEGMENTS.toLocaleString('en-US')} segments)`,
    description: 'One-off SMS credits; they do not expire',
  },
};

export interface DesiredPrice {
  lookupKey: string;
  product: SetupProduct;
  currency: string;
  unitAmount: number;
  interval: BillingInterval | null;
}

export interface ExistingPrice {
  id: string;
  lookupKey: string | null;
  product: string;
  currency: string;
  unitAmount: number | null;
  interval: string | null;
  active: boolean;
}

/** Every price from the display table (B0). */
export function desiredPrices(): DesiredPrice[] {
  const out: DesiredPrice[] = [];
  for (const region of PriceRegion.options) {
    const p = PLAN_DISPLAY_PRICES[region];
    const currency = p.currency.toLowerCase();
    for (const interval of BillingInterval.options) {
      out.push({
        lookupKey: priceLookupKey(region, 'standard', interval),
        product: 'standard',
        currency,
        unitAmount: p.standard[interval],
        interval,
      });
      out.push({
        lookupKey: priceLookupKey(region, 'extra_user', interval),
        product: 'extra_user',
        currency,
        unitAmount: p.extraUser[interval],
        interval,
      });
    }
    if (p.smsBundle)
      out.push({
        lookupKey: priceLookupKey(region, 'sms_bundle'),
        product: 'sms_bundle',
        currency,
        unitAmount: p.smsBundle.amountMinor,
        interval: null,
      });
  }
  return out;
}

export interface PricePlan {
  /** Already right: nothing to do. */
  keep: string[];
  /** Missing, or different (created with transfer_lookup_key). */
  create: DesiredPrice[];
  /** Old price ids to archive after the transfer. */
  archive: string[];
}

/** Pure: what to change so every lookup key points at a price matching the display table. */
export function planStripePrices(
  existing: readonly ExistingPrice[],
  desired: readonly DesiredPrice[] = desiredPrices(),
): PricePlan {
  const plan: PricePlan = { keep: [], create: [], archive: [] };
  for (const d of desired) {
    const current = existing.find((e) => e.lookupKey === d.lookupKey && e.active);
    const matches =
      current &&
      current.product === SETUP_PRODUCTS[d.product].id &&
      current.currency.toLowerCase() === d.currency &&
      current.unitAmount === d.unitAmount &&
      (current.interval ?? null) === d.interval;
    if (matches) plan.keep.push(d.lookupKey);
    else {
      plan.create.push(d);
      if (current) plan.archive.push(current.id);
    }
  }
  return plan;
}

/** Customer Portal (B3.3, F27): card, address and tax ID, invoices, cancel at period end with a survey; no updates. */
export const PORTAL_FEATURES = {
  customer_update: { enabled: true, allowed_updates: ['address', 'name', 'tax_id', 'email'] },
  invoice_history: { enabled: true },
  payment_method_update: { enabled: true },
  subscription_cancel: {
    enabled: true,
    mode: 'at_period_end',
    cancellation_reason: {
      enabled: true,
      options: ['too_expensive', 'missing_features', 'switched_service', 'unused', 'other'],
    },
  },
  subscription_update: { enabled: false },
} as const;

export async function runStripeSetup(
  client: StripeClient & Pick<Stripe, 'products'>,
  log: (msg: string) => void,
): Promise<PricePlan> {
  for (const p of Object.values(SETUP_PRODUCTS)) {
    try {
      await client.products.retrieve(p.id);
      await client.products.update(p.id, {
        name: p.name,
        description: p.description,
        active: true,
      });
      log(`product ${p.id}: up to date`);
    } catch (err) {
      if ((err as { code?: string }).code !== 'resource_missing') throw err;
      await client.products.create({
        id: p.id,
        name: p.name,
        description: p.description,
        tax_code: 'txcd_10103001',
      });
      log(`product ${p.id}: created`);
    }
  }
  const desired = desiredPrices();
  const existing: ExistingPrice[] = [];
  for (let i = 0; i < desired.length; i += 10) {
    const page = await client.prices.list({
      lookup_keys: desired.slice(i, i + 10).map((d) => d.lookupKey),
      limit: 100,
    });
    for (const p of page.data) {
      existing.push({
        id: p.id,
        lookupKey: p.lookup_key,
        product: typeof p.product === 'string' ? p.product : p.product.id,
        currency: p.currency,
        unitAmount: p.unit_amount,
        interval: p.recurring?.interval ?? null,
        active: p.active,
      });
    }
  }
  const plan = planStripePrices(existing, desired);
  for (const d of plan.create) {
    await client.prices.create({
      product: SETUP_PRODUCTS[d.product].id,
      currency: d.currency,
      unit_amount: d.unitAmount,
      lookup_key: d.lookupKey,
      transfer_lookup_key: true,
      tax_behavior: 'exclusive',
      ...(d.interval ? { recurring: { interval: d.interval } } : {}),
    });
    log(`price ${d.lookupKey}: created (${d.unitAmount} ${d.currency})`);
  }
  for (const id of plan.archive) {
    await client.prices.update(id, { active: false });
    log(`price ${id}: archived`);
  }
  for (const key of plan.keep) log(`price ${key}: up to date`);

  const configs = await client.billingPortal.configurations.list({ is_default: true, limit: 1 });
  const params = {
    features: PORTAL_FEATURES as never,
    business_profile: { headline: 'RepairOS billing' },
  };
  if (configs.data[0]) {
    await client.billingPortal.configurations.update(configs.data[0].id, params);
    log(`portal configuration ${configs.data[0].id}: updated`);
  } else {
    const c = await client.billingPortal.configurations.create(params);
    log(
      `portal configuration ${c.id}: created (make it the default in the Stripe dashboard if it isn't)`,
    );
  }
  return plan;
}
