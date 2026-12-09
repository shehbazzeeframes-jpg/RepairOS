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
import { SPRINT3A_CONTROLLERS, SPRINT3A_PROVIDERS } from './sprint3a.module';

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
  // Sprint 3 A: pricing, lines & quotes, attachments, printing
  ...SPRINT3A_CONTROLLERS,
];

@Module({})
export class AppModule {
  static forRoot(config: AppConfig, logger: PinoLogger): DynamicModule {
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
        ...SPRINT3A_PROVIDERS,
        // Order matters: AuthGuard populates req.auth, PermissionGuard reads it.
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
      exports: [CONFIG, PrismaService, AUTH],
    };
  }
}
