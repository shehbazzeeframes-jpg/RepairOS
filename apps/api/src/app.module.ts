import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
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
import { AuthGuard, PermissionGuard } from './auth/guards';
import { CONFIG, type AppConfig } from './config';
import { DevOutboxController } from './email/dev-outbox.controller';
import { EmailService, emailProviderFactory } from './email/email.service';
import { HealthController } from './health/health.controller';
import { MeController } from './me/me.controller';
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
import { NoPhaseAPublicTicketPort, PublicTicketPort } from './notifications/public-ticket.port';
import { TicketMessagingService } from './notifications/ticket-messaging.service';
import { WebhooksService } from './notifications/webhooks.service';

/** Every controller; a test checks each route declares @Public(), @SignedIn() or @RequirePermission(). */
export const CONTROLLERS = [
  HealthController,
  MeController,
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
  // Sprint 3 B: messaging/public
  NotificationSettingsController,
  TicketMessagesController,
  MessagesController,
  PublicController,
  WebhooksController,
];

/** Test/merge seams of the Sprint 3 B module (phase A binds its quote/photo implementation here). */
export interface AppModuleOverrides {
  publicTicketPort?: PublicTicketPort;
  /** Mocked fetch for the Twilio adapters (tests never call providers). */
  messagingFetch?: typeof fetch;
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
        { provide: MESSAGING_FETCH, useValue: overrides.messagingFetch ?? null },
        NotifyService,
        MessagingSettingsService,
        TicketMessagingService,
        { provide: PublicTicketPort, useValue: overrides.publicTicketPort ?? new NoPhaseAPublicTicketPort() },
        PublicService,
        WebhooksService,
        // Order matters: AuthGuard populates req.auth, PermissionGuard reads it.
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
      exports: [CONFIG, PrismaService, AUTH],
    };
  }
}
