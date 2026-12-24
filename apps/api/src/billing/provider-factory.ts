import type { PrismaClient } from '@repairos/db';
import type { AppConfig } from '../config';
import { fakeStateStore } from './billing-core';
import { FakeBillingProvider } from './fake.provider';
import { type BillingProvider, NoneBillingProvider } from './provider';
import {
  createStripeClient,
  resolveStripePrices,
  type StripeClient,
  StripeBillingProvider,
} from './stripe.provider';

export interface BillingProviderFactoryOptions {
  /** Tests: a mocked Stripe client (no network). */
  stripeClient?: StripeClient;
  warn?: (msg: string) => void;
}

/**
 * BILLING_PROVIDER → provider (B9.1). `stripe` resolves every price lookup key at startup (F24): a missing key fails
 * startup naming it. `BILLING_ASSUME_PAID=1` (removed) still reads as `none` with a warning (parseBillingEnv).
 */
export async function createBillingProvider(
  config: AppConfig,
  prisma: PrismaClient,
  opts: BillingProviderFactoryOptions = {},
): Promise<BillingProvider> {
  const name = config.notify.billingAssumePaid ? 'none' : config.billing.provider;
  if (name === 'none') return new NoneBillingProvider();
  if (name === 'fake')
    return new FakeBillingProvider(config.authSecret, config.appUrl, fakeStateStore(prisma));
  const stripe = config.billing.stripe;
  if (!stripe)
    throw new Error('BILLING_PROVIDER=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET');
  const client = opts.stripeClient ?? createStripeClient(stripe.secretKey);
  const isProduction = !config.staging && config.nodeEnv === 'production';
  const prices = await resolveStripePrices(client, { warn: isProduction ? undefined : opts.warn });
  return new StripeBillingProvider(client, {
    webhookSecret: stripe.webhookSecret,
    automaticTax: config.billing.automaticTax,
    prices,
  });
}
