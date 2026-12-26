import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { BillingAccessService } from './billing/billing-access.service';
import { ReadOnlyGuard } from './billing/read-only.guard';
import { LoggerModule } from 'nestjs-pino';
import type { Logger as PinoLogger } from 'pino';
import { AuditController } from './audit/audit.controller';
import { AuditService } from './audit/audit.service';
import { CustomersController } from './customers/customers.controller';
import { CustomersService } from './customers/customers.service';
import { DevicesController } from './devices/devices.controller';
import { DevicesService } from './devices/devices.service';
import { SearchController, SearchService } from './search/search';
import { TicketSettingsController, TicketStatusesController } from './ticket-config/ticket-config.controller';
import { TicketConfigService } from './ticket-config/ticket-config.service';
import { TicketQueryService } from './tickets/ticket-query.service';
import { TicketExtrasController, TicketsController } from './tickets/tickets.controller';
import { TicketsService } from './tickets/tickets.service';
import { AUTH, createAuth } from './auth/auth';
import { SecurityEvents } from './auth/security-events';
import { AuthGuard, PermissionGuard } from './auth/guards';
import { CONFIG, type AppConfig } from './config';
import { DevOutboxController } from './email/dev-outbox.controller';
import { CronController } from './jobs/cron.controller';
import { JobsService } from './jobs/jobs.service';
import { jobTransportFactory } from './jobs/transport.provider';
import { EmailService, emailProviderFactory } from './email/email.service';
import { HealthController } from './health/health.controller';
import { MeController } from './me/me.controller';
import { AccountController } from './account/account.controller';
import { AccountService } from './account/account.service';
import { BetaController } from './beta/beta.controller';
import { BetaService } from './beta/beta.service';
import { FeatureFlagGuard, FeatureFlagsService } from './beta/feature-flags.service';
import { MeService } from './me/me.service';
import { PrismaService } from './prisma/prisma.service';
import { ShopSettingsController } from './shop-settings/shop-settings.controller';
import { ShopSettingsService } from './shop-settings/shop-settings.service';
import { ShopsController } from './shops/shops.controller';
import { ShopsService } from './shops/shops.service';
import { InvitesController } from './staff/invites.controller';
import { InvitesService } from './staff/invites.service';
import { StaffController } from './staff/staff.controller';
import { StaffService } from './staff/staff.service';
import { TimeclockController, TimeEntriesController, TimesheetsController } from './timeclock/timeclock.controller';
import { TimeclockService } from './timeclock/timeclock.service';
import { RateLimitStore } from './common/rate-limit-store';
import { MessagingSettingsService } from './notifications/messaging-settings.service';
import { MessagesController, NotificationSettingsController, TicketMessagesController } from './notifications/notifications.controller';
import { MESSAGING_FETCH, NotifyService } from './notifications/notify.service';
import { PublicController, WebhooksController } from './notifications/public.controller';
import { PublicService } from './notifications/public.service';
import { PublicTicketPort } from './notifications/public-ticket.port';
import {
  NotificationsCustomerMessagingData,
  NotificationsPublicLinks,
  NotificationsQuoteSendHooks,
  QuoteSendPreviewService,
  QuotesPublicTicketPort,
} from './notifications/phase-a-bridge';
import { CUSTOMER_MESSAGING_DATA } from './customers/customer-files.service';
import { PUBLIC_LINKS, QUOTE_SEND_HOOKS } from './quotes/public-links';
import { TicketMessagingService } from './notifications/ticket-messaging.service';
import { WebhooksService } from './notifications/webhooks.service';
import { INVENTORY_IO_CONTROLLERS, INVENTORY_IO_PROVIDERS } from './inventory-io/inventory-io.controller';
import { SPRINT3A_CONTROLLERS, SPRINT3A_PROVIDERS } from './sprint3a.module';
import { PURCHASING_CONTROLLERS, PURCHASING_PROVIDERS } from './purchasing/purchasing.module';
import { INVENTORY_CONTROLLERS, INVENTORY_PROVIDERS } from './inventory/inventory.module';
import { REGISTERS_CONTROLLERS, REGISTERS_PROVIDERS } from './registers/registers.module';
import { DASHBOARD_S6_CONTROLLERS, DASHBOARD_S6_PROVIDERS } from './dashboard-s6/dashboard-s6.module';
import { SALES_CONTROLLERS, SALES_PROVIDERS } from './sales/sales.module';
import { SALES_PRINT_CONTROLLERS, SALES_PRINT_PROVIDERS } from './sales-print/sales-print.module';
import { REPORTS_CONTROLLERS, REPORTS_PROVIDERS } from './reports/reports.module';
import { BILLING_CONTROLLERS, billingProviders } from './billing/billing.module';
import { IMPORTS_CONTROLLERS, IMPORTS_PROVIDERS } from './imports/imports.module';
import type { StripeClient } from './billing/stripe.provider';

/** Every controller; a test checks each route declares @Public(), @SignedIn() or @RequirePermission(). */
export const CONTROLLERS = [
  HealthController,
  MeController,
  // Sprint 7: account security and beta operations.
  AccountController,
  BetaController,
  ShopsController,
  ShopSettingsController,
  StaffController,
  InvitesController,
  TimeclockController,
  TimesheetsController,
  TimeEntriesController,
  AuditController,
  CustomersController,
  DevicesController,
  TicketStatusesController,
  TicketSettingsController,
  TicketsController,
  TicketExtrasController,
  SearchController,
  DevOutboxController,
  // deploy/staging: Vercel Cron routes (daily jobs, notification tick)
  CronController,
  // Sprint 3 B: messaging/public
  NotificationSettingsController,
  TicketMessagesController,
  MessagesController,
  PublicController,
  WebhooksController,
  // Sprint 4 integrations (labels, product CSV): before Sprint 3 A, whose `GET /products/:id` would take `export.csv`.
  ...INVENTORY_IO_CONTROLLERS,
  // Sprint 3 A: pricing, lines & quotes, attachments, printing
  ...SPRINT3A_CONTROLLERS,
  // Sprint 4: suppliers, purchase orders, low stock
  ...PURCHASING_CONTROLLERS,
  // Sprint 4: inventory
  ...INVENTORY_CONTROLLERS,
  // Sprint 5: sales settings, registers, register sessions
  ...REGISTERS_CONTROLLERS,
  // Sprint 6: dashboard Getting started dismiss
  ...DASHBOARD_S6_CONTROLLERS,
  // Sprint 5: checkout, payments, invoices, refunds, warranty
  ...SALES_CONTROLLERS,
  // Sprint 5: printing and receipt emails
  ...SALES_PRINT_CONTROLLERS,
  // Sprint 6: reports
  ...REPORTS_CONTROLLERS,
  // Sprint 6: billing (Stripe / fake / none) and the Stripe webhook
  ...BILLING_CONTROLLERS,
  // Sprint 7: customer and open-ticket imports
  ...IMPORTS_CONTROLLERS,
];

/** Test/merge seams of the Sprint 3 B module (phase A binds its quote/photo implementation here). */
export interface AppModuleOverrides {
  publicTicketPort?: PublicTicketPort;
  /** Mocked fetch for the Twilio adapters (tests never call providers). */
  messagingFetch?: typeof fetch;
  /** Mocked Stripe client for BILLING_PROVIDER=stripe (tests never call Stripe). */
  billingStripeClient?: StripeClient;
}

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, logger: PinoLogger, overrides: AppModuleOverrides = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        // pino-http is mounted by app.factory.ts before the auth handler, so it logs every request;
        // nestjs-pino reuses it (useExisting) for the request-scoped Nest logger.
        LoggerModule.forRoot({ pinoHttp: { logger }, useExisting: true }),
      ],
      controllers: CONTROLLERS,
      providers: [
        { provide: CONFIG, useValue: config },
        PrismaService,
        emailProviderFactory,
        EmailService,
        {
          provide: AUTH,
          inject: [PrismaService, EmailService],
          useFactory: (p: PrismaService, email: EmailService) => createAuth(p.base, config, (message) => email.dispatch(message), logger),
        },
        SecurityEvents,
        FeatureFlagsService,
        AccountService,
        BetaService,
        MeService,
        ShopsService,
        ShopSettingsService,
        StaffService,
        InvitesService,
        TimeclockService,
        AuditService,
        CustomersService,
        DevicesService,
        TicketConfigService,
        TicketsService,
        TicketQueryService,
        SearchService,
        // Sprint 3 B: messaging/public
        RateLimitStore,
        // Queued work: BullMQ (apps/worker) or Vercel Queues; JobsService runs the Vercel consumers and cron jobs.
        jobTransportFactory,
        JobsService,
        { provide: MESSAGING_FETCH, useValue: overrides.messagingFetch ?? null },
        NotifyService,
        MessagingSettingsService,
        TicketMessagingService,
        overrides.publicTicketPort ? { provide: PublicTicketPort, useValue: overrides.publicTicketPort } : { provide: PublicTicketPort, useClass: QuotesPublicTicketPort },
        PublicService,
        WebhooksService,
        ...SPRINT3A_PROVIDERS,
        ...INVENTORY_IO_PROVIDERS,
        // Sprint 3 B implementations of phase A's seams (registered after A's defaults, so these win).
        { provide: PUBLIC_LINKS, useClass: NotificationsPublicLinks },
        { provide: CUSTOMER_MESSAGING_DATA, useClass: NotificationsCustomerMessagingData },
        { provide: QUOTE_SEND_HOOKS, useClass: NotificationsQuoteSendHooks },
        QuoteSendPreviewService,
        // Sprint 4: suppliers, purchase orders, low stock
        ...PURCHASING_PROVIDERS,
        // Sprint 4: inventory
        ...INVENTORY_PROVIDERS,
        // Sprint 5: sales settings, registers, register sessions
        ...REGISTERS_PROVIDERS,
        // Sprint 6: dashboard business / waiting for pickup / getting started
        ...DASHBOARD_S6_PROVIDERS,
        ...SALES_PROVIDERS,
        // Sprint 5: printing and receipt emails
        ...SALES_PRINT_PROVIDERS,
        ...REPORTS_PROVIDERS,
        // Sprint 6: billing access state (F20).
        BillingAccessService,
        ...billingProviders({ stripeClient: overrides.billingStripeClient }),
        // Sprint 7: imports (dry run, background runner, in-process BullMQ worker when QUEUE_TRANSPORT=bullmq)
        ...IMPORTS_PROVIDERS,
        // Order matters: AuthGuard populates req.auth, PermissionGuard reads it, ReadOnlyGuard needs the active shop.
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
        { provide: APP_GUARD, useClass: ReadOnlyGuard },
        // Sprint 7 (PB6.3): @RequireFlag routes answer 404 while the flag is off.
        { provide: APP_GUARD, useClass: FeatureFlagGuard },
      ],
      exports: [CONFIG, PrismaService, AUTH, BillingAccessService],
    };
  }
}
