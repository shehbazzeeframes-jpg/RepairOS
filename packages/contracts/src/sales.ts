import { z } from 'zod';
import { SignatureCaptureInput } from './attachments';
import { CursorQuery, EmailAddress, IdParam, IsoDateTime, LocalDate, PageSizeQuery, RecordVersion, SearchText, UserRef } from './common';
import { CountryCode, CurrencyCode } from './markets';
import { MessageStatus } from './messaging';
import { PartChargeMode } from './pricing';
import { TaxClass, TaxRowSchema } from './tax-engine';
import { DiscountInput, PriceChangeReason, PriceChangeReasonInput, PriceOverrideInput, SignatureMode } from './ticket-items';
import {
  CashMovementKind,
  InvoiceStatus,
  MAX_TENDER_MINOR,
  MAX_WARRANTY_DAYS,
  PaymentKind,
  PaymentMethod,
  TicketPaymentState,
  VoidNotAllowedReason,
  WarrantyStatus,
  ZReportSummary,
} from './sales-helpers';

/**
 * Sprint 5 — POS & money: request/response contracts (story docs/stories/sprint5-pos-and-money.md, screen spec
 * docs/screens/sprint5.md §22 contract asks 1–16, ruling R8). Pure helpers live in `sales-helpers.ts`.
 *
 * Conventions:
 * - Every money write takes an `Idempotency-Key` header (`IDEMPOTENCY_KEY_HEADER`, UUID). Missing →
 *   400 IDEMPOTENCY_KEY_REQUIRED; the same key with another body → 422 IDEMPOTENCY_KEY_REUSED; a repeat returns the
 *   first response (status and body). Stored per `SalesIdempotencyScope` for 7 days (R1).
 * - `createdByName` is the user's FIRST name (G23), for receipts and lists.
 * - Tender details (method label, last 4, reference, tendered/change) are stripped for users without `pos.sell`
 *   (technicians see amounts only, story §0).
 * - Expected cash is sent only to `reports.view`; others get `exceedsExpectedCash` booleans (E11, G5, R8).
 */

// ---------- Shared constants and enums ----------

/** Money-write idempotency keys are client UUIDs (`crypto.randomUUID()`), sent in `IDEMPOTENCY_KEY_HEADER`. */
export const SalesIdempotencyKey = z.string().uuid();

/** Scopes of `sales_idempotency_keys` (R1). One key is unique per (shop, scope). */
export const SALES_IDEMPOTENCY_SCOPES = [
  'register.open',
  'register.cash_movement',
  'register.close',
  'sales.checkout',
  'sales.deposit',
  'sales.payment',
  'sales.void',
  'sales.refund',
  'sales.deposit_refund',
  'ticket.cancel_deposit',
  'ticket.collect_unpaid',
] as const;
export const SalesIdempotencyScope = z.enum(SALES_IDEMPOTENCY_SCOPES);
export type SalesIdempotencyScope = z.infer<typeof SalesIdempotencyScope>;

export const PAYMENT_KIND_LABELS: Record<PaymentKind, string> = {
  SALE: 'Payment',
  DEPOSIT: 'Deposit',
  DEPOSIT_RETURN: 'Deposit returned',
  REFUND: 'Refund',
};
export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = { CASH: 'Cash', CARD: 'Card', OTHER: 'Other' };

/** RG2.1 reasons; PAY_IN and PAY_OUT each have their own list (`CASH_MOVEMENT_REASONS_BY_KIND`). */
export const CashMovementReason = z.enum([
  'CHANGE_FROM_BANK',
  'FLOAT_TOP_UP',
  'BANK_DEPOSIT',
  'SUPPLIER_PAID',
  'SHOP_EXPENSE',
  'OWNER_WITHDRAWAL',
  'OTHER',
]);
export type CashMovementReason = z.infer<typeof CashMovementReason>;
export const CASH_MOVEMENT_REASON_LABELS: Record<CashMovementReason, string> = {
  CHANGE_FROM_BANK: 'Change from bank',
  FLOAT_TOP_UP: 'Float top-up',
  BANK_DEPOSIT: 'Bank deposit',
  SUPPLIER_PAID: 'Supplier paid in cash',
  SHOP_EXPENSE: 'Shop expense',
  OWNER_WITHDRAWAL: 'Owner withdrawal',
  OTHER: 'Other',
};
export const CASH_MOVEMENT_REASONS_BY_KIND: Record<CashMovementKind, readonly CashMovementReason[]> = {
  PAY_IN: ['CHANGE_FROM_BANK', 'FLOAT_TOP_UP', 'OTHER'],
  PAY_OUT: ['BANK_DEPOSIT', 'SUPPLIER_PAID', 'SHOP_EXPENSE', 'OWNER_WITHDRAWAL', 'OTHER'],
};

/** RF1.4 */
export const RefundReason = z.enum(['FAULTY', 'CHANGED_MIND', 'NOT_AS_DESCRIBED', 'REPAIR_NOT_SATISFACTORY', 'PRICE_ADJUSTMENT', 'OTHER']);
export type RefundReason = z.infer<typeof RefundReason>;
export const REFUND_REASON_LABELS: Record<RefundReason, string> = {
  FAULTY: 'Faulty',
  CHANGED_MIND: 'Changed mind',
  NOT_AS_DESCRIBED: 'Not as described',
  REPAIR_NOT_SATISFACTORY: 'Repair not satisfactory',
  PRICE_ADJUSTMENT: 'Price adjustment',
  OTHER: 'Other',
};

/** VR1.2 */
export const VoidReason = z.enum(['WRONG_ITEMS', 'WRONG_PRICE', 'WRONG_CUSTOMER', 'CARD_DECLINED', 'CUSTOMER_CHANGED_MIND', 'OTHER']);
export type VoidReason = z.infer<typeof VoidReason>;
export const VOID_REASON_LABELS: Record<VoidReason, string> = {
  WRONG_ITEMS: 'Wrong items',
  WRONG_PRICE: 'Wrong price',
  WRONG_CUSTOMER: 'Wrong customer',
  CARD_DECLINED: 'Card declined',
  CUSTOMER_CHANGED_MIND: 'Customer changed their mind',
  OTHER: 'Other',
};
/** §10.3 copy for a disabled Void, by `VoidNotAllowedReason` (`{creator}` = the creator's first name). */
export const VOID_NOT_ALLOWED_LABELS: Record<VoidNotAllowedReason, string> = {
  session_closed: 'The register session has closed. Refund instead.',
  has_refunds: 'This invoice has a refund. Refund the rest instead.',
  too_late: 'More than 10 minutes old. Ask a manager.',
  not_creator: 'Only {creator} or a manager can void this.',
  already_void: 'This invoice is void.',
};

/** PY3.1 / §5.4.3 */
export const UnpaidReason = z.enum(['BUSINESS_ACCOUNT', 'PAY_NEXT_VISIT', 'PAYMENT_LINK_SENT', 'OTHER']);
export type UnpaidReason = z.infer<typeof UnpaidReason>;
export const UNPAID_REASON_LABELS: Record<UnpaidReason, string> = {
  BUSINESS_ACCOUNT: 'Business account',
  PAY_NEXT_VISIT: 'Pay on next visit',
  PAYMENT_LINK_SENT: 'Payment link sent',
  OTHER: 'Other',
};

export const RefundKind = z.enum(['INVOICE', 'DEPOSIT']);
export type RefundKind = z.infer<typeof RefundKind>;
export const InvoiceLineKind = z.enum(['SERVICE', 'PART', 'ACCESSORY', 'CUSTOM']);
export type InvoiceLineKind = z.infer<typeof InvoiceLineKind>;
export const RegisterSessionStatus = z.enum(['OPEN', 'CLOSED']);
export type RegisterSessionStatus = z.infer<typeof RegisterSessionStatus>;
/** ST1.1 "After checkout, print". */
export const AfterCheckoutPrint = z.enum(['NONE', 'THERMAL_80', 'FULL_PAGE']);
export type AfterCheckoutPrint = z.infer<typeof AfterCheckoutPrint>;

/** §4.5 `DenominationCounter` values in minor units, notes then coins, largest first (G26). */
export const CASH_DENOMINATIONS: Record<CurrencyCode, { notes: readonly number[]; coins: readonly number[] }> = {
  USD: { notes: [10_000, 5_000, 2_000, 1_000, 500, 200, 100], coins: [25, 10, 5, 1] },
  GBP: { notes: [5_000, 2_000, 1_000, 500], coins: [200, 100, 50, 20, 10, 5, 2, 1] },
  PKR: { notes: [500_000, 100_000, 50_000, 10_000, 5_000, 2_000, 1_000], coins: [1_000, 500, 200, 100] },
};
/** §6.2 common notes offered as quick cash amounts (only those larger than the amount due are shown). */
export const QUICK_CASH_AMOUNTS: Record<CurrencyCode, readonly number[]> = {
  USD: [2_000, 5_000, 10_000],
  GBP: [1_000, 2_000, 5_000],
  PKR: [50_000, 100_000, 500_000],
};

/**
 * §6.2 quick amounts for a cash due: Exact, the next whole note (the smallest note ≥ due, else due rounded up to the
 * largest note), then the common notes larger than the due. Deduplicated, ascending after Exact.
 */
export function quickCashAmounts(dueMinor: number, currency: CurrencyCode): number[] {
  if (dueMinor <= 0) return [];
  const notes = [...CASH_DENOMINATIONS[currency].notes].sort((a, b) => a - b);
  const largest = notes[notes.length - 1]!;
  const smallest = notes[0]!;
  const nextWhole = Math.ceil(dueMinor / smallest) * smallest;
  const nextNote = notes.find((n) => n >= dueMinor) ?? Math.ceil(dueMinor / largest) * largest;
  const out = [dueMinor, nextWhole, nextNote, ...QUICK_CASH_AMOUNTS[currency].filter((n) => n > dueMinor)];
  return [dueMinor, ...[...new Set(out.slice(1))].filter((n) => n > dueMinor).sort((a, b) => a - b)];
}

/** CO4.4 / PR1.2: label for the buyer's tax ID field and print row, by shop country. */
export const BUYER_TAX_ID_LABELS: Record<CountryCode, string> = {
  US: 'Buyer EIN',
  GB: 'Buyer VAT number',
  PK: 'Buyer NTN / CNIC',
};

/** ST1 limits. */
export const MAX_OTHER_PAYMENT_METHODS = 8;
export const MAX_ACTIVE_REGISTERS = 3;
export const MAX_SALE_LINES = 100;
export const MAX_TICKETS_PER_SALE = 5;
export const MAX_COUNT_ATTEMPTS = 20;
export const MAX_FLOAT_MINOR = 100_000 * 100;
export const MAX_COUNTED_CASH_MINOR = 1_000_000 * 100;

const MinorPositive = z.number().int().min(1).max(MAX_TENDER_MINOR);
const MinorNonNeg = z.number().int().min(0);
const Note3to200 = z.string().trim().min(3, 'Use at least 3 characters').max(200, 'Use 200 characters or fewer');
const Note3to300 = z.string().trim().min(3, 'Use at least 3 characters').max(300, 'Use 300 characters or fewer');
const optionalNote = (max: number) => z.string().trim().max(max, `Use ${max} characters or fewer`).nullish().transform((v) => v || null);
const FirstName = z.string();
/** Masked email for lists ("j•••@gmail.com"). */
const MaskedEmail = z.string();

// ---------- Sales settings (ST1) ----------

export const DocumentPrefix = z
  .string()
  .trim()
  .max(6, 'Use 6 characters or fewer')
  .regex(/^[A-Z0-9-]*$/, 'Use capital letters, numbers and -');

export const OtherPaymentMethod = z.object({
  /** Stable id (never reused); old payments keep their `methodLabel` snapshot. */
  id: z.string(),
  label: z.string(),
  active: z.boolean(),
  /** G27: payments recorded with it. A used method can only be switched off, never removed. */
  usedCount: z.number().int().min(0),
  /**
   * Sprint 7 (IM4.8): set on system methods. `PAID_BEFORE_REPAIROS` = "Paid before RepairOS", created by the first
   * ticket import with deposits: can be switched off, not renamed or removed. Absent on shop-made methods.
   */
  systemKey: z.literal('PAID_BEFORE_REPAIROS').optional(),
});
export type OtherPaymentMethod = z.infer<typeof OtherPaymentMethod>;

/**
 * GET /api/shop/sales-settings · `pos.sell` → 200 `SalesSettings` (the POS needs methods, rounding, print defaults).
 * Created by the migration and on shop creation with market defaults.
 */
export const SalesSettings = z.object({
  invoicePrefix: z.string(),
  nextInvoiceNumber: z.number().int().min(1),
  creditNotePrefix: z.string(),
  nextCreditNoteNumber: z.number().int().min(1),
  otherPaymentMethods: z.array(OtherPaymentMethod).max(MAX_OTHER_PAYMENT_METHODS),
  /** null = no cash rounding; one of `CASH_ROUNDING_UNITS[currency]`. */
  cashRoundingUnitMinor: z.number().int().nullable(),
  defaultOpeningFloatMinor: MinorNonNeg,
  cashVarianceNoteThresholdMinor: MinorNonNeg,
  emailReceiptByDefault: z.boolean(),
  afterCheckoutPrint: AfterCheckoutPrint,
  refundPolicyText: z.string().nullable(),
  defaultProductWarrantyDays: z.number().int().min(0).max(MAX_WARRANTY_DAYS),
  currency: CurrencyCode,
  version: RecordVersion,
  updatedAt: IsoDateTime,
});
export type SalesSettings = z.infer<typeof SalesSettings>;

/**
 * PATCH /api/shop/sales-settings · `settings.manage` → 200 `SalesSettings`. Partial; `version` required.
 * - `nextInvoiceNumber` / `nextCreditNoteNumber` can only be raised (400 INVOICE_NUMBER_TOO_LOW `{ min }`).
 * - `otherPaymentMethods` is the full list: entries with an `id` update (label/active), entries without one are new.
 *   An omitted id is removed — refused for a used method (409 PAYMENT_METHOD_IN_USE). Labels unique case-insensitively
 *   (409 PAYMENT_METHOD_DUPLICATE), "Cash"/"Card" reserved (same code).
 * - `cashRoundingUnitMinor` must be null or in `CASH_ROUNDING_UNITS[currency]` (400 VALIDATION_FAILED).
 * - PKR amounts are whole rupees. Audit `shop.sales_settings_updated` (field names and number values only).
 * Errors: 400 VALIDATION_FAILED, 400 INVOICE_NUMBER_TOO_LOW, 409 PAYMENT_METHOD_DUPLICATE, 409 PAYMENT_METHOD_IN_USE,
 * 409 STALE_RECORD.
 */
export const UpdateSalesSettingsInput = z
  .object({
    version: RecordVersion,
    invoicePrefix: DocumentPrefix.optional(),
    nextInvoiceNumber: z.number().int().min(1).max(999_999_999).optional(),
    creditNotePrefix: DocumentPrefix.optional(),
    nextCreditNoteNumber: z.number().int().min(1).max(999_999_999).optional(),
    otherPaymentMethods: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64).optional(),
            label: z.string().trim().min(1, 'Enter a name').max(30, 'Use 30 characters or fewer'),
            active: z.boolean().default(true),
          })
          .strict(),
      )
      .max(MAX_OTHER_PAYMENT_METHODS, `Up to ${MAX_OTHER_PAYMENT_METHODS} methods`)
      .optional(),
    cashRoundingUnitMinor: z.number().int().min(1).nullable().optional(),
    defaultOpeningFloatMinor: z.number().int().min(0).max(MAX_FLOAT_MINOR).optional(),
    cashVarianceNoteThresholdMinor: z.number().int().min(0).max(MAX_FLOAT_MINOR).optional(),
    emailReceiptByDefault: z.boolean().optional(),
    afterCheckoutPrint: AfterCheckoutPrint.optional(),
    refundPolicyText: optionalNote(500).optional(),
    defaultProductWarrantyDays: z.number().int().min(0).max(MAX_WARRANTY_DAYS).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const labels = (v.otherPaymentMethods ?? []).map((m) => m.label.toLowerCase());
    labels.forEach((l, i) => {
      if (labels.indexOf(l) !== i || l === 'cash' || l === 'card') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['otherPaymentMethods', i, 'label'], message: 'You already have a method with this name' });
      }
    });
  });
export type UpdateSalesSettingsInput = z.input<typeof UpdateSalesSettingsInput>;

// ---------- Registers (ST2) ----------

export const RegisterName = z.string().trim().min(1, 'Enter a name').max(40, 'Use 40 characters or fewer');

export const RegisterSessionRef = z.object({
  id: z.string(),
  number: z.number().int().min(1),
  openedAt: IsoDateTime,
  openedByName: FirstName,
  /** `SESSION_OPEN_WARNING_HOURS` passed (G: "Open since yesterday 09:02" in warning colour). */
  isStale: z.boolean(),
});
export type RegisterSessionRef = z.infer<typeof RegisterSessionRef>;

/** Contract ask 1. */
export const Register = z.object({
  id: z.string(),
  name: z.string(),
  locationId: z.string(),
  archivedAt: IsoDateTime.nullable(),
  openSession: RegisterSessionRef.nullable(),
  lastClosedSession: z
    .object({ id: z.string(), number: z.number().int(), closedAt: IsoDateTime, closedByName: FirstName, leftInDrawerMinor: MinorNonNeg })
    .nullable(),
  createdAt: IsoDateTime,
});
export type Register = z.infer<typeof Register>;

/**
 * GET /api/registers?archived=active|archived|all · `pos.sell` → 200 `{ items: Register[] }` (active first, by name).
 * POST /api/registers `{ name }` · `settings.manage` → 201 `Register` (409 REGISTER_LIMIT at 3 active,
 * 409 REGISTER_NAME_TAKEN). PATCH /api/registers/:id `{ name }` → 200. POST /api/registers/:id/archive (409
 * REGISTER_HAS_OPEN_SESSION) / restore (409 REGISTER_LIMIT, REGISTER_NAME_TAKEN) → 200. Audits `register.*`.
 */
export const RegisterListQuery = z.object({ archived: z.enum(['active', 'archived', 'all']).default('active') });
export const RegisterListResponse = z.object({ items: z.array(Register) });
export type RegisterListResponse = z.infer<typeof RegisterListResponse>;
export const CreateRegisterInput = z.object({ name: RegisterName }).strict();
export type CreateRegisterInput = z.infer<typeof CreateRegisterInput>;
export const UpdateRegisterInput = z.object({ name: RegisterName }).strict();
export type UpdateRegisterInput = z.infer<typeof UpdateRegisterInput>;

/** Browser storage key of "this computer's register" (E9). */
export function registerChoiceKey(shopId: string): string {
  return `repairos.register.${shopId}`;
}

// ---------- Register sessions (RG1–RG5) ----------

/** Denomination counts as entered: `{ valueMinor: count }` (keys are `CASH_DENOMINATIONS` values as strings). */
export const DenominationCounts = z.record(z.string().regex(/^\d{1,9}$/), z.number().int().min(0).max(9_999));
export type DenominationCounts = z.infer<typeof DenominationCounts>;

/**
 * POST /api/registers/:id/sessions (Idempotency-Key, scope `register.open`) · `register.operate` → 201
 * `RegisterSessionDto`. Errors: 409 REGISTER_SESSION_OPEN `{ sessionId, openedAt, openedByName }`,
 * 409 REGISTER_ARCHIVED, 400 VALIDATION_FAILED (PKR whole rupees; 0–100,000 major).
 */
export const OpenRegisterSessionInput = z
  .object({ openingFloatMinor: z.number().int().min(0).max(MAX_FLOAT_MINOR), denominations: DenominationCounts.optional() })
  .strict();
export type OpenRegisterSessionInput = z.infer<typeof OpenRegisterSessionInput>;

export const CashMovementDto = z.object({
  id: z.string(),
  kind: CashMovementKind,
  amountMinor: z.number().int().min(1),
  reason: CashMovementReason,
  note: z.string().nullable(),
  createdByName: FirstName,
  createdAt: IsoDateTime,
});
export type CashMovementDto = z.infer<typeof CashMovementDto>;

/**
 * POST /api/register-sessions/:id/cash-movements (Idempotency-Key, `register.cash_movement`) · `register.operate` →
 * 201 `CashMovementResponse`. Note required for OTHER. `reason` must be valid for `kind`
 * (`CASH_MOVEMENT_REASONS_BY_KIND`). Errors: 409 REGISTER_SESSION_CLOSED, 400 VALIDATION_FAILED.
 */
export const CreateCashMovementInput = z
  .object({
    kind: CashMovementKind,
    amountMinor: z.number().int().min(1, 'Enter an amount').max(MAX_COUNTED_CASH_MINOR),
    reason: CashMovementReason,
    note: z.string().trim().max(200, 'Use 200 characters or fewer').nullish().transform((v) => v || null),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (!CASH_MOVEMENT_REASONS_BY_KIND[v.kind].includes(v.reason)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['reason'], message: 'Choose a reason' });
    if (v.note !== null && v.note.length < 3) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'Use at least 3 characters' });
    if (v.reason === 'OTHER' && !v.note) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['note'], message: 'Add a short note' });
  });
export type CreateCashMovementInput = z.input<typeof CreateCashMovementInput>;
/** `exceedsExpectedCash` for pay-outs (RG2.3, G5); `expectedCashMinor` only for `reports.view`. */
export const CashMovementResponse = z.object({
  movement: CashMovementDto,
  exceedsExpectedCash: z.boolean(),
  expectedCashMinor: z.number().int().optional(),
});
export type CashMovementResponse = z.infer<typeof CashMovementResponse>;

/**
 * POST /api/register-sessions/:id/drawer-check `{ amountMinor }` · `register.operate` → 200 `DrawerCheckResponse`.
 * Read-only check before a pay-out or cash refund (G5): would taking `amountMinor` out exceed expected cash?
 */
export const DrawerCheckInput = z.object({ amountMinor: z.number().int().min(1).max(MAX_TENDER_MINOR) }).strict();
export const DrawerCheckResponse = z.object({ exceedsExpectedCash: z.boolean(), expectedCashMinor: z.number().int().optional() });
export type DrawerCheckResponse = z.infer<typeof DrawerCheckResponse>;

/** Per method activity block (FD "My activity", contract ask 9). */
export const MethodActivity = z.object({ method: PaymentMethod, otherMethodId: z.string().nullable(), label: z.string(), count: z.number().int(), netMinor: z.number().int() });
export type MethodActivity = z.infer<typeof MethodActivity>;

const sessionBase = {
  id: z.string(),
  register: z.object({ id: z.string(), name: z.string(), archived: z.boolean() }),
  number: z.number().int().min(1),
  status: RegisterSessionStatus,
  openedBy: UserRef,
  openedByName: FirstName,
  openedAt: IsoDateTime,
  isStale: z.boolean(),
  closedBy: UserRef.nullable(),
  closedByName: FirstName.nullable(),
  closedAt: IsoDateTime.nullable(),
  businessDateOpened: LocalDate,
  /** Payments and cash movements taken by the caller in this session (G4). */
  myActivity: z.object({ count: z.number().int().min(0), byMethod: z.array(MethodActivity) }),
  version: RecordVersion,
};

/**
 * GET /api/register-sessions/:id · `register.operate` → 200 `RegisterSessionDto` (contract ask 9):
 * - `view: 'full'` for `reports.view`: float, expected cash, the live X-report (OPEN) or the stored Z-report (CLOSED),
 *   counted/over-short, notes and count attempts.
 * - `view: 'operator'` otherwise: no float variance, no expected cash, no X-report; a CLOSED session the caller closed
 *   carries its `zReport` (RG3.6, the closer may print it).
 */
export const RegisterSessionFull = z.object({
  ...sessionBase,
  view: z.literal('full'),
  openingFloatMinor: MinorNonNeg,
  openingVarianceMinor: z.number().int().nullable(),
  openingDenominations: DenominationCounts.nullable(),
  expectedCashMinor: z.number().int(),
  countedCashMinor: z.number().int().nullable(),
  overShortMinor: z.number().int().nullable(),
  cardTerminalTotalMinor: z.number().int().nullable(),
  leftInDrawerMinor: z.number().int().nullable(),
  closingDenominations: DenominationCounts.nullable(),
  closeNote: z.string().nullable(),
  countAttempts: z.array(z.object({ countedMinor: z.number().int(), at: IsoDateTime, byName: FirstName })),
  /** Live X-report for OPEN, stored Z-report for CLOSED. */
  report: ZReportSummary,
  cashMovements: z.array(CashMovementDto),
  notes: z.array(z.object({ id: z.string(), body: z.string(), createdByName: FirstName, createdAt: IsoDateTime })),
  varianceNeedsNote: z.boolean().nullable(),
  cashVarianceNoteThresholdMinor: MinorNonNeg,
});
export const RegisterSessionOperator = z.object({
  ...sessionBase,
  view: z.literal('operator'),
  /** Only for a CLOSED session that the caller closed. */
  zReport: ZReportSummary.nullable(),
});
export const RegisterSessionDto = z.discriminatedUnion('view', [RegisterSessionFull, RegisterSessionOperator]);
export type RegisterSessionDto = z.infer<typeof RegisterSessionDto>;

/**
 * POST /api/register-sessions/:id/close/check `{ countedCashMinor, cardTerminalTotalMinor? }` · `register.operate` →
 * 200 `CloseCheckResponse`. Appends a count attempt (max 20, then 409 VALIDATION_FAILED); no Idempotency-Key (G17).
 * This is where front desk first sees expected cash (after counting, E11).
 */
export const CloseCheckInput = z
  .object({
    countedCashMinor: z.number().int().min(0).max(MAX_COUNTED_CASH_MINOR),
    cardTerminalTotalMinor: z.number().int().min(0).max(MAX_TENDER_MINOR).nullish(),
  })
  .strict();
export type CloseCheckInput = z.infer<typeof CloseCheckInput>;
export const CloseCheckResponse = z.object({
  expectedCashMinor: z.number().int(),
  countedCashMinor: z.number().int(),
  overShortMinor: z.number().int(),
  noteRequired: z.boolean(),
  thresholdMinor: MinorNonNeg,
  card: z.object({ recordedMinor: z.number().int(), terminalTotalMinor: z.number().int().nullable(), differenceMinor: z.number().int().nullable() }),
  attempts: z.number().int().min(1),
  defaultLeftInDrawerMinor: MinorNonNeg,
});
export type CloseCheckResponse = z.infer<typeof CloseCheckResponse>;

/**
 * POST /api/register-sessions/:id/close (Idempotency-Key, `register.close`) · `register.operate` → 200
 * `RegisterSessionDto` (the closer gets the Z-report). Errors: 400 CASH_VARIANCE_NOTE_REQUIRED, 409
 * REGISTER_SESSION_CLOSED, 400 VALIDATION_FAILED (`leftInDrawerMinor` > counted).
 */
export const CloseRegisterSessionInput = z
  .object({
    countedCashMinor: z.number().int().min(0).max(MAX_COUNTED_CASH_MINOR),
    denominations: DenominationCounts.optional(),
    cardTerminalTotalMinor: z.number().int().min(0).max(MAX_TENDER_MINOR).nullish(),
    leftInDrawerMinor: z.number().int().min(0).max(MAX_COUNTED_CASH_MINOR),
    note: Note3to300.nullish(),
  })
  .strict()
  .refine((v) => v.leftInDrawerMinor <= v.countedCashMinor, { path: ['leftInDrawerMinor'], message: "Can't be more than the counted cash" });
export type CloseRegisterSessionInput = z.infer<typeof CloseRegisterSessionInput>;

/** POST /api/register-sessions/:id/notes `{ body }` · `reports.view` → 201. Audit `register_session.note_added`. */
export const AddRegisterSessionNoteInput = z.object({ body: Note3to300 }).strict();
export type AddRegisterSessionNoteInput = z.infer<typeof AddRegisterSessionNoteInput>;

/** GET /api/register-sessions?registerId&from&to&mine&cursor&limit · `reports.view` (or `mine=true` with `register.operate`). */
export const RegisterSessionListQuery = z.object({
  registerId: IdParam.optional(),
  from: LocalDate.optional(),
  to: LocalDate.optional(),
  /** "Sessions I closed" for front desk (last 10). */
  mine: z.enum(['true', 'false']).optional(),
  cursor: CursorQuery,
  limit: PageSizeQuery,
});
export type RegisterSessionListQuery = z.infer<typeof RegisterSessionListQuery>;
export const RegisterSessionListItem = z.object({
  id: z.string(),
  register: z.object({ id: z.string(), name: z.string(), archived: z.boolean() }),
  number: z.number().int(),
  status: RegisterSessionStatus,
  openedAt: IsoDateTime,
  openedByName: FirstName,
  closedAt: IsoDateTime.nullable(),
  closedByName: FirstName.nullable(),
  /** Omitted for `mine=true` callers without `reports.view`. */
  expectedCashMinor: z.number().int().nullable().optional(),
  countedCashMinor: z.number().int().nullable(),
  overShortMinor: z.number().int().nullable().optional(),
  beyondThreshold: z.boolean().optional(),
  closeNote: z.string().nullable().optional(),
  noteCount: z.number().int().min(0),
});
export const RegisterSessionListResponse = z.object({
  items: z.array(RegisterSessionListItem),
  nextCursor: z.string().nullable(),
  /** Sprint 6 (G17): anything exists in this shop, ignoring filters — tells "nothing yet" from "no results". */
  hasAny: z.boolean().optional(),
});
export type RegisterSessionListResponse = z.infer<typeof RegisterSessionListResponse>;

// ---------- Cart, preview and checkout (CO1–CO4, PY1–PY4) ----------

export const OrderDiscountInput = z
  .object({
    amountMinor: z.number().int().min(1).optional(),
    percentBp: z.number().int().min(1, 'Use 0.01% or more').max(10_000, 'Use 100% or less').optional(),
    reason: PriceChangeReasonInput,
  })
  .strict()
  .refine((v) => (v.amountMinor === undefined) !== (v.percentBp === undefined), 'Give an amount or a percentage');
export type OrderDiscountInput = z.input<typeof OrderDiscountInput>;

/** A retail cart line (CO1.3). Ticket lines come from the ticket (read-only, D5). */
export const CartLineInput = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('PRODUCT'),
      productId: IdParam,
      quantity: z.number().int().min(1).max(999),
      priceOverride: PriceOverrideInput.optional(),
      discount: DiscountInput.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('SERVICE'),
      serviceId: IdParam,
      quantity: z.number().int().min(1).max(999),
      priceOverride: PriceOverrideInput.optional(),
      discount: DiscountInput.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('CUSTOM'),
      description: z.string().trim().min(1, 'Enter a description').max(120, 'Use 120 characters or fewer'),
      unitPriceMinor: z.number().int().min(0).max(100_000_000),
      quantity: z.number().int().min(1).max(999),
      /** EXEMPT needs `pos.discount` (review L4). */
      taxClass: TaxClass.default('GOODS'),
      warrantyDays: z.number().int().min(0).max(MAX_WARRANTY_DAYS).nullish(),
      discount: DiscountInput.optional(),
    })
    .strict(),
]);
export type CartLineInput = z.input<typeof CartLineInput>;

/** Browser cart (E2) in `sessionStorage` under `cartStorageKey`. */
export const StoredCart = z.object({
  ticketIds: z.array(z.string()).max(MAX_TICKETS_PER_SALE),
  lines: z.array(CartLineInput).max(MAX_SALE_LINES),
  orderDiscount: OrderDiscountInput.optional(),
  customerId: z.string().nullish(),
  buyerTaxId: z.string().nullish(),
  note: z.string().nullish(),
  updatedAt: IsoDateTime,
});
export type StoredCart = z.infer<typeof StoredCart>;
export function cartStorageKey(shopId: string, registerId: string): string {
  return `repairos.cart.${shopId}.${registerId}`;
}

const cartFields = {
  ticketIds: z.array(IdParam).max(MAX_TICKETS_PER_SALE, `Up to ${MAX_TICKETS_PER_SALE} tickets per sale`).default([]),
  lines: z.array(CartLineInput).max(MAX_SALE_LINES).default([]),
  orderDiscount: OrderDiscountInput.optional(),
  customerId: IdParam.nullish(),
};

/** POST /api/sales/preview · `pos.sell` → 200 `SalesPreviewResponse`. Writes nothing. Problems are data (contract ask 2). */
export const SalesPreviewInput = z
  .object(cartFields)
  .strict()
  .refine((v) => v.ticketIds.length + v.lines.length > 0, { message: 'Add something to the sale', path: ['lines'] });
export type SalesPreviewInput = z.input<typeof SalesPreviewInput>;

export const SaleLine = z.object({
  /** Stable within a preview: `t:{ticketItemId}` for ticket lines, `c:{index}` for cart lines. */
  key: z.string(),
  kind: InvoiceLineKind,
  ticketId: z.string().nullable(),
  ticketItemId: z.string().nullable(),
  productId: z.string().nullable(),
  serviceId: z.string().nullable(),
  /** Included parts point to their service line's key. */
  parentKey: z.string().nullable(),
  chargeMode: PartChargeMode.nullable(),
  description: z.string(),
  sku: z.string().nullable(),
  quantity: z.number().int(),
  listUnitPriceMinor: z.number().int().nullable(),
  unitPriceMinor: z.number().int(),
  priceOverrideReason: PriceChangeReason.nullable(),
  lineDiscountMinor: z.number().int(),
  lineDiscountPercentBp: z.number().int().nullable(),
  lineDiscountReason: PriceChangeReason.nullable(),
  /** Share of the order discount (lives on invoice lines only, ticket items unchanged — R8/G6). */
  orderDiscountShareMinor: z.number().int(),
  discountMinor: z.number().int(),
  taxClass: TaxClass,
  taxRateId: z.string().nullable(),
  taxRateName: z.string().nullable(),
  rateMilliPct: z.number().int(),
  grossMinor: z.number().int(),
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  warrantyDays: z.number().int().nullable(),
  isCustom: z.boolean(),
  /** Tracked products: on hand now ("3 in stock" / "Out"). */
  stock: z.object({ tracked: z.boolean(), onHand: z.number().int().nullable() }).nullable(),
});
export type SaleLine = z.infer<typeof SaleLine>;

export const SaleTotalsDto = z.object({
  currency: CurrencyCode,
  pricesIncludeTax: z.boolean(),
  grossSubtotalMinor: z.number().int(),
  lineDiscountMinor: z.number().int(),
  orderDiscountMinor: z.number().int(),
  orderDiscountPercentBp: z.number().int().nullable(),
  discountTotalMinor: z.number().int(),
  subtotalMinor: z.number().int(),
  taxLines: z.array(TaxRowSchema),
  taxTotalMinor: z.number().int(),
  exemptNetMinor: z.number().int(),
  totalMinor: z.number().int(),
  depositsAppliedMinor: z.number().int().min(0),
  /** max(0, total − deposits). */
  amountToPayMinor: z.number().int().min(0),
  /** max(0, deposits − total): the excess returned at checkout (PY4.5, E24). */
  depositReturnMinor: z.number().int().min(0),
});
export type SaleTotalsDto = z.infer<typeof SaleTotalsDto>;

export const DepositSummary = z.object({
  paymentId: z.string(),
  at: IsoDateTime,
  businessDate: LocalDate,
  amountMinor: z.number().int(),
  /** Stripped (null) without `pos.sell`. */
  method: PaymentMethod.nullable(),
  label: z.string().nullable(),
  last4: z.string().nullable(),
  byName: FirstName.nullable(),
});
export type DepositSummary = z.infer<typeof DepositSummary>;

export const SalePreviewTicket = z.object({
  id: z.string(),
  numberLabel: z.string(),
  customerId: z.string(),
  pricesIncludeTax: z.boolean(),
  itemsVersion: RecordVersion,
  statusName: z.string(),
  deviceLabel: z.string(),
  technicianName: z.string().nullable(),
  accessoriesSummary: z.string().nullable(),
  pickupSignatureMode: SignatureMode,
  approvedQuoteTotalMinor: z.number().int().nullable(),
  approvedQuoteRevision: z.number().int().nullable(),
  deposits: z.array(DepositSummary),
  depositNetMinor: z.number().int(),
  /** Sprint 7 (contract ask 14, U37): a deposit paid in the previous system, offered as "Paid before RepairOS". */
  importedDeposit: z.object({ amountMinor: z.number().int().min(0), currency: z.string().length(3) }).nullable().optional(),
});
export type SalePreviewTicket = z.infer<typeof SalePreviewTicket>;

export const SaleProblemCode = z.enum([
  'TICKET_NOT_READY',
  'TICKET_NO_LINES',
  'TICKET_ALREADY_INVOICED',
  'TICKET_CUSTOMER_MISMATCH',
  'PRICE_MODE_MISMATCH',
  'SALE_LINE_LIMIT',
  'PRODUCT_ARCHIVED',
  'SERVICE_ARCHIVED',
  'TAX_RATE_MISSING',
  'NOT_FOUND',
]);
export const SaleProblem = z.object({
  code: SaleProblemCode,
  ticketId: z.string().nullable(),
  lineKey: z.string().nullable(),
  message: z.string(),
  /** TICKET_ALREADY_INVOICED: the invoice. */
  invoice: z.object({ id: z.string(), numberDisplay: z.string() }).nullable().optional(),
});
export type SaleProblem = z.infer<typeof SaleProblem>;

export const SalesPreviewResponse = z.object({
  lines: z.array(SaleLine),
  totals: SaleTotalsDto,
  tickets: z.array(SalePreviewTicket),
  customer: z.object({ id: z.string(), displayName: z.string(), email: z.string().nullable(), emailMasked: z.string().nullable() }).nullable(),
  stockWarnings: z.array(z.object({ productId: z.string(), name: z.string(), available: z.number().int(), requested: z.number().int(), blocks: z.boolean() })),
  /** Problems block checkout; the preview still returns what it could compute. */
  problems: z.array(SaleProblem),
  /** Send back as `expectedTotalMinor` / `ticketItemsVersions` on checkout. */
  expectedTotalMinor: z.number().int(),
  ticketItemsVersions: z.record(z.string(), RecordVersion),
});
export type SalesPreviewResponse = z.infer<typeof SalesPreviewResponse>;

export const CardLast4 = z.string().regex(/^[0-9]{4}$/, 'Enter exactly 4 digits');
export const TenderReference = z.string().trim().max(40, 'Use 40 characters or fewer');

/**
 * One tender (PY1). `amountMinor` is what counts against the balance (> 0). Cash: `tenderedMinor` ≥ the cash due
 * (after rounding when it settles; 400 TENDER_INSUFFICIENT), ≤ amount + 100,000 major. Card/Other: amount ≤ remaining
 * (400 PAYMENT_EXCEEDS_BALANCE). References with 12+ digits → 400 CARD_NUMBER_NOT_ALLOWED (`looksLikeCardNumber`).
 */
export const TenderInput = z.discriminatedUnion('method', [
  z.object({ method: z.literal('CASH'), amountMinor: MinorPositive, tenderedMinor: MinorPositive }).strict(),
  z.object({ method: z.literal('CARD'), amountMinor: MinorPositive, cardLast4: CardLast4.nullish(), reference: TenderReference.nullish() }).strict(),
  z.object({ method: z.literal('OTHER'), otherMethodId: z.string().min(1).max(64), amountMinor: MinorPositive, reference: TenderReference.nullish() }).strict(),
]);
export type TenderInput = z.input<typeof TenderInput>;

/** Money given back (deposit return, refund): no tendered/change. */
export const GiveBackTenderInput = z.discriminatedUnion('method', [
  z.object({ method: z.literal('CASH'), amountMinor: MinorPositive }).strict(),
  z.object({ method: z.literal('CARD'), amountMinor: MinorPositive, cardLast4: CardLast4.nullish(), reference: TenderReference.nullish() }).strict(),
  z.object({ method: z.literal('OTHER'), otherMethodId: z.string().min(1).max(64), amountMinor: MinorPositive, reference: TenderReference.nullish() }).strict(),
]);
export type GiveBackTenderInput = z.input<typeof GiveBackTenderInput>;

export const UnpaidInput = z
  .object({ reason: UnpaidReason, note: optionalNote(300) })
  .strict()
  .refine((v) => v.reason !== 'OTHER' || !!v.note, { path: ['note'], message: 'Say why' });
export type UnpaidInput = z.input<typeof UnpaidInput>;

/**
 * POST /api/sales/checkout (Idempotency-Key, `sales.checkout`) · `pos.sell` (+ `pos.discount` for discounts/overrides/
 * EXEMPT custom lines, + `pos.allow_unpaid` for `leaveBalance`) → 201 `CheckoutResponse` (a replay returns the same).
 * One transaction (PY1.5). `depositReturn` is required when deposits exceed the total (PY4.5).
 * Errors: see story §3/§4 (TOTALS_CHANGED carries `{ preview }`).
 */
export const CheckoutInput = z
  .object({
    sessionId: IdParam,
    ...cartFields,
    buyerTaxId: z.string().trim().max(30, 'Use 30 characters or fewer').nullish().transform((v) => v || null),
    note: optionalNote(300),
    expectedTotalMinor: z.number().int().min(0),
    /** The preview's `ticketItemsVersions`. Required for every ticket of the sale (400 VALIDATION_FAILED otherwise, E5);
     *  optional in the schema only so retail-only carts can leave it out. */
    ticketItemsVersions: z.record(z.string(), RecordVersion).default({}),
    tenders: z.array(TenderInput).max(20).default([]),
    depositReturn: z.array(GiveBackTenderInput).max(5).optional(),
    leaveBalance: UnpaidInput.optional(),
    /**
     * Mark as collected (PU1.3). `pickupSignature` is captured in the payment dialog before Complete, exactly as
     * Collect on the status route (`ChangeTicketStatusInput.pickupSignature`): a staged upload (purpose SIGNATURE)
     * claimed by this transaction and stored with context PICKUP on every collected ticket (one customer signs once
     * for the tickets handed back; the rows share the stored file). Required when the shop's pickup signature is
     * REQUIRED (400 SIGNATURE_REQUIRED); refused without tickets to collect (400). Claim errors: 404 (staged id of
     * another user, terms version), 410 UPLOAD_EXPIRED.
     */
    collect: z.object({ ticketIds: z.array(IdParam).max(MAX_TICKETS_PER_SALE), pickupSignature: SignatureCaptureInput.optional() }).strict().optional(),
    /** Typed address for a walk-in or a customer without email (not saved, E31); omitted = the customer's email when ticked. */
    email: z.object({ send: z.boolean(), to: EmailAddress.nullish() }).strict().optional(),
  })
  .strict()
  .refine((v) => v.ticketIds.length + v.lines.length > 0, { message: 'Add something to the sale', path: ['lines'] });
export type CheckoutInput = z.input<typeof CheckoutInput>;

/** Payment row as returned in invoices, receipts and the session. */
export const PaymentDto = z.object({
  id: z.string(),
  kind: PaymentKind,
  method: PaymentMethod,
  otherMethodId: z.string().nullable(),
  methodLabel: z.string(),
  amountMinor: z.number().int(),
  tenderedMinor: z.number().int().nullable(),
  changeMinor: z.number().int().nullable(),
  roundingMinor: z.number().int(),
  cardLast4: z.string().nullable(),
  reference: z.string().nullable(),
  invoiceId: z.string().nullable(),
  ticketId: z.string().nullable(),
  refundId: z.string().nullable(),
  session: z.object({ id: z.string(), number: z.number().int(), registerName: z.string() }),
  businessDate: LocalDate,
  createdByName: FirstName,
  createdAt: IsoDateTime,
  /** True for the payments of a voided invoice (shown struck through; reversed in the Z-report). */
  voided: z.boolean(),
});
export type PaymentDto = z.infer<typeof PaymentDto>;

export const CheckoutResponse = z.object({
  invoice: z.lazy(() => InvoiceDetail),
  /** Cash change to hand over (Σ cash tenders), for the done state. */
  changeMinor: z.number().int().min(0),
  cashRoundingMinor: z.number().int(),
  collectedTicketIds: z.array(z.string()),
  emailQueued: z.boolean(),
  /** "Print" default from settings. */
  print: AfterCheckoutPrint,
});
export type CheckoutResponse = z.infer<typeof CheckoutResponse>;

/**
 * POST /api/tickets/:id/deposits (Idempotency-Key, `sales.deposit`) · `pos.sell` → 201 `DepositResponse`.
 * Ticket not CLOSED (409 TICKET_CLOSED); amount ≤ `maxDepositMinor` (400 DEPOSIT_EXCEEDS_QUOTE `{ maxMinor }`).
 */
export const TakeDepositInput = z
  .object({ sessionId: IdParam, tender: TenderInput, email: z.object({ send: z.boolean(), to: EmailAddress.nullish() }).strict().optional() })
  .strict();
export type TakeDepositInput = z.input<typeof TakeDepositInput>;
export const DepositResponse = z.object({
  payment: PaymentDto,
  changeMinor: z.number().int().min(0),
  depositNetMinor: z.number().int(),
  ticketPaymentState: TicketPaymentState,
  emailQueued: z.boolean(),
});
export type DepositResponse = z.infer<typeof DepositResponse>;

/**
 * POST /api/invoices/:id/payments (Idempotency-Key, `sales.payment`) · `pos.sell` → 201 `InvoicePaymentResponse`.
 * Cash may exceed the balance (change); others can't (409 PAYMENT_EXCEEDS_BALANCE `{ balanceDueMinor }`).
 */
export const TakeInvoicePaymentInput = z
  .object({ sessionId: IdParam, tenders: z.array(TenderInput).min(1).max(10), email: z.object({ send: z.boolean(), to: EmailAddress.nullish() }).strict().optional() })
  .strict();
export type TakeInvoicePaymentInput = z.input<typeof TakeInvoicePaymentInput>;
export const InvoicePaymentResponse = z.object({
  payments: z.array(PaymentDto),
  changeMinor: z.number().int().min(0),
  invoice: z.lazy(() => InvoiceDetail),
  emailQueued: z.boolean(),
});
export type InvoicePaymentResponse = z.infer<typeof InvoicePaymentResponse>;

// ---------- Invoices (§5) ----------

/** R4: what the invoice/credit note says about the buyer (never the live customer). */
export const BillTo = z.object({
  name: z.string().nullable(),
  address: z.string().nullable(),
  email: z.string().nullable(),
  buyerTaxId: z.string().nullable(),
  /** The live customer link while it exists (null for walk-in and after erase). */
  customerId: z.string().nullable(),
  walkIn: z.boolean(),
  customerErased: z.boolean(),
});
export type BillTo = z.infer<typeof BillTo>;

export const InvoiceLineDto = SaleLine.omit({ key: true, parentKey: true, stock: true, isCustom: true }).extend({
  id: z.string(),
  position: z.number().int(),
  parentLineId: z.string().nullable(),
  isCustom: z.boolean(),
  warrantyEndsOn: LocalDate.nullable(),
  warranty: z.object({ status: WarrantyStatus, daysLeft: z.number().int().nullable() }),
  warrantyClaim: z.boolean(),
  technicianUserId: z.string().nullable(),
  refundedQuantity: z.number().int().min(0),
  refundedMinor: z.number().int().min(0),
  /** `inventory.view_cost` only (omitted otherwise, C18). */
  unitCostMinor: z.number().int().nullable().optional(),
  marginMinor: z.number().int().nullable().optional(),
});
export type InvoiceLineDto = z.infer<typeof InvoiceLineDto>;

export const InvoiceTicketRef = z.object({ id: z.string(), numberLabel: z.string(), deviceLabel: z.string(), collectedAt: IsoDateTime.nullable() });

export const InvoiceListItem = z.object({
  id: z.string(),
  number: z.number().int(),
  numberDisplay: z.string(),
  issuedAt: IsoDateTime,
  businessDate: LocalDate,
  billToName: z.string().nullable(),
  customerId: z.string().nullable(),
  tickets: z.array(z.object({ id: z.string(), numberLabel: z.string() })),
  currency: CurrencyCode,
  totalMinor: z.number().int(),
  paidMinor: z.number().int(),
  balanceDueMinor: z.number().int(),
  status: InvoiceStatus,
  register: z.object({ id: z.string(), name: z.string() }),
  createdByName: FirstName,
});
export type InvoiceListItem = z.infer<typeof InvoiceListItem>;

export const InvoiceDetail = InvoiceListItem.extend({
  billTo: BillTo,
  note: z.string().nullable(),
  pricesIncludeTax: z.boolean(),
  tickets: z.array(InvoiceTicketRef),
  lines: z.array(InvoiceLineDto),
  totals: SaleTotalsDto.omit({ amountToPayMinor: true, depositReturnMinor: true }),
  depositsAppliedMinor: z.number().int(),
  creditedMinor: z.number().int(),
  refundedMinor: z.number().int(),
  orderDiscountReason: PriceChangeReason.nullable(),
  unpaidReason: UnpaidReason.nullable(),
  session: z.object({ id: z.string(), number: z.number().int(), status: RegisterSessionStatus }),
  payments: z.array(PaymentDto),
  /** Applied deposits (for the "Deposit applied (12 Mar, cash)" rows). */
  depositsApplied: z.array(DepositSummary),
  refunds: z.array(z.object({ id: z.string(), numberDisplay: z.string().nullable(), totalMinor: z.number().int(), reason: RefundReason, createdAt: IsoDateTime, createdByName: FirstName })),
  stockEffects: z.array(z.object({ productId: z.string(), name: z.string(), quantity: z.number().int(), kind: z.enum(['SALE', 'SALE_RETURN']), creditNote: z.string().nullable() })),
  emails: z.array(z.object({ messageId: z.string(), toMasked: MaskedEmail, status: MessageStatus, at: IsoDateTime })),
  void: z.object({ at: IsoDateTime, byName: FirstName, reason: VoidReason, note: z.string().nullable() }).nullable(),
  /** Contract ask 4 (G10). `until` = end of the FD 10-minute window. */
  actions: z.object({
    void: z.object({ allowed: z.boolean(), reason: VoidNotAllowedReason.nullable(), until: IsoDateTime.nullable(), creatorName: FirstName }),
    refund: z.boolean(),
    takePayment: z.boolean(),
  }),
  version: RecordVersion,
});
export type InvoiceDetail = z.infer<typeof InvoiceDetail>;

/**
 * GET /api/invoices?from&to&status&method&registerId&sessionId&userId&customerId&q&cursor&limit · `pos.sell` →
 * 200 `InvoiceListResponse`. `status=balance_due` = PARTIALLY_PAID+UNPAID (+ `owedTotalMinor`). `q`: invoice number
 * (any prefix), customer name/phone, ticket number. Newest first.
 */
export const InvoiceListStatusFilter = z.enum(['paid', 'balance_due', 'refunded', 'void']);
export const InvoiceListQuery = z.object({
  from: LocalDate.optional(),
  to: LocalDate.optional(),
  status: InvoiceListStatusFilter.optional(),
  method: PaymentMethod.optional(),
  registerId: IdParam.optional(),
  sessionId: IdParam.optional(),
  userId: IdParam.optional(),
  customerId: IdParam.optional(),
  q: SearchText.optional(),
  cursor: CursorQuery,
  limit: PageSizeQuery,
});
export type InvoiceListQuery = z.infer<typeof InvoiceListQuery>;
export const InvoiceListResponse = z.object({
  items: z.array(InvoiceListItem),
  nextCursor: z.string().nullable(),
  owedTotalMinor: z.number().int().nullable(),
  /** Sprint 6 (G17): anything exists in this shop, ignoring filters — tells "nothing yet" from "no results". */
  hasAny: z.boolean().optional(),
});
export type InvoiceListResponse = z.infer<typeof InvoiceListResponse>;

/** GET /api/invoices/lookup?number= · `pos.sell` → 200 `DocumentLookupResponse` (invoice or credit note), 404 otherwise. */
export const DocumentLookupQuery = z.object({ number: z.string().trim().min(1).max(40) });
export const DocumentLookupResponse = z.object({ kind: z.enum(['invoice', 'credit_note']), id: z.string(), numberDisplay: z.string() });
export type DocumentLookupResponse = z.infer<typeof DocumentLookupResponse>;

/**
 * POST /api/invoices/:id/void (Idempotency-Key, `sales.void`) `{ reason, note? }` · `pos.refund` or creator within
 * 10 min → 200 `InvoiceDetail`. Money moves in the INVOICE's session, which must be open (E18, G28).
 * Errors: 409 VOID_NOT_ALLOWED `{ reason }`, 409 INVOICE_VOID.
 */
export const VoidInvoiceInput = z
  .object({ reason: VoidReason, note: optionalNote(300) })
  .strict()
  .refine((v) => v.reason !== 'OTHER' || !!v.note, { path: ['note'], message: 'Say why' });
export type VoidInvoiceInput = z.input<typeof VoidInvoiceInput>;

// ---------- Refunds (§6.2, §6.3) ----------

/** GET /api/invoices/:id/refundable · `pos.refund` → 200 `RefundableResponse` (contract ask 12, G11). */
export const RefundableResponse = z.object({
  invoiceId: z.string(),
  numberDisplay: z.string(),
  issuedAt: IsoDateTime,
  daysSinceSale: z.number().int(),
  version: RecordVersion,
  lines: z.array(
    z.object({
      invoiceLineId: z.string(),
      description: z.string(),
      ticketNumberLabel: z.string().nullable(),
      quantity: z.number().int(),
      refundedQuantity: z.number().int(),
      remainingQty: z.number().int(),
      totalMinor: z.number().int(),
      remainingAmountMinor: z.number().int(),
      /**
       * QA S5 BUG-02: the credit (tax included) for refunding k = 1…`remainingQty` units now, from
       * `refundLineAmounts` (the same helper the refund uses), so the wizard shows exactly what will be credited.
       */
      quantityCreditsMinor: z.array(z.number().int()).optional(),
      taxRateName: z.string().nullable(),
      rateMilliPct: z.number().int(),
      isTracked: z.boolean(),
      isTicketPart: z.boolean(),
      restockDefault: z.boolean(),
    }),
  ),
  /** Newest first, including applied deposits (`isDeposit`), net of earlier refunds per tender. */
  originalTenders: z.array(
    z.object({
      paymentId: z.string(),
      method: PaymentMethod,
      otherMethodId: z.string().nullable(),
      label: z.string(),
      cardLast4: z.string().nullable(),
      refundableMinor: z.number().int(),
      isDeposit: z.boolean(),
      at: IsoDateTime,
    }),
  ),
  maxPayOutMinor: z.number().int().min(0),
  balanceDueMinor: z.number().int().min(0),
});
export type RefundableResponse = z.infer<typeof RefundableResponse>;

/**
 * POST /api/invoices/:id/refunds (Idempotency-Key, `sales.refund`) · `pos.refund` → 201 `RefundDetail`.
 * Each line: `quantity` (≥ 1) or `amountMinor` (exactly one line, no restock, E16). `tenders` Σ = credit −
 * balance reduced (400 REFUND_TENDER_MISMATCH `{ maxMinor }`). `version` from refundable (409 STALE_RECORD).
 */
export const RefundLineInput = z
  .object({
    invoiceLineId: IdParam,
    quantity: z.number().int().min(1).max(999).optional(),
    amountMinor: z.number().int().min(1).max(MAX_TENDER_MINOR).optional(),
    restock: z.boolean().default(false),
  })
  .strict()
  .refine((v) => (v.quantity === undefined) !== (v.amountMinor === undefined), 'Give a quantity or an amount')
  .refine((v) => v.amountMinor === undefined || !v.restock, { path: ['restock'], message: "A part-price refund can't restock" });
export const CreateRefundInput = z
  .object({
    sessionId: IdParam,
    version: RecordVersion,
    lines: z.array(RefundLineInput).min(1).max(MAX_SALE_LINES),
    reason: RefundReason,
    note: optionalNote(300),
    tenders: z.array(GiveBackTenderInput).max(10).default([]),
    email: z.object({ send: z.boolean(), to: EmailAddress.nullish() }).strict().optional(),
  })
  .strict()
  .refine((v) => v.reason !== 'OTHER' || !!v.note, { path: ['note'], message: 'Say why' })
  .refine((v) => !v.lines.some((l) => l.amountMinor !== undefined) || v.lines.length === 1, { path: ['lines'], message: 'Refund part of a price on one line at a time' });
export type CreateRefundInput = z.input<typeof CreateRefundInput>;

/**
 * POST /api/tickets/:id/deposits/refund (Idempotency-Key, `sales.deposit_refund`) · `pos.refund` → 201 `RefundDetail`
 * (kind DEPOSIT, no number). Inside Cancel: `POST /api/tickets/:id/cancel` gains `depositRefund` (scope
 * `ticket.cancel_deposit`; method changes need `pos.refund`, E24); 409 TICKET_HAS_DEPOSIT without it.
 */
export const DepositRefundInput = z
  .object({ sessionId: IdParam, tenders: z.array(GiveBackTenderInput).min(1).max(10), reason: RefundReason.default('CHANGED_MIND'), note: optionalNote(300) })
  .strict();
export type DepositRefundInput = z.input<typeof DepositRefundInput>;
export const CancelDepositRefundInput = z.object({ sessionId: IdParam, tenders: z.array(GiveBackTenderInput).min(1).max(10) }).strict();
export type CancelDepositRefundInput = z.input<typeof CancelDepositRefundInput>;

/**
 * Collect (`POST /api/tickets/:id/status` to the COLLECTED status) gains `unpaid` (`pos.allow_unpaid`, E26;
 * Idempotency-Key scope `ticket.collect_unpaid`). `sessionId`: the open session the UNPAID invoice is issued in —
 * required when the ticket has no invoice yet (409 REGISTER_SESSION_REQUIRED), ignored otherwise.
 */
export const CollectUnpaidInput = z
  .object({ reason: UnpaidReason, note: optionalNote(300), sessionId: IdParam.optional() })
  .strict()
  .refine((v) => v.reason !== 'OTHER' || !!v.note, { path: ['note'], message: 'Say why' });
export type CollectUnpaidInput = z.input<typeof CollectUnpaidInput>;

export const RefundLineDto = z.object({
  id: z.string(),
  invoiceLineId: z.string(),
  description: z.string(),
  quantity: z.number().int(),
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  taxRateName: z.string().nullable(),
  rateMilliPct: z.number().int(),
  restockedQuantity: z.number().int(),
});
export const RefundDetail = z.object({
  id: z.string(),
  kind: RefundKind,
  number: z.number().int().nullable(),
  numberDisplay: z.string().nullable(),
  invoice: z.object({ id: z.string(), numberDisplay: z.string(), issuedAt: IsoDateTime }).nullable(),
  ticket: z.object({ id: z.string(), numberLabel: z.string() }).nullable(),
  billTo: BillTo,
  reason: RefundReason,
  note: z.string().nullable(),
  currency: CurrencyCode,
  netMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  taxLines: z.array(TaxRowSchema),
  paidOutMinor: z.number().int(),
  balanceReducedMinor: z.number().int(),
  lines: z.array(RefundLineDto),
  payments: z.array(PaymentDto),
  session: z.object({ id: z.string(), number: z.number().int(), registerName: z.string() }),
  businessDate: LocalDate,
  createdByName: FirstName,
  createdAt: IsoDateTime,
  emailQueued: z.boolean().optional(),
  /** On create only (R8, G5): the cash given back was more than the drawer's expected cash before the refund. */
  exceedsExpectedCash: z.boolean().optional(),
});
export type RefundDetail = z.infer<typeof RefundDetail>;

// ---------- Ticket touchpoints (contract asks 3, 8) ----------

/** `TicketDetail.payment` (optional until the API fills it). Tender fields stripped without `pos.sell`. */
export const TicketPaymentSummary = z.object({
  state: TicketPaymentState,
  quoteTotalMinor: z.number().int().nullable(),
  deposits: z.array(DepositSummary),
  depositNetMinor: z.number().int(),
  invoice: z
    .object({ id: z.string(), numberDisplay: z.string(), status: InvoiceStatus, totalMinor: z.number().int(), paidMinor: z.number().int(), balanceDueMinor: z.number().int() })
    .nullable(),
  refunds: z.array(z.object({ id: z.string(), numberDisplay: z.string().nullable(), totalMinor: z.number().int(), kind: RefundKind })),
  /** max deposit right now (`maxDepositMinor`). */
  maxDepositMinor: z.number().int().min(0),
});
export type TicketPaymentSummary = z.infer<typeof TicketPaymentSummary>;

export const WarrantyLine = z.object({
  invoiceLineId: z.string().nullable(),
  ticketItemId: z.string().nullable(),
  invoiceNumberDisplay: z.string().nullable(),
  ticketNumberLabel: z.string(),
  description: z.string(),
  priceMinor: z.number().int(),
  status: WarrantyStatus,
  endsOn: LocalDate.nullable(),
  daysLeft: z.number().int().nullable(),
  /** Pre-Sprint-5 tickets: from the collection date (E36). */
  basedOnCollection: z.boolean(),
});
export type WarrantyLine = z.infer<typeof WarrantyLine>;

/** GET /api/devices/:id/warranty · `tickets.view` → 200 `{ items: WarrantyLine[] }` (newest first). */
export const DeviceWarrantyResponse = z.object({ items: z.array(WarrantyLine) });
export type DeviceWarrantyResponse = z.infer<typeof DeviceWarrantyResponse>;

/**
 * POST /api/tickets/:id/items/warranty `{ itemsVersion, fromInvoiceLineId | fromTicketItemId }` · `tickets.edit`
 * (+ `pos.discount` unless the original line is ACTIVE, E37) → 201 `TicketItemsResponse`. Only on warranty tickets
 * (409 WARRANTY_NOT_ALLOWED). Errors: 409 WARRANTY_LINE_NOT_COVERED.
 */
export const AddWarrantyItemInput = z
  .object({ itemsVersion: RecordVersion, fromInvoiceLineId: IdParam.optional(), fromTicketItemId: IdParam.optional() })
  .strict()
  .refine((v) => (v.fromInvoiceLineId === undefined) !== (v.fromTicketItemId === undefined), 'Choose one line');
export type AddWarrantyItemInput = z.infer<typeof AddWarrantyItemInput>;

/** Ticket list `?payment=` filter (§8.7). */
export const TicketPaymentFilter = z.enum(['none', 'deposit', 'paid', 'balance_due', 'refunded']);
export type TicketPaymentFilter = z.infer<typeof TicketPaymentFilter>;

// ---------- Customer invoices tab (contract ask 7) ----------

/** GET /api/customers/:id/invoices?cursor · `pos.sell` → 200 `CustomerInvoicesResponse` (one date-sorted list, G19). */
export const CustomerDocument = z.object({
  kind: z.enum(['INVOICE', 'DEPOSIT', 'CREDIT_NOTE']),
  id: z.string(),
  at: IsoDateTime,
  label: z.string(),
  tickets: z.array(z.object({ id: z.string(), numberLabel: z.string() })),
  totalMinor: z.number().int(),
  balanceDueMinor: z.number().int().nullable(),
  status: InvoiceStatus.nullable(),
});
export const CustomerInvoicesResponse = z.object({
  items: z.array(CustomerDocument),
  nextCursor: z.string().nullable(),
  owedMinor: z.number().int(),
  paidThisYearMinor: z.number().int(),
  invoiceCount: z.number().int(),
});
export type CustomerInvoicesResponse = z.infer<typeof CustomerInvoicesResponse>;

// ---------- Dashboard and search (contract asks 14, 15) ----------

export const DashboardSales = z.object({
  registers: z.array(z.object({ id: z.string(), name: z.string(), status: z.enum(['OPEN', 'CLOSED']), openedAt: IsoDateTime.nullable(), openedByName: FirstName.nullable(), isStale: z.boolean() })),
  balanceDue: z.object({ count: z.number().int(), totalMinor: z.number().int() }),
  /** `reports.view` only (G14: invoices issued today non-void − refunds issued today). */
  salesToday: z.object({ netMinor: z.number().int(), count: z.number().int(), refundsMinor: z.number().int() }).optional(),
  ready: z.object({ paid: z.number().int(), toPay: z.number().int() }),
});
export type DashboardSales = z.infer<typeof DashboardSales>;

export const SearchInvoiceResult = z.object({
  id: z.string(),
  kind: z.enum(['invoice', 'credit_note']),
  numberDisplay: z.string(),
  billToName: z.string().nullable(),
  totalMinor: z.number().int(),
  currency: CurrencyCode,
  status: InvoiceStatus.nullable(),
  isExactMatch: z.boolean(),
});
export type SearchInvoiceResult = z.infer<typeof SearchInvoiceResult>;

// ---------- Timeline payloads (§10.7) ----------

export const PaymentTimelineAction = z.enum(['deposit', 'checkout', 'payment', 'refund', 'void', 'deposit_refund', 'collected_unpaid']);
export type PaymentTimelineAction = z.infer<typeof PaymentTimelineAction>;
/**
 * `payment_recorded` data. `methods` are labels with last 4 ("Card …4242"), stripped for technicians by the API.
 * `collectionUndone` on a void that moved a collected ticket back to its ready status.
 */
export const PaymentRecordedData = z.object({
  action: PaymentTimelineAction,
  amountMinor: z.number().int(),
  currency: CurrencyCode,
  invoice: z.object({ id: z.string(), numberDisplay: z.string() }).nullable(),
  creditNote: z.object({ id: z.string(), numberDisplay: z.string() }).nullable(),
  paymentIds: z.array(z.string()),
  methods: z.array(z.string()),
  balanceDueMinor: z.number().int().nullable(),
  collectionUndone: z.boolean().optional(),
});
export type PaymentRecordedData = z.infer<typeof PaymentRecordedData>;
export const SalesDocumentKind = z.enum(['invoice', 'credit_note', 'deposit_receipt', 'payment_receipt']);
export type SalesDocumentKind = z.infer<typeof SalesDocumentKind>;
export const InvoiceEmailedData = z.object({
  document: SalesDocumentKind,
  messageId: z.string(),
  numberDisplay: z.string().nullable(),
  toMasked: MaskedEmail,
});
export type InvoiceEmailedData = z.infer<typeof InvoiceEmailedData>;

// ---------- Email (PR3) ----------

/** POST /api/invoices/:id/email · /api/refunds/:id/email · /api/payments/:id/email `{ to? }` · `pos.sell` → 202. */
export const SendDocumentEmailInput = z.object({ to: EmailAddress.nullish() }).strict();
export type SendDocumentEmailInput = z.infer<typeof SendDocumentEmailInput>;
export const SendDocumentEmailResponse = z.object({ messageId: z.string(), toMasked: MaskedEmail });
export type SendDocumentEmailResponse = z.infer<typeof SendDocumentEmailResponse>;

