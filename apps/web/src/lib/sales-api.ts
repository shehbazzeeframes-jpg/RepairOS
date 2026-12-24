'use client';

/**
 * Sprint 5 API client (spec sprint5 §0.2, §22, §23). EVERY sales / register / invoice / refund / warranty / print-data
 * call the web makes lives here, so the paths are easy to reconcile with apps/api. Responses are parsed with the
 * contract schemas. Money writes take the dialog's `Idempotency-Key` (E29, D9): one key per dialog open, reused on
 * every attempt; see `lib/money-attempt.ts`.
 *
 * Paths come from the contract comments in packages/contracts/src/sales.ts and sales-print.ts. Where a contract only
 * names the request (credit-note detail, collect unpaid, cancel with deposit), the obvious REST path is used and
 * marked "(assumed)".
 */
import {
  GLOBAL_SEARCH_PATH,
  GlobalSearchResponse,
  INVENTORY_PATHS,
  InventoryProductListResponse,
  PRICING_PATHS,
  ServiceListResponse,
  CashMovementResponse,
  CheckoutResponse,
  CloseCheckResponse,
  CustomerInvoicesResponse,
  DepositResponse,
  DeviceWarrantyResponse,
  DocumentLookupResponse,
  DrawerCheckResponse,
  IDEMPOTENCY_KEY_HEADER,
  InvoiceDetail,
  InvoiceListResponse,
  InvoicePaymentResponse,
  RefundDetail,
  RefundableResponse,
  Register,
  RegisterListResponse,
  RegisterSessionDto,
  RegisterSessionListResponse,
  SalesPreviewResponse,
  SalesPrintData,
  SalesSettings,
  SendDocumentEmailResponse,
  TicketDetail,
  TicketItemsResponse,
  type AddRegisterSessionNoteInput,
  type AddWarrantyItemInput,
  type CancelDepositRefundInput,
  type CancelTicketInput,
  type CheckoutInput,
  type CloseCheckInput,
  type CloseRegisterSessionInput,
  type CreateCashMovementInput,
  type CreateRefundInput,
  type DepositRefundInput,
  type DocumentPaper,
  type OpenRegisterSessionInput,
  type SalesPreviewInput,
  type SignatureCaptureInput,
  type TakeDepositInput,
  type TakeInvoicePaymentInput,
  type CollectUnpaidInput,
  type SalesPrintLogInput,
  SalesPrintLogResponse,
  type UpdateSalesSettingsInput,
  type VoidInvoiceInput,
} from '@repairos/contracts';
import { z } from 'zod';
import { apiFetch } from './api';
import { apiPath } from './sprint3-queries';

/** Every Sprint 5 path the web calls (`:id` params filled with `apiPath`). */
export const SALES_PATHS = {
  salesSettings: '/api/shop/sales-settings',
  registers: '/api/registers',
  register: '/api/registers/:id',
  registerArchive: '/api/registers/:id/archive',
  registerRestore: '/api/registers/:id/restore',
  registerSessionsOpen: '/api/registers/:id/sessions',
  sessions: '/api/register-sessions',
  session: '/api/register-sessions/:id',
  sessionCashMovements: '/api/register-sessions/:id/cash-movements',
  sessionDrawerCheck: '/api/register-sessions/:id/drawer-check',
  sessionCloseCheck: '/api/register-sessions/:id/close/check',
  sessionClose: '/api/register-sessions/:id/close',
  sessionNotes: '/api/register-sessions/:id/notes',
  sessionPrintData: '/api/register-sessions/:id/print-data',
  preview: '/api/sales/preview',
  checkout: '/api/sales/checkout',
  invoices: '/api/invoices',
  invoice: '/api/invoices/:id',
  invoiceLookup: '/api/invoices/lookup',
  invoiceVoid: '/api/invoices/:id/void',
  invoicePayments: '/api/invoices/:id/payments',
  invoiceRefundable: '/api/invoices/:id/refundable',
  invoiceRefunds: '/api/invoices/:id/refunds',
  invoiceEmail: '/api/invoices/:id/email',
  invoicePrintData: '/api/invoices/:id/print-data',
  invoicePrintLog: '/api/invoices/:id/print-log',
  refund: '/api/refunds/:id',
  refundPrintLog: '/api/refunds/:id/print-log',
  paymentPrintLog: '/api/payments/:id/print-log',
  sessionPrintLog: '/api/register-sessions/:id/print-log',
  refundEmail: '/api/refunds/:id/email',
  refundPrintData: '/api/refunds/:id/print-data',
  paymentEmail: '/api/payments/:id/email',
  paymentPrintData: '/api/payments/:id/print-data',
  ticketDeposits: '/api/tickets/:id/deposits',
  ticketDepositRefund: '/api/tickets/:id/deposits/refund',
  /** Sprint 2 cancel, gains `depositRefund` (Idempotency-Key when sent). */
  ticketCancel: '/api/tickets/:id/cancel',
  /** Sprint 2 status change: collecting with money owed adds `unpaid` (Idempotency-Key when sent). */
  ticketStatus: '/api/tickets/:id/status',
  ticketWarrantyItem: '/api/tickets/:id/items/warranty',
  customerInvoices: '/api/customers/:id/invoices',
  deviceWarranty: '/api/devices/:id/warranty',
} as const;

const idem = (key: string) => ({ [IDEMPOTENCY_KEY_HEADER]: key });
const Accepted = z.unknown();

// ---------- Settings and registers ----------

export const getSalesSettings = () => apiFetch(SALES_PATHS.salesSettings, SalesSettings);
export const updateSalesSettings = (input: UpdateSalesSettingsInput) =>
  apiFetch(SALES_PATHS.salesSettings, SalesSettings, { method: 'PATCH', json: input });

export const listRegisters = (archived: 'active' | 'archived' | 'all' = 'all') =>
  apiFetch(apiPath(SALES_PATHS.registers, {}, { archived }), RegisterListResponse);
export const createRegister = (name: string) => apiFetch(SALES_PATHS.registers, Register, { method: 'POST', json: { name } });
export const renameRegister = (id: string, name: string) =>
  apiFetch(apiPath(SALES_PATHS.register, { id }), Register, { method: 'PATCH', json: { name } });
export const archiveRegister = (id: string) => apiFetch(apiPath(SALES_PATHS.registerArchive, { id }), Register, { method: 'POST' });
export const restoreRegister = (id: string) => apiFetch(apiPath(SALES_PATHS.registerRestore, { id }), Register, { method: 'POST' });

// ---------- Register sessions ----------

export const openRegisterSession = (registerId: string, input: OpenRegisterSessionInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.registerSessionsOpen, { id: registerId }), RegisterSessionDto, { method: 'POST', json: input, headers: idem(key) });
export const getRegisterSession = (id: string) => apiFetch(apiPath(SALES_PATHS.session, { id }), RegisterSessionDto);
export const listRegisterSessions = (search: string) => apiFetch(`${SALES_PATHS.sessions}?${search}`, RegisterSessionListResponse);
export const createCashMovement = (sessionId: string, input: CreateCashMovementInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.sessionCashMovements, { id: sessionId }), CashMovementResponse, { method: 'POST', json: input, headers: idem(key) });
export const drawerCheck = (sessionId: string, amountMinor: number) =>
  apiFetch(apiPath(SALES_PATHS.sessionDrawerCheck, { id: sessionId }), DrawerCheckResponse, { method: 'POST', json: { amountMinor } });
/** G17: no key required; the dialog's key is sent for tracing only. */
export const closeCheck = (sessionId: string, input: CloseCheckInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.sessionCloseCheck, { id: sessionId }), CloseCheckResponse, { method: 'POST', json: input, headers: idem(key) });
export const closeRegisterSession = (sessionId: string, input: CloseRegisterSessionInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.sessionClose, { id: sessionId }), RegisterSessionDto, { method: 'POST', json: input, headers: idem(key) });
export const addSessionNote = (sessionId: string, input: AddRegisterSessionNoteInput) =>
  apiFetch(apiPath(SALES_PATHS.sessionNotes, { id: sessionId }), Accepted, { method: 'POST', json: input });

// ---------- Cart, checkout, deposits, payments ----------

export const previewSale = (input: SalesPreviewInput) => apiFetch(SALES_PATHS.preview, SalesPreviewResponse, { method: 'POST', json: input });
export const checkoutSale = (input: CheckoutInput, key: string) =>
  apiFetch(SALES_PATHS.checkout, CheckoutResponse, { method: 'POST', json: input, headers: idem(key) });
export const takeDeposit = (ticketId: string, input: TakeDepositInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.ticketDeposits, { id: ticketId }), DepositResponse, { method: 'POST', json: input, headers: idem(key) });
export const takeInvoicePayment = (invoiceId: string, input: TakeInvoicePaymentInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.invoicePayments, { id: invoiceId }), InvoicePaymentResponse, { method: 'POST', json: input, headers: idem(key) });

// ---------- Invoices, voids, refunds ----------

export const listInvoices = (search: string) => apiFetch(`${SALES_PATHS.invoices}?${search}`, InvoiceListResponse);
export const getInvoice = (id: string) => apiFetch(apiPath(SALES_PATHS.invoice, { id }), InvoiceDetail);
/** Exact invoice / credit-note number; null on 404. */
export async function lookupDocument(number: string): Promise<DocumentLookupResponse | null> {
  try {
    return await apiFetch(apiPath(SALES_PATHS.invoiceLookup, {}, { number }), DocumentLookupResponse);
  } catch {
    return null;
  }
}
export const voidInvoice = (id: string, input: VoidInvoiceInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.invoiceVoid, { id }), InvoiceDetail, { method: 'POST', json: input, headers: idem(key) });
export const getRefundable = (id: string) => apiFetch(apiPath(SALES_PATHS.invoiceRefundable, { id }), RefundableResponse);
export const createRefund = (invoiceId: string, input: CreateRefundInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.invoiceRefunds, { id: invoiceId }), RefundDetail, { method: 'POST', json: input, headers: idem(key) });
export const getRefund = (id: string) => apiFetch(apiPath(SALES_PATHS.refund, { id }), RefundDetail);
export const refundDeposit = (ticketId: string, input: DepositRefundInput, key: string) =>
  apiFetch(apiPath(SALES_PATHS.ticketDepositRefund, { id: ticketId }), RefundDetail, { method: 'POST', json: input, headers: idem(key) });

/** Cancel a ticket that holds deposits (§8.5): the Sprint 2 body plus `depositRefund` (scope `ticket.cancel_deposit`). */
export const cancelTicketWithDeposit = (ticketId: string, input: CancelTicketInput & { depositRefund?: CancelDepositRefundInput }, key: string) =>
  apiFetch(apiPath(SALES_PATHS.ticketCancel, { id: ticketId }), TicketDetail, { method: 'POST', json: input, headers: idem(key) });

/**
 * Collect with a balance left unpaid (§8.4, E26, `pos.allow_unpaid`; scope `ticket.collect_unpaid`): the ticket status
 * change to COLLECTED with `unpaid` (+ `sessionId` when no invoice exists yet) and the pickup signature when captured.
 */
export const collectUnpaid = (
  ticketId: string,
  input: { statusId: string; unpaid: CollectUnpaidInput; pickupSignature?: SignatureCaptureInput },
  key: string,
) => apiFetch(apiPath(SALES_PATHS.ticketStatus, { id: ticketId }), TicketDetail, { method: 'POST', json: input, headers: idem(key) });

/**
 * Plain Collect with the pickup signature (Sprint 3 SG2) after a sale: checkout's `collect.signatureAttachmentId`
 * needs an existing SIGNATURE attachment, and the only way to capture a PICKUP signature is this status change.
 */
export const collectWithSignature = (ticketId: string, statusId: string, pickupSignature?: SignatureCaptureInput) =>
  apiFetch(apiPath(SALES_PATHS.ticketStatus, { id: ticketId }), TicketDetail, {
    method: 'POST',
    json: { statusId, ...(pickupSignature ? { pickupSignature } : {}) },
  });

// ---------- Emails ----------

export type EmailDocument = 'invoice' | 'refund' | 'payment';
const EMAIL_PATH: Record<EmailDocument, string> = { invoice: SALES_PATHS.invoiceEmail, refund: SALES_PATHS.refundEmail, payment: SALES_PATHS.paymentEmail };
export const emailDocument = (doc: EmailDocument, id: string, to: string | null) =>
  apiFetch(apiPath(EMAIL_PATH[doc], { id }), SendDocumentEmailResponse, { method: 'POST', json: { to } });

// ---------- Customers, devices, warranty ----------

export const getCustomerInvoices = (customerId: string, cursor?: string | null) =>
  apiFetch(apiPath(SALES_PATHS.customerInvoices, { id: customerId }, { cursor: cursor ?? undefined }), CustomerInvoicesResponse);
export const getDeviceWarranty = (deviceId: string) => apiFetch(apiPath(SALES_PATHS.deviceWarranty, { id: deviceId }), DeviceWarrantyResponse);
export const addWarrantyItem = (ticketId: string, input: AddWarrantyItemInput) =>
  apiFetch(apiPath(SALES_PATHS.ticketWarrantyItem, { id: ticketId }), TicketItemsResponse, { method: 'POST', json: input });

// ---------- Print data ----------

export type SalesPrintKind = 'invoice' | 'credit_note' | 'payment' | 'register_session';
const PRINT_PATH: Record<SalesPrintKind, string> = {
  invoice: SALES_PATHS.invoicePrintData,
  credit_note: SALES_PATHS.refundPrintData,
  payment: SALES_PATHS.paymentPrintData,
  register_session: SALES_PATHS.sessionPrintData,
};
export const getSalesPrintData = (kind: SalesPrintKind, id: string, opts: { paper?: DocumentPaper; live?: boolean } = {}) =>
  apiFetch(apiPath(PRINT_PATH[kind], { id }, { paper: opts.paper, live: opts.live ? '1' : undefined }), SalesPrintData);
const PRINT_LOG_PATH: Record<SalesPrintKind, string> = {
  invoice: SALES_PATHS.invoicePrintLog,
  credit_note: SALES_PATHS.refundPrintLog,
  payment: SALES_PATHS.paymentPrintLog,
  register_session: SALES_PATHS.sessionPrintLog,
};
/** E30: records one print when the print view opens; later print-data answers `copy: true` ("COPY" on reprints). */
export const logSalesPrint = (kind: SalesPrintKind, id: string, input: SalesPrintLogInput) =>
  apiFetch(apiPath(PRINT_LOG_PATH[kind], { id }), SalesPrintLogResponse, { method: 'POST', json: input });

// ---------- POS reads (other modules' endpoints the sale screen uses) ----------

/** Scan on the POS: the global search's exact match (ticket / invoice / credit note). null on failure. */
export const scanSearch = (code: string) =>
  apiFetch(`${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent(code)}&limit=5`, GlobalSearchResponse).catch(() => null);
/** POS item picker: products and services matching `q` (empty lists on failure). */
export const searchSaleItems = (q: string) =>
  Promise.all([
    apiFetch(apiPath(INVENTORY_PATHS.products, {}, { q, limit: 6 }), InventoryProductListResponse).catch(() => ({ items: [] as InventoryProductListResponse['items'] })),
    apiFetch(apiPath(PRICING_PATHS.services, {}, { q, limit: 4 }), ServiceListResponse).catch(() => ({ items: [] as ServiceListResponse['items'] })),
  ]);
