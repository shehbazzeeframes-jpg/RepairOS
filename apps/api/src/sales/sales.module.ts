/** Sprint 5 checkout, payments, invoices, refunds and warranty wiring (AppModule spreads these two arrays). */
import type { Provider, Type } from '@nestjs/common';
import { CheckoutService } from './checkout.service';
import { InvoicesService } from './invoices.service';
import { PaymentsService } from './payments.service';
import { InvoicesController, RefundsController, SalesController, SalesLookupsController, TicketMoneyController } from './sales.controller';
import { WarrantyService } from './warranty.service';

export const SALES_CONTROLLERS: Type[] = [SalesController, TicketMoneyController, InvoicesController, RefundsController, SalesLookupsController];

export const SALES_PROVIDERS: Provider[] = [CheckoutService, PaymentsService, InvoicesService, WarrantyService];
