/**
 * Sprint 6 billing wiring (B2–B9), listed here so AppModule only spreads two arrays. The provider is chosen by
 * BILLING_PROVIDER at startup (`createBillingProvider`; Stripe resolves its price lookup keys then).
 */
import { Logger, type Provider, type Type } from '@nestjs/common';
import { CONFIG, type AppConfig } from '../config';
import { jobsLogger } from '../inventory-io/inventory-jobs';
import { PrismaService } from '../prisma/prisma.service';
import { BillingCore } from './billing-core';
import { BillingJobsService } from './billing-jobs.service';
import { BillingController, StripeWebhookController } from './billing.controller';
import { BILLING_CORE, BillingService } from './billing.service';
import { BILLING_PROVIDER, type BillingProvider } from './provider';
import { createBillingProvider } from './provider-factory';
import type { StripeClient } from './stripe.provider';

export const BILLING_CONTROLLERS: Type[] = [BillingController, StripeWebhookController];

export function billingProviders(opts: { stripeClient?: StripeClient } = {}): Provider[] {
  return [
    {
      provide: BILLING_PROVIDER,
      inject: [CONFIG, PrismaService],
      useFactory: (config: AppConfig, prisma: PrismaService) => {
        const logger = new Logger('Billing');
        return createBillingProvider(config, prisma.base, {
          stripeClient: opts.stripeClient,
          warn: (m) => logger.warn(m),
        });
      },
    },
    {
      provide: BILLING_CORE,
      inject: [BILLING_PROVIDER, PrismaService],
      useFactory: (provider: BillingProvider, prisma: PrismaService) =>
        new BillingCore({
          prisma: prisma.base,
          provider,
          logger: jobsLogger(new Logger('Billing')),
        }),
    },
    BillingService,
    BillingJobsService,
  ];
}
