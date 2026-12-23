/**
 * Sprint 3 phase A wiring (pricing, ticket lines & quotes, attachments & signatures, printing, customer files),
 * listed here so AppModule only spreads two arrays (the messaging side, phase B, keeps its own list).
 *
 * Seams phase B overrides by providing the same token: `PUBLIC_LINKS` (public status link for the receipt QR code
 * and the quote approval URL) and `CUSTOMER_MESSAGING_DATA` (messages in the export ZIP and erase-dialog counts).
 */
import type { Provider, Type } from '@nestjs/common';
import { AttachmentsService } from './attachments/attachments.service';
import { StagedUploadsController, TicketAttachmentsController } from './attachments/attachments.controller';
import { ServicesController } from './catalog/catalog.controller';
import { CatalogService } from './catalog/catalog.service';
import { PriceListCsvService } from './catalog/price-list-csv.service';
import { CUSTOMER_MESSAGING_DATA, CustomerFilesService, NoCustomerMessagingData } from './customers/customer-files.service';
import { LocalFilesController } from './files/local-files.controller';
import { RedisService } from './files/redis.service';
import { UploadLimiter } from './files/upload-limits';
import { FileStorageService } from './files/storage.service';
import { PrintSettingsController, TicketPrintController } from './print/print.controller';
import { PrintService } from './print/print.service';
import { NoPublicLinks, PUBLIC_LINKS } from './quotes/public-links';
import { QuoteSettingsController, TicketQuoteController } from './quotes/quotes.controller';
import { QuotesService } from './quotes/quotes.service';

export const SPRINT3A_CONTROLLERS: Type[] = [
  ServicesController,
  // Sprint 4: /api/products moved to inventory/products.controller.ts (InventoryProductsController).
  TicketQuoteController,
  QuoteSettingsController,
  TicketAttachmentsController,
  StagedUploadsController,
  TicketPrintController,
  PrintSettingsController,
  LocalFilesController,
];

export const SPRINT3A_PROVIDERS: Provider[] = [
  FileStorageService,
  RedisService,
  UploadLimiter,
  CatalogService,
  PriceListCsvService,
  AttachmentsService,
  QuotesService,
  PrintService,
  CustomerFilesService,
  { provide: PUBLIC_LINKS, useClass: NoPublicLinks },
  { provide: CUSTOMER_MESSAGING_DATA, useClass: NoCustomerMessagingData },
];
