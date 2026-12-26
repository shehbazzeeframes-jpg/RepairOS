import { z } from 'zod';

/*
 * Sprint 7 customer + device and open-ticket imports (story §3 IM3–IM5, G13–G18; screen spec sprint7 §8, contract
 * asks 14–17). Written by the web build ahead of the imports API branch; the API's names win at merge.
 */

const IsoDateTime = z.string().datetime({ offset: true });
const Count = z.number().int().min(0);

export const IMPORT_KINDS = ['customers', 'tickets'] as const;
export const ImportKind = z.enum(IMPORT_KINDS);
export type ImportKind = z.infer<typeof ImportKind>;

/** `ImportBatch.kind` as stored. */
export const ImportBatchKind = z.enum(['CUSTOMERS', 'TICKETS']);
export type ImportBatchKind = z.infer<typeof ImportBatchKind>;
export const importKindOf = (k: ImportBatchKind): ImportKind => (k === 'CUSTOMERS' ? 'customers' : 'tickets');

export const IMPORT_LIMITS = {
  maxBytes: 4 * 1024 * 1024,
  maxRows: { customers: 20_000, tickets: 2_000 },
  previewMinutes: 30,
  undoDays: 7,
  rowsPageSize: 100,
} as const;

// ---------- fields ----------

export const CUSTOMER_IMPORT_FIELDS = [
  'first_name',
  'last_name',
  'full_name',
  'company',
  'phone',
  'phone_2',
  'email',
  'address_line1',
  'address_line2',
  'city',
  'region',
  'postcode',
  'country',
  'notes',
  'marketing_consent',
  'marketing_consent_date',
  'external_id',
  'device_type',
  'device_brand',
  'device_model',
  'imei',
  'serial',
  'device_color',
  'device_notes',
] as const;
export type CustomerImportField = (typeof CUSTOMER_IMPORT_FIELDS)[number];

export const CUSTOMER_IMPORT_FIELD_LABELS: Record<CustomerImportField, string> = {
  first_name: 'First name',
  last_name: 'Last name',
  full_name: 'Full name (split)',
  company: 'Company',
  phone: 'Phone',
  phone_2: 'Second phone',
  email: 'Email',
  address_line1: 'Address line 1',
  address_line2: 'Address line 2',
  city: 'City',
  region: 'Region / state / county',
  postcode: 'Postcode / ZIP',
  country: 'Country',
  notes: 'Notes',
  marketing_consent: 'Marketing consent',
  marketing_consent_date: 'Consent date',
  external_id: 'Customer ID from old system',
  device_type: 'Device type',
  device_brand: 'Brand',
  device_model: 'Model',
  imei: 'IMEI',
  serial: 'Serial number',
  device_color: 'Colour',
  device_notes: 'Device notes',
};

export const CUSTOMER_IMPORT_FIELD_GROUPS: { label: string; fields: readonly CustomerImportField[] }[] = [
  { label: 'Customer', fields: CUSTOMER_IMPORT_FIELDS.filter((f) => !f.startsWith('device_') && f !== 'imei' && f !== 'serial') },
  { label: 'Device', fields: ['device_type', 'device_brand', 'device_model', 'imei', 'serial', 'device_color', 'device_notes'] },
];

/** IM3.5: at least one of these matched. */
export const CUSTOMER_IMPORT_IDENTITY_FIELDS: readonly CustomerImportField[] = ['first_name', 'last_name', 'full_name', 'company', 'phone'];

export const TICKET_IMPORT_FIELDS = [
  'external_ref',
  'checked_in_at',
  'due_at',
  'status',
  'customer_external_id',
  'customer_name',
  'customer_phone',
  'customer_email',
  'device_type',
  'device_brand',
  'device_model',
  'imei',
  'serial',
  'problem',
  'accessories',
  'condition_notes',
  'internal_note',
  'assigned_to_email',
  'estimate',
  'deposit_paid',
  'priority',
] as const;
export type TicketImportField = (typeof TICKET_IMPORT_FIELDS)[number];

export const TICKET_IMPORT_FIELD_LABELS: Record<TicketImportField, string> = {
  external_ref: 'Old ticket number',
  checked_in_at: 'Checked in',
  due_at: 'Due',
  status: 'Status',
  customer_external_id: 'Customer ID from old system',
  customer_name: 'Customer name',
  customer_phone: 'Customer phone',
  customer_email: 'Customer email',
  device_type: 'Device type',
  device_brand: 'Brand',
  device_model: 'Model',
  imei: 'IMEI',
  serial: 'Serial',
  problem: 'Problem',
  accessories: 'Accessories',
  condition_notes: 'Condition notes',
  internal_note: 'Internal note',
  assigned_to_email: 'Assigned to (email)',
  estimate: 'Estimate',
  deposit_paid: 'Deposit paid',
  priority: 'Priority',
};

export const TICKET_IMPORT_FIELD_GROUPS: { label: string; fields: readonly TicketImportField[] }[] = [
  { label: 'Repair', fields: ['external_ref', 'checked_in_at', 'due_at', 'status', 'problem', 'accessories', 'condition_notes', 'internal_note', 'assigned_to_email', 'estimate', 'deposit_paid', 'priority'] },
  { label: 'Customer', fields: ['customer_external_id', 'customer_name', 'customer_phone', 'customer_email'] },
  { label: 'Device', fields: ['device_type', 'device_brand', 'device_model', 'imei', 'serial'] },
];

export const TICKET_IMPORT_REQUIRED_FIELDS: readonly TicketImportField[] = ['external_ref', 'problem'];

export type ImportField = CustomerImportField | TicketImportField;
/** A file column's target: a field of the kind, or `IGNORE`. */
export const ImportTarget = z.string().min(1);
export const IMPORT_IGNORE = 'IGNORE' as const;

export function importFieldLabel(kind: ImportKind, field: string): string {
  if (field === IMPORT_IGNORE) return 'Ignore';
  const labels: Record<string, string> = kind === 'customers' ? CUSTOMER_IMPORT_FIELD_LABELS : TICKET_IMPORT_FIELD_LABELS;
  return labels[field] ?? field;
}

/** §3.1: headers that look like a device passcode are never imported. */
export const PASSCODE_HEADER_PATTERN = /\b(pass ?code|pin|pattern|password|unlock code)\b/i;
export const isPasscodeHeader = (header: string): boolean => PASSCODE_HEADER_PATTERN.test(header.replace(/[_-]+/g, ' '));

/** IM4.4 / contract ask 16: values that read as finished and can only map to Skip row. */
export const CLOSED_STATUS_SYNONYMS = ['completed', 'complete', 'picked up', 'collected', 'cancelled', 'canceled', 'closed', 'refunded', 'delivered', 'done'] as const;
export const isClosedStatusValue = (v: string): boolean => (CLOSED_STATUS_SYNONYMS as readonly string[]).includes(v.trim().toLowerCase());

/** The `statusMapping` value for "Skip row". */
export const IMPORT_STATUS_SKIP = 'SKIP' as const;

/** "Dates are read as DD/MM/YYYY" (§3.5 edge: locale order, ISO always accepted). */
export function importDateOrder(country: string): 'MM/DD/YYYY' | 'DD/MM/YYYY' {
  return country === 'US' ? 'MM/DD/YYYY' : 'DD/MM/YYYY';
}

export const ImportExistingMode = z.enum(['SKIP', 'FILL_EMPTY']);
export type ImportExistingMode = z.infer<typeof ImportExistingMode>;

// ---------- preview (dry run) ----------

export const ImportPreviewColumn = z.object({
  index: z.number().int().min(0),
  header: z.string(),
  samples: z.array(z.string()).max(3),
  /** The field the API suggests (header synonyms), or null. */
  suggestedField: z.string().nullable().optional(),
  autoMatched: z.boolean(),
  /** Passcode-like header: locked to Ignore. */
  neverImported: z.boolean(),
});
export type ImportPreviewColumn = z.infer<typeof ImportPreviewColumn>;

export const ImportStatusValue = z.object({
  value: z.string(),
  rowCount: Count,
  suggestedStatusId: z.string().nullable().optional(),
  /** Reads as finished: Skip row only. */
  closedOnly: z.boolean(),
});
export type ImportStatusValue = z.infer<typeof ImportStatusValue>;

export const CustomerImportCounts = z.object({ create: Count, addDevice: Count, fill: Count, skip: Count, merge: Count, error: Count, warning: Count });
export const TicketImportCounts = z.object({ create: Count, createWithCustomer: Count, skip: Count, error: Count, warning: Count });

/**
 * POST /api/imports/:kind/preview (multipart: `file`, optional `mapping` JSON `[{ index, target }]`, `existingMode`,
 * `statusMapping` JSON `{ [value]: statusId | 'SKIP' }`) → 200. Without `mapping` it only reads the file and
 * auto-maps (counts are then null). Errors: 400 CSV_INVALID, 400 IMPORT_TOO_LARGE (`details { rows, max }`), 400
 * IMPORT_MAPPING_INVALID, 409 IMPORT_IN_PROGRESS, 402 SHOP_READ_ONLY, 403, 404 (flag off for tickets).
 */
export const DataImportPreviewResponse = z.object({
  previewId: z.string(),
  kind: ImportKind,
  fileName: z.string(),
  rowCount: Count,
  expiresAt: IsoDateTime,
  columns: z.array(ImportPreviewColumn),
  statusValues: z.array(ImportStatusValue).optional(),
  counts: z.union([CustomerImportCounts, TicketImportCounts]).nullable(),
  /** Rows that will be written (create + add device + fill / tickets create + createWithCustomer). */
  importableRows: Count.nullable(),
  ticketNumberPreview: z.object({ from: z.string(), to: z.string() }).nullable().optional(),
  encodingConverted: z.boolean(),
});
export type DataImportPreviewResponse = z.infer<typeof DataImportPreviewResponse>;

export const CUSTOMER_ROW_OUTCOMES = ['CREATE', 'ADD_DEVICE', 'FILL', 'SKIP', 'MERGE', 'ERROR'] as const;
export const TICKET_ROW_OUTCOMES = ['CREATE', 'CREATE_WITH_CUSTOMER', 'SKIP_CLOSED', 'SKIP_IMPORTED', 'ERROR'] as const;
export const DataImportRowOutcome = z.enum([...new Set([...CUSTOMER_ROW_OUTCOMES, ...TICKET_ROW_OUTCOMES])] as [string, ...string[]]);
export type DataImportRowOutcome = (typeof CUSTOMER_ROW_OUTCOMES)[number] | (typeof TICKET_ROW_OUTCOMES)[number];

export const ImportRowMessage = z.object({
  field: z.string().nullable().optional(),
  level: z.enum(['error', 'warning']),
  code: z.string(),
  text: z.string(),
  /** "Possible duplicate of Jane Smith": a link to that customer. */
  link: z.object({ label: z.string(), href: z.string() }).nullable().optional(),
});
export type ImportRowMessage = z.infer<typeof ImportRowMessage>;

export const DataImportPreviewRow = z.object({
  rowNumber: z.number().int().min(1),
  outcome: DataImportRowOutcome,
  mergeWithRow: z.number().int().nullable().optional(),
  /** Tickets: SKIP_IMPORTED → "already imported as T-1042". */
  existingTicketLabel: z.string().nullable().optional(),
  existingCustomer: z.object({ id: z.string(), name: z.string(), phone: z.string().nullable() }).nullable().optional(),
  display: z.object({
    name: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    device: z.string().nullable(),
    /** Tickets only. */
    oldRef: z.string().nullable().optional(),
    status: z.string().nullable().optional(),
  }),
  messages: z.array(ImportRowMessage),
});
export type DataImportPreviewRow = z.infer<typeof DataImportPreviewRow>;

export const ImportRowsFilter = z.enum(['problems', 'errors', 'warnings', 'all']);
export type ImportRowsFilter = z.infer<typeof ImportRowsFilter>;

/** GET /api/imports/previews/:previewId/rows?show=&q=&cursor= → 100 rows a page (U22). 410/400 IMPORT_PREVIEW_EXPIRED. */
export const DataImportPreviewRowsResponse = z.object({ rows: z.array(DataImportPreviewRow), nextCursor: z.string().nullable(), total: Count });
export type DataImportPreviewRowsResponse = z.infer<typeof DataImportPreviewRowsResponse>;

/** POST /api/imports/previews/:previewId/commit (Idempotency-Key) → 202. */
export const DataImportCommitResponse = z.object({ batchId: z.string() });
export type DataImportCommitResponse = z.infer<typeof DataImportCommitResponse>;

// ---------- batches ----------

export const ImportBatchStatus = z.enum(['QUEUED', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'UNDOING']);
export type ImportBatchStatus = z.infer<typeof ImportBatchStatus>;
export const IMPORT_ACTIVE_STATUSES: readonly ImportBatchStatus[] = ['QUEUED', 'RUNNING', 'UNDOING'];

export const ImportUndoBlockerCode = z.enum(['CUSTOMERS_USED', 'TICKETS_CHANGED', 'LATER_TICKET', 'READ_ONLY', 'EXPIRED']);
export type ImportUndoBlockerCode = z.infer<typeof ImportUndoBlockerCode>;

export const ImportUndo = z.object({
  allowed: z.boolean(),
  /** completedAt + 7 days; null once undone or never completed. */
  until: IsoDateTime.nullable(),
  blockers: z.array(
    z.object({
      code: ImportUndoBlockerCode,
      count: Count,
      text: z.string(),
      examples: z.array(z.object({ id: z.string(), label: z.string(), href: z.string() })).max(3),
    }),
  ),
});
export type ImportUndo = z.infer<typeof ImportUndo>;

export const ImportBatch = z.object({
  id: z.string(),
  kind: ImportBatchKind,
  status: ImportBatchStatus,
  fileName: z.string(),
  rowCount: Count,
  progressRows: Count,
  createdCount: Count,
  /** Customers: devices added. */
  devicesCount: Count.default(0),
  /** Fill empty fields. */
  updatedCount: Count,
  skippedCount: Count,
  errorCount: Count,
  /** Tickets: customers created from rows. */
  customersCreatedCount: Count.default(0),
  existingMode: ImportExistingMode.nullable(),
  mapping: z.array(z.object({ header: z.string(), target: z.string() })),
  createdByName: z.string(),
  createdAt: IsoDateTime,
  startedAt: IsoDateTime.nullable(),
  completedAt: IsoDateTime.nullable(),
  undoneAt: IsoDateTime.nullable(),
  /** FAILED: rows committed before the stop (Resume continues from there). */
  failedAtRow: z.number().int().nullable().optional(),
  ticketNumberFrom: z.string().nullable(),
  ticketNumberTo: z.string().nullable(),
  undo: ImportUndo,
  version: z.number().int(),
});
export type ImportBatch = z.infer<typeof ImportBatch>;

/** GET /api/imports?cursor= → last 12 months, newest first, 25 a page. */
export const ImportBatchList = z.object({ items: z.array(ImportBatch), nextCursor: z.string().nullable() });
export type ImportBatchList = z.infer<typeof ImportBatchList>;

/** `me.runningImport` (contract ask 17): drives the frame's "import done" toast and the wizard's running state. */
export const MeRunningImport = z.object({ batchId: z.string(), kind: ImportBatchKind, startedByMe: z.boolean(), startedByName: z.string().optional(), startedAt: IsoDateTime.optional() });
export type MeRunningImport = z.infer<typeof MeRunningImport>;

export const IMPORT_PATHS = {
  template: '/api/imports/:kind/template.csv',
  preview: '/api/imports/:kind/preview',
  previewRows: '/api/imports/previews/:previewId/rows',
  previewResult: '/api/imports/previews/:previewId/result.csv',
  commit: '/api/imports/previews/:previewId/commit',
  list: '/api/imports',
  batch: '/api/imports/:batchId',
  errors: '/api/imports/:batchId/errors.csv',
  resume: '/api/imports/:batchId/resume',
  undo: '/api/imports/:batchId/undo',
} as const;

export const IMPORT_ERROR_CODES = [
  'CSV_INVALID',
  'IMPORT_PREVIEW_EXPIRED',
  'IMPORT_MAPPING_INVALID',
  'IMPORT_TOO_LARGE',
  'IMPORT_IN_PROGRESS',
  'IMPORT_UNDO_BLOCKED',
  'IMPORT_UNDO_EXPIRED',
] as const;

/** `details` of 409 IMPORT_UNDO_BLOCKED. */
export const ImportUndoBlockedDetails = z.object({ undo: ImportUndo });
/** `details` of 400 IMPORT_TOO_LARGE. */
export const ImportTooLargeDetails = z.object({ rows: Count.optional(), max: Count.optional(), bytes: Count.optional() });
/** `details` of 409 IMPORT_IN_PROGRESS. */
export const ImportInProgressDetails = z.object({ batchId: z.string() });

// ---------- imported records elsewhere (contract ask 14) ----------

/** Added to `TicketDetail` / `TicketListItem`. */
export const ImportedTicketShape = {
  externalRef: z.string().nullable().optional(),
  importBatchId: z.string().nullable().optional(),
  originalCheckedInAt: IsoDateTime.nullable().optional(),
  importedDeposit: z.object({ amountMinor: z.number().int().min(0), currency: z.string().length(3) }).nullable().optional(),
  intakeRecorded: z.boolean().optional(),
} as const;

/** The "Paid before RepairOS" Other method created by the first ticket import (`PaymentMethod.systemKey`). */
export const PAID_BEFORE_REPAIROS_KEY = 'PAID_BEFORE_REPAIROS' as const;
export const PAID_BEFORE_REPAIROS_LABEL = 'Paid before RepairOS';
