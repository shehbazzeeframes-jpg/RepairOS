/**
 * Sprint 5 printing and receipt emails (story §8): print data / print log for invoices, credit notes, deposit and
 * payment receipts and register-session Z-/X-reports, and the receipt email sender. Listed here so AppModule only
 * spreads two arrays. `ReceiptEmailService` is the entry point for checkout / deposit / refund code.
 */
import type { Provider, Type } from '@nestjs/common';
import { ReceiptEmailService } from './receipt-email.service';
import { InvoicePrintController, PaymentPrintController, RefundPrintController, RegisterSessionPrintController } from './sales-print.controller';
import { SalesPrintService } from './sales-print.service';

export const SALES_PRINT_CONTROLLERS: Type[] = [InvoicePrintController, RefundPrintController, PaymentPrintController, RegisterSessionPrintController];

export const SALES_PRINT_PROVIDERS: Provider[] = [SalesPrintService, ReceiptEmailService];

export { ReceiptEmailService, type ReceiptEmailOptions, type ReceiptEmailTarget } from './receipt-email.service';
