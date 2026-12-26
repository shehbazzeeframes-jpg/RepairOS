import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { z } from 'zod';
import { IsoDateTime } from './common';
import { DEVICE_TYPES, type DeviceTypeValue } from './device-catalogue';
import { luhnValid, normalizeImei, normalizeSerial } from './devices';
import { zonedTimeToUtc } from './due-dates';
import type { CountryCode, CurrencyCode } from './markets';
import { CURRENCY_MINOR_EXPONENT, MAX_ESTIMATE_MINOR, WHOLE_UNIT_CURRENCIES } from './money';
import { normaliseCsvHeader } from './product-csv';

/**
 * Sprint 7 §3: customer + device import (one file, G13) and open-ticket import (G15). Shared by the API (dry run,
 * background commit, undo) and the web wizard (docs/screens/sprint7.md §8, contract asks 14–17).
 *
 * Rules that live here (pure, unit-tested per market): limits, template columns, field labels and groups, header
 * synonyms, passcode header detection, closed-status synonyms, date order per market, and the cell parsers (phone,
 * IMEI, dates, money, consent). Matching against the shop's data is the API's job.
 */

// ---------- Kinds, limits ----------

/** URL kind (`/api/imports/:kind/...`). */
export const IMPORT_KINDS = ['customers', 'tickets'] as const;
export const ImportKindParam = z.enum(IMPORT_KINDS);
export type ImportKindParam = z.infer<typeof ImportKindParam>;

/** Stored kind (`import_batches.kind`). */
export const ImportBatchKind = z.enum(['CUSTOMERS', 'TICKETS']);
export type ImportBatchKind = z.infer<typeof ImportBatchKind>;
export const importBatchKindOf = (k: ImportKindParam): ImportBatchKind => (k === 'customers' ? 'CUSTOMERS' : 'TICKETS');
export const importKindParamOf = (k: ImportBatchKind): ImportKindParam => (k === 'CUSTOMERS' ? 'customers' : 'tickets');

/** ≤ 4 MB (Vercel body limit) for both kinds (IM3.4, IM4.3). */
export const IMPORT_MAX_BYTES = 4 * 1024 * 1024;
export const IMPORT_MAX_ROWS: Record<ImportKindParam, number> = { customers: 20_000, tickets: 2_000 };
/** Rows per background chunk; each chunk is one transaction (G16). */
export const IMPORT_CHUNK_ROWS = 500;
/** Undo is offered for 7 days after completion (G17); batch rows are purged after the same period. */
export const IMPORT_UNDO_DAYS = 7;
export const IMPORT_ROW_RETENTION_DAYS = 7;
/** Dry-run rows per page (GET …/previews/:id/rows). */
export const IMPORT_PREVIEW_PAGE_SIZE = 100;
/**
 * Sprint 7 review S5: a QUEUED or RUNNING batch that has not changed for this long is "stuck" (its job was lost, or
 * the function running it was killed): the owner can retry or cancel it, and the sweeper re-enqueues it.
 */
export const IMPORT_STUCK_MINUTES = 10;
/** The same for an UNDOING batch (undo chunks are bigger). */
export const IMPORT_UNDO_STUCK_MINUTES = 15;
/** Undo deletes at most this many customers (with their devices) per transaction (S5: fits the function limit). */
export const IMPORT_UNDO_CHUNK = 1000;
/** BullMQ queue and job name of import steps (the API's ImportWorker consumes it; apps/worker's sweeper adds to it). */
export const IMPORT_QUEUE_NAME = 'import';
export const IMPORT_JOB_NAME = 'import-batch';
export const IMPORT_JOB_OPTIONS = { attempts: 3, backoff: { type: 'exponential' as const, delay: 5000 }, removeOnComplete: 100, removeOnFail: 500 };
/** Max distinct `status` values in a ticket file (each needs a mapping). */
export const MAX_IMPORT_STATUS_VALUES = 100;

/** Key of the system "Paid before RepairOS" Other payment method (IM4.8, contract ask 14). */
export const PAID_BEFORE_REPAIROS_METHOD_KEY = 'PAID_BEFORE_REPAIROS';
export const PAID_BEFORE_REPAIROS_METHOD_ID = 'paid_before_repairos';
export const PAID_BEFORE_REPAIROS_LABEL = 'Paid before RepairOS';

/** Text of the line an `estimate` becomes (IM4.7). */
export const IMPORTED_ESTIMATE_LINE_DESCRIPTION = 'Estimate from previous system';

// ---------- Columns and fields ----------

/** Template columns, in order (IM3.2). */
export const CUSTOMER_IMPORT_COLUMNS = [
  'first_name',
  'last_name',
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
/** Fields a customer file column can be matched to: the template columns plus "Full name (split)" (IM3.5). */
export const CUSTOMER_IMPORT_FIELDS = [...CUSTOMER_IMPORT_COLUMNS, 'full_name'] as const;
export type CustomerImportField = (typeof CUSTOMER_IMPORT_FIELDS)[number];

/** Template columns, in order (IM4.2). */
export const TICKET_IMPORT_COLUMNS = [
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
export const TICKET_IMPORT_FIELDS = TICKET_IMPORT_COLUMNS;
export type TicketImportField = (typeof TICKET_IMPORT_FIELDS)[number];

export type ImportField = CustomerImportField | TicketImportField;

export const IMPORT_FIELDS: Record<ImportKindParam, readonly ImportField[]> = { customers: CUSTOMER_IMPORT_FIELDS, tickets: TICKET_IMPORT_FIELDS };

/** "Import as" labels (screens §8.4, §8.5). */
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

export const IMPORT_FIELD_LABELS: Record<ImportKindParam, Record<string, string>> = {
  customers: CUSTOMER_IMPORT_FIELD_LABELS,
  tickets: TICKET_IMPORT_FIELD_LABELS,
};

/** Selector groups ("Customer", "Device", "Repair"); Ignore is always offered last. */
export const IMPORT_FIELD_GROUPS: Record<ImportKindParam, readonly { key: 'customer' | 'device' | 'repair'; label: string; fields: readonly ImportField[] }[]> = {
  customers: [
    {
      key: 'customer',
      label: 'Customer',
      fields: ['first_name', 'last_name', 'full_name', 'company', 'phone', 'phone_2', 'email', 'address_line1', 'address_line2', 'city', 'region', 'postcode', 'country', 'notes', 'marketing_consent', 'marketing_consent_date', 'external_id'],
    },
    { key: 'device', label: 'Device', fields: ['device_type', 'device_brand', 'device_model', 'imei', 'serial', 'device_color', 'device_notes'] },
  ],
  tickets: [
    { key: 'repair', label: 'Repair', fields: ['external_ref', 'checked_in_at', 'due_at', 'status', 'problem', 'accessories', 'condition_notes', 'internal_note', 'assigned_to_email', 'estimate', 'deposit_paid', 'priority'] },
    { key: 'customer', label: 'Customer', fields: ['customer_external_id', 'customer_name', 'customer_phone', 'customer_email'] },
    { key: 'device', label: 'Device', fields: ['device_type', 'device_brand', 'device_model', 'imei', 'serial'] },
  ],
};

/**
 * Header synonyms (IM3.5), compared after `normaliseCsvHeader`. Generic spreadsheet wording plus the public customer /
 * ticket export headers of RepairDesk, RepairShopr, Square, Shopify POS and Lightspeed. A pilot's new format is a
 * one-line addition here (IM5.4). Exact field names ("first_name" → "first name") always match first.
 */
export const CUSTOMER_IMPORT_HEADER_SYNONYMS: Record<CustomerImportField, readonly string[]> = {
  first_name: ['first name', 'firstname', 'given name', 'forename', 'customer first name', 'first'],
  last_name: ['last name', 'lastname', 'surname', 'family name', 'customer last name', 'last'],
  full_name: ['full name', 'name', 'customer name', 'customer', 'contact name', 'display name', 'client name', 'client', 'customer full name'],
  company: ['company', 'company name', 'business', 'business name', 'organisation', 'organization', 'organization name', 'business customer'],
  phone: ['phone', 'mobile', 'cell', 'tel', 'telephone', 'phone number', 'mobile number', 'mobile phone', 'cell phone', 'primary phone', 'contact number', 'phone 1', 'mobile 1', 'default address phone', 'sms number'],
  phone_2: ['phone 2', 'secondary phone', 'other phone', 'home phone', 'work phone', 'landline', 'alternate phone', 'alternative phone', 'mobile 2', 'office phone'],
  email: ['email', 'e mail', 'email address', 'customer email', 'mail'],
  address_line1: ['address', 'address line 1', 'address 1', 'street', 'street address', 'address1', 'billing address 1', 'default address address1', 'street address 1'],
  address_line2: ['address line 2', 'address 2', 'address2', 'billing address 2', 'default address address2', 'street address 2', 'apartment'],
  city: ['city', 'town', 'billing city', 'default address city', 'locality'],
  region: ['region', 'state', 'county', 'province', 'state province', 'billing state', 'default address province code', 'province code', 'state code'],
  postcode: ['postcode', 'post code', 'zip', 'zip code', 'postal code', 'zipcode', 'billing zip', 'default address zip'],
  country: ['country', 'country code', 'billing country', 'default address country code'],
  notes: ['notes', 'note', 'comments', 'comment', 'customer notes', 'customer note'],
  marketing_consent: ['marketing consent', 'accepts marketing', 'accepts email marketing', 'accepts sms marketing', 'email opt in', 'marketing opt in', 'newsletter', 'subscribed', 'opt in', 'email subscription status'],
  marketing_consent_date: ['consent date', 'marketing consent date', 'accepts marketing updated at', 'opt in date', 'subscribed at'],
  external_id: ['external id', 'customer id', 'id', 'customer number', 'customer no', 'account number', 'customer code', 'reference id'],
  device_type: ['device type', 'device category', 'type', 'category'],
  device_brand: ['brand', 'manufacturer', 'make', 'device brand', 'device manufacturer'],
  device_model: ['model', 'device model', 'device', 'device name', 'asset name'],
  imei: ['imei', 'imei number', 'imei 1', 'imei1', 'device imei'],
  serial: ['serial', 'serial number', 'serial no', 'sn', 'device serial', 'asset serial'],
  device_color: ['colour', 'color', 'device colour', 'device color'],
  device_notes: ['device notes', 'device note', 'asset notes'],
};

export const TICKET_IMPORT_HEADER_SYNONYMS: Record<TicketImportField, readonly string[]> = {
  external_ref: ['ticket number', 'ticket no', 'ticket', 'ticket id', 'job number', 'job no', 'job', 'order number', 'ref', 'reference', 'repair number', 'work order', 'work order number', 'ticket num'],
  checked_in_at: ['checked in', 'check in date', 'check in', 'created', 'created at', 'created date', 'date created', 'date in', 'received', 'received date', 'drop off date', 'date'],
  due_at: ['due', 'due date', 'due at', 'promised date', 'estimated completion', 'eta', 'due on'],
  status: ['status', 'ticket status', 'repair status', 'state'],
  customer_external_id: ['customer id', 'customer number', 'customer external id', 'customer no', 'external id'],
  customer_name: ['customer name', 'customer', 'name', 'full name', 'client', 'client name', 'contact name'],
  customer_phone: ['phone', 'mobile', 'customer phone', 'customer mobile', 'cell', 'telephone', 'contact number', 'phone number'],
  customer_email: ['email', 'customer email', 'e mail', 'email address'],
  device_type: ['device type', 'device category', 'type', 'category'],
  device_brand: ['brand', 'manufacturer', 'make', 'device brand'],
  device_model: ['model', 'device model', 'device', 'device name', 'asset name'],
  imei: ['imei', 'imei number', 'imei 1', 'imei1', 'device imei'],
  serial: ['serial', 'serial number', 'serial no', 'sn', 'device serial'],
  problem: ['problem', 'issue', 'issues', 'fault', 'problem description', 'description', 'repair', 'task', 'subject', 'issue description', 'diagnosis'],
  accessories: ['accessories', 'items left', 'included items', 'accessory'],
  condition_notes: ['condition', 'condition notes', 'pre condition', 'device condition', 'precondition'],
  internal_note: ['internal note', 'internal notes', 'notes', 'note', 'comments', 'comment', 'private note'],
  assigned_to_email: ['assigned to', 'technician', 'technician email', 'assignee', 'assigned to email', 'assigned', 'tech'],
  estimate: ['estimate', 'estimated cost', 'quote', 'price', 'total', 'amount', 'estimated price'],
  deposit_paid: ['deposit', 'deposit paid', 'amount paid', 'paid', 'advance', 'prepaid'],
  priority: ['priority', 'urgent', 'urgency'],
};

export const IMPORT_HEADER_SYNONYMS: Record<ImportKindParam, Record<string, readonly string[]>> = {
  customers: CUSTOMER_IMPORT_HEADER_SYNONYMS,
  tickets: TICKET_IMPORT_HEADER_SYNONYMS,
};

// ---------- Passcodes, closed statuses ----------

/**
 * Header words that mark a passcode column (§3.1): never imported, the Selector is locked on Ignore with
 * `PASSCODE_COLUMN_MESSAGE`. Matched as whole words of the normalised header ("Device PIN", "unlock_code").
 */
export const PASSCODE_HEADER_WORDS = ['passcode', 'pin', 'pattern', 'password', 'passwd', 'unlock code', 'lock code', 'pass code', 'screen lock', 'pincode'] as const;
export const PASSCODE_COLUMN_MESSAGE = "Passcodes aren't imported. Ask the customer at the counter.";

export function isPasscodeHeader(header: string): boolean {
  const n = ` ${normaliseCsvHeader(header)} `;
  return PASSCODE_HEADER_WORDS.some((w) => n.includes(` ${w} `));
}

/**
 * Status values that read as finished (IM4.4, contract ask 16): they can only map to Skip row ("Only repairs still in
 * the shop are imported"). Compared after `normaliseCsvHeader`.
 */
export const CLOSED_STATUS_SYNONYMS = [
  'completed',
  'complete',
  'done',
  'finished',
  'picked up',
  'pickedup',
  'collected',
  'delivered',
  'cancelled',
  'canceled',
  'closed',
  'refunded',
  'returned',
  'resolved',
  'paid',
  'invoiced',
  'archived',
  'void',
  'voided',
] as const;

export function isClosedStatusValue(value: string): boolean {
  return (CLOSED_STATUS_SYNONYMS as readonly string[]).includes(normaliseCsvHeader(value));
}

/** Map key of an empty `status` cell (screens: one row "(empty)", default the shop's first Open status). */
export const EMPTY_STATUS_VALUE = '';
/** Normalised map key of a status value ("Awaiting Parts " → "awaiting parts"). */
export const statusValueKey = (v: string) => normaliseCsvHeader(v);

// ---------- Mapping ----------

export const ImportFieldTarget = z.union([z.enum([...CUSTOMER_IMPORT_FIELDS, ...TICKET_IMPORT_COLUMNS] as [string, ...string[]]), z.literal('IGNORE')]);
export type ImportFieldTarget = ImportField | 'IGNORE';

/** One file column → a field (or Ignore). `index` is the 0-based column position in the file. */
export const ImportMappingColumn = z.object({ index: z.number().int().min(0).max(199), header: z.string().max(200), field: ImportFieldTarget }).strict();
export type ImportMappingColumn = { index: number; header: string; field: ImportFieldTarget };
export const ImportMapping = z.array(ImportMappingColumn).max(200);
export type ImportMapping = ImportMappingColumn[];

/** Problems that block the dry run (shown on Match columns; the preview then has no rows). */
export function importMappingProblems(kind: ImportKindParam, mapping: readonly ImportMappingColumn[]): string[] {
  const problems: string[] = [];
  const allowed = new Set<string>(IMPORT_FIELDS[kind]);
  const used = new Map<string, string>();
  for (const c of mapping) {
    if (c.field === 'IGNORE') continue;
    if (!allowed.has(c.field)) {
      problems.push(`“${c.header}” can't be imported as ${c.field}`);
      continue;
    }
    if (isPasscodeHeader(c.header)) {
      problems.push(PASSCODE_COLUMN_MESSAGE);
      continue;
    }
    const prior = used.get(c.field);
    if (prior !== undefined) problems.push(`${IMPORT_FIELD_LABELS[kind][c.field]} is already used by “${prior}”`);
    else used.set(c.field, c.header);
  }
  if (kind === 'customers') {
    const nameOrPhone = ['first_name', 'last_name', 'full_name', 'company', 'phone', 'phone_2'].some((f) => used.has(f));
    if (!nameOrPhone) problems.push('Match a name or a phone column to continue.');
    if (used.has('full_name') && (used.has('first_name') || used.has('last_name'))) problems.push('Use either Full name or First name / Last name, not both.');
  } else if (!used.has('external_ref') || !used.has('problem')) {
    problems.push('Match the old ticket number and problem columns to continue.');
  }
  return [...new Set(problems)];
}

/**
 * Auto-matching (IM3.5): exact field name first, then synonyms; first header wins per field; passcode headers are
 * always Ignore; anything else Ignore. Pure.
 */
export function autoMapImport(kind: ImportKindParam, headers: readonly string[]): ImportMapping {
  const fields = kind === 'customers' ? CUSTOMER_IMPORT_FIELDS : TICKET_IMPORT_FIELDS;
  const synonyms = IMPORT_HEADER_SYNONYMS[kind];
  const used = new Set<string>();
  const norm = headers.map(normaliseCsvHeader);
  const out: ImportMapping = headers.map((header, index) => ({ index, header, field: 'IGNORE' }));
  const pass = (match: (n: string, f: string) => boolean) => {
    norm.forEach((n, i) => {
      if (out[i]!.field !== 'IGNORE' || isPasscodeHeader(headers[i]!)) return;
      for (const f of fields) {
        if (!used.has(f) && match(n, f)) {
          out[i]!.field = f;
          used.add(f);
          return;
        }
      }
    });
  };
  pass((n, f) => n === f.replace(/_/g, ' '));
  pass((n, f) => synonyms[f]!.includes(n));
  // A file with both a "Name" and first/last columns: drop full_name (the split columns win).
  if (kind === 'customers' && used.has('full_name') && (used.has('first_name') || used.has('last_name'))) {
    for (const c of out) if (c.field === 'full_name') c.field = 'IGNORE';
  }
  return out;
}

// ---------- Cell parsing ----------

/** A message on a row (value-free text: safe to keep in the batch history and the error CSV). */
export const ImportMessageLevel = z.enum(['error', 'warning']);
export const ImportMessage = z.object({
  field: z.string().nullable(),
  level: ImportMessageLevel,
  /** Stable code for the UI (e.g. PHONE_INVALID, IMEI_EXCEL, POSSIBLE_DUPLICATE). */
  code: z.string(),
  text: z.string(),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

const COUNTRY_NAMES: Record<CountryCode, string> = { US: 'the US', GB: 'the UK', PK: 'Pakistan' };

/**
 * Phone cell → E.164 with the shop's country as the default region (IM3 rules). `+` numbers of any country are
 * accepted when valid; PK `03xx…` becomes `+923xx…`. Null when empty or invalid (`valid: false`).
 */
export function parseImportPhone(raw: string, country: CountryCode): { e164: string | null; valid: boolean } {
  const s = raw.trim();
  if (!s) return { e164: null, valid: true };
  if (/^[+\d][\d.]*E\+?\d+$/i.test(s.replace(/\s/g, ''))) return { e164: null, valid: false };
  const cleaned = s.replace(/^00/, '+');
  const p = parsePhoneNumberFromString(cleaned, country);
  return p && p.isValid() ? { e164: p.number, valid: true } : { e164: null, valid: false };
}

export const phoneInvalidText = (country: CountryCode) => `isn't a valid number for ${COUNTRY_NAMES[country]}`;

/**
 * IMEI cell (IM3 rules): digits only after removing spaces/dashes; Excel scientific notation (`3.52E+14`) → error
 * "Excel shortened this number"; not 15 digits → error; Luhn fails → warning, kept as typed.
 */
export function parseImportImei(raw: string): { imei: string | null; error?: { code: string; text: string }; warning?: { code: string; text: string } } {
  const s = raw.trim();
  if (!s) return { imei: null };
  if (/^\d+(\.\d+)?E\+?\d+$/i.test(s.replace(/\s/g, ''))) {
    return { imei: null, error: { code: 'IMEI_EXCEL', text: 'Excel shortened this number. Format the column as text.' } };
  }
  const digits = normalizeImei(s);
  if (!/^\d+$/.test(digits)) return { imei: null, error: { code: 'IMEI_INVALID', text: 'Use the 15 digits of the IMEI.' } };
  if (digits.length !== 15) return { imei: null, error: { code: 'IMEI_LENGTH', text: 'An IMEI has 15 digits.' } };
  if (!luhnValid(digits)) return { imei: digits, warning: { code: 'IMEI_CHECK_DIGIT', text: "The check digit doesn't match: kept as typed." } };
  return { imei: digits };
}

/** Serial cell: as Sprint 2 (`normalizeSerial`), invalid → null with `valid: false`. */
export function parseImportSerial(raw: string): { serial: string | null; valid: boolean } {
  const s = raw.trim();
  if (!s) return { serial: null, valid: true };
  const n = normalizeSerial(s);
  return { serial: n, valid: n !== null };
}

/** Only `yes` / `true` / `1` (and `y`, `subscribed`) count as consent (IM3 rules, G18). */
export function parseImportConsent(raw: string): boolean {
  return ['yes', 'y', 'true', '1', 'subscribed', 'opted in'].includes(raw.trim().toLowerCase());
}

/** "Mary Ann Smith" → Mary Ann · Smith (split on the last space, IM3.5); one word → first name only. */
export function splitFullName(raw: string): { firstName: string | null; lastName: string | null } {
  const s = raw.trim().replace(/\s+/g, ' ');
  if (!s) return { firstName: null, lastName: null };
  const i = s.lastIndexOf(' ');
  return i < 0 ? { firstName: s, lastName: null } : { firstName: s.slice(0, i), lastName: s.slice(i + 1) };
}

const DEVICE_TYPE_WORDS: Record<DeviceTypeValue, readonly string[]> = {
  PHONE: ['phone', 'mobile', 'smartphone', 'cell', 'cell phone', 'iphone', 'android', 'mobile phone'],
  TABLET: ['tablet', 'ipad', 'tab'],
  LAPTOP: ['laptop', 'notebook', 'macbook', 'chromebook'],
  DESKTOP: ['desktop', 'computer', 'pc', 'imac', 'tower', 'all in one'],
  CONSOLE: ['console', 'game console', 'playstation', 'ps4', 'ps5', 'xbox', 'nintendo', 'switch', 'gaming console'],
  WATCH: ['watch', 'smartwatch', 'apple watch', 'smart watch'],
  OTHER: ['other'],
};

/** Device type cell → one of the shop's device types; unknown → OTHER with `known: false` (warning). */
export function parseImportDeviceType(raw: string): { type: DeviceTypeValue | null; known: boolean } {
  const n = normaliseCsvHeader(raw);
  if (!n) return { type: null, known: true };
  for (const t of DEVICE_TYPES) if (n === t.toLowerCase() || DEVICE_TYPE_WORDS[t].includes(n)) return { type: t, known: true };
  return { type: 'OTHER', known: false };
}

/** Date order per market (US MM/DD/YYYY, UK and PK DD/MM/YYYY; §3.5). */
export type ImportDateOrder = 'MDY' | 'DMY';
export function importDateOrder(country: CountryCode): ImportDateOrder {
  return country === 'US' ? 'MDY' : 'DMY';
}
/** "MM/DD/YYYY" / "DD/MM/YYYY", for the "Dates are read as…" line. */
export function importDateFormatLabel(country: CountryCode): string {
  return importDateOrder(country) === 'MDY' ? 'MM/DD/YYYY' : 'DD/MM/YYYY';
}

/**
 * A date cell (§3.5): `YYYY-MM-DD`, `YYYY-MM-DD HH:mm` (also `T` and `:ss`), or the shop's locale order with `/`, `.` or
 * `-` (+ optional `HH:mm`). A value that is only valid in the other order ("25/12/2026" in a US shop) is an error,
 * never guessed. Times without a zone are shop-local. Returns the UTC instant and whether a time was given.
 */
export function parseImportDate(
  raw: string,
  country: CountryCode,
  timeZone: string,
): { ok: true; at: Date; date: string; time: string | null } | { ok: false; code: 'DATE_INVALID' | 'DATE_ORDER'; text: string } {
  const s = raw.trim();
  const label = importDateFormatLabel(country);
  const bad = { ok: false as const, code: 'DATE_INVALID' as const, text: `Use YYYY-MM-DD or ${label}` };
  let y: number;
  let m: number;
  let d: number;
  let rest: string | undefined;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](.+))?$/.exec(s);
  const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T](.+))?$/.exec(s);
  if (iso) {
    [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    rest = iso[4];
  } else if (local) {
    const a = Number(local[1]);
    const b = Number(local[2]);
    y = Number(local[3]);
    rest = local[4];
    const mdy = importDateOrder(country) === 'MDY';
    [m, d] = mdy ? [a, b] : [b, a];
    const validInOrder = m >= 1 && m <= 12 && d >= 1 && d <= 31;
    const validOther = (mdy ? b : a) >= 1 && (mdy ? b : a) <= 12 && (mdy ? a : b) <= 31;
    if (!validInOrder && validOther) return { ok: false, code: 'DATE_ORDER', text: `Dates are read as ${label}; this one only works the other way round` };
  } else return bad;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return bad;
  const date = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const probe = new Date(`${date}T00:00:00Z`);
  if (probe.getUTCMonth() + 1 !== m || probe.getUTCDate() !== d) return bad;
  let time: string | null = null;
  if (rest !== undefined) {
    const t = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?\s*(am|pm)?$/i.exec(rest.trim());
    if (!t) return bad;
    let h = Number(t[1]);
    const min = Number(t[2]);
    const ampm = t[3]?.toLowerCase();
    if (ampm) {
      if (h < 1 || h > 12) return bad;
      h = (h % 12) + (ampm === 'pm' ? 12 : 0);
    }
    if (h > 23 || min > 59) return bad;
    time = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  }
  return { ok: true, at: zonedTimeToUtc(date, time ?? '00:00', timeZone), date, time };
}

/**
 * Money cell in major units (`estimate`, `deposit_paid`): currency symbols and thousands separators allowed; PKR
 * decimals are rounded half-up to whole rupees with `rounded: true` (Sprint 4 rule). ≤ 1,000,000.
 */
export function parseImportMoney(raw: string, currency: CurrencyCode): { minor: number | null; rounded: boolean; error: string | null } {
  const s = raw.trim().replace(/[\s,]/g, '').replace(/^(Rs\.?|PKR|USD|GBP|\$|£)/i, '');
  if (!s) return { minor: null, rounded: false, error: null };
  if (!/^\d{1,7}(\.\d{1,4})?$/.test(s)) return { minor: null, rounded: false, error: 'is not an amount' };
  const [whole = '0', frac = ''] = s.split('.');
  const exp = CURRENCY_MINOR_EXPONENT[currency];
  const padded = frac.padEnd(exp + 1, '0');
  let minor = Number(whole) * 10 ** exp + Number(padded.slice(0, exp) || '0');
  if (Number(padded[exp]) >= 5) minor += 1;
  let rounded = false;
  if (WHOLE_UNIT_CURRENCIES.includes(currency)) {
    const r = Math.round(minor / 100) * 100;
    rounded = r !== minor || /\.\d*[1-9]/.test(s);
    minor = r;
  }
  if (minor > MAX_ESTIMATE_MINOR) return { minor: null, rounded: false, error: 'is more than 1,000,000' };
  return { minor, rounded, error: null };
}

/** `priority` cell: urgent / high / yes / 1 → URGENT, anything else NORMAL. */
export function parseImportPriority(raw: string): 'NORMAL' | 'URGENT' {
  return ['urgent', 'high', 'yes', 'y', '1', 'true', 'asap', 'rush'].includes(raw.trim().toLowerCase()) ? 'URGENT' : 'NORMAL';
}

/** `external_ref` cell: trimmed, a leading "#" dropped ("#4512" → "4512"); 1–40 characters. */
export function normaliseExternalRef(raw: string): string {
  return raw.trim().replace(/^#\s*/, '');
}

// ---------- Templates ----------

/** Template example rows per market (IM3.2): fictional numbers only. */
export const CUSTOMER_IMPORT_TEMPLATE_ROWS: Record<CountryCode, readonly Partial<Record<CustomerImportField, string>>[]> = {
  US: [
    { first_name: 'Jane', last_name: 'Smith', phone: '(212) 555-0123', email: 'jane.smith@example.com', address_line1: '12 Main St', city: 'New York', region: 'NY', postcode: '10001', country: 'US', marketing_consent: 'yes', marketing_consent_date: '2025-03-04', external_id: 'C-1001', device_type: 'phone', device_brand: 'Apple', device_model: 'iPhone 13', imei: '356938035643809', device_color: 'Blue' },
    { external_id: 'C-1001', device_type: 'tablet', device_brand: 'Apple', device_model: 'iPad Air', serial: 'DMPXK2ABCD12' },
    { company: 'Acme Plumbing', first_name: 'Raj', last_name: 'Patel', phone: '+1 212 555 0188', email: 'office@acme.example', notes: 'Business account', marketing_consent: 'no', external_id: 'C-1002' },
  ],
  GB: [
    { first_name: 'Oliver', last_name: 'Jones', phone: '07400 123456', email: 'oliver.jones@example.co.uk', address_line1: '1 High Street', city: 'London', region: 'Greater London', postcode: 'NW1 8AB', country: 'GB', marketing_consent: 'yes', marketing_consent_date: '04/03/2025', external_id: 'C-2001', device_type: 'phone', device_brand: 'Samsung', device_model: 'Galaxy S22', imei: '356938035643809' },
    { external_id: 'C-2001', device_type: 'laptop', device_brand: 'Apple', device_model: 'MacBook Air M1', serial: 'C02XK2ABCD12' },
    { first_name: 'Amelia', last_name: 'Brown', phone: '+44 7400 123457', marketing_consent: 'no', external_id: 'C-2002' },
  ],
  PK: [
    { first_name: 'Ali', last_name: 'Khan', phone: '0300 1234567', email: 'ali.khan@example.pk', address_line1: 'House 5, Street 2', city: 'Lahore', region: 'Punjab', postcode: '54000', country: 'PK', marketing_consent: 'yes', marketing_consent_date: '04/03/2025', external_id: 'C-3001', device_type: 'phone', device_brand: 'Samsung', device_model: 'Galaxy A54', imei: '356938035643809' },
    { external_id: 'C-3001', device_type: 'phone', device_brand: 'Xiaomi', device_model: 'Redmi Note 12' },
    { first_name: 'Sara', last_name: 'Ahmed', phone: '+92 321 7654321', marketing_consent: 'no', external_id: 'C-3002' },
  ],
};

export const TICKET_IMPORT_TEMPLATE_ROWS: Record<CountryCode, readonly Partial<Record<TicketImportField, string>>[]> = {
  US: [
    { external_ref: '4512', checked_in_at: '12/14/2026 10:30', due_at: '12/20/2026', status: 'In repair', customer_external_id: 'C-1001', customer_name: 'Jane Smith', customer_phone: '(212) 555-0123', device_type: 'phone', device_brand: 'Apple', device_model: 'iPhone 13', imei: '356938035643809', problem: 'Cracked screen', accessories: 'Case', condition_notes: 'Scratches on back', internal_note: 'Screen ordered', assigned_to_email: '', estimate: '199.00', deposit_paid: '20.00', priority: 'normal' },
    { external_ref: '4519', checked_in_at: '2026-12-18', status: 'Awaiting parts', customer_name: 'Raj Patel', customer_phone: '+1 212 555 0188', device_type: 'laptop', device_brand: 'Dell', device_model: 'XPS 13', problem: 'Battery does not charge', priority: 'urgent' },
  ],
  GB: [
    { external_ref: '4512', checked_in_at: '14/12/2026 10:30', due_at: '20/12/2026', status: 'In repair', customer_external_id: 'C-2001', customer_name: 'Oliver Jones', customer_phone: '07400 123456', device_type: 'phone', device_brand: 'Samsung', device_model: 'Galaxy S22', imei: '356938035643809', problem: 'Cracked screen', accessories: 'Charger', estimate: '179.00', deposit_paid: '20.00', priority: 'normal' },
    { external_ref: '4519', checked_in_at: '2026-12-18', status: 'Awaiting parts', customer_name: 'Amelia Brown', customer_phone: '+44 7400 123457', device_type: 'laptop', device_brand: 'Apple', device_model: 'MacBook Air M1', problem: 'Keyboard not working', priority: 'urgent' },
  ],
  PK: [
    { external_ref: '4512', checked_in_at: '14/12/2026 10:30', due_at: '20/12/2026', status: 'In repair', customer_external_id: 'C-3001', customer_name: 'Ali Khan', customer_phone: '0300 1234567', device_type: 'phone', device_brand: 'Samsung', device_model: 'Galaxy A54', imei: '356938035643809', problem: 'Screen replacement', estimate: '24999', deposit_paid: '5000', priority: 'normal' },
    { external_ref: '4519', checked_in_at: '2026-12-18', status: 'Awaiting parts', customer_name: 'Sara Ahmed', customer_phone: '+92 321 7654321', device_type: 'phone', device_brand: 'Xiaomi', device_model: 'Redmi Note 12', problem: 'Charging port', priority: 'urgent' },
  ],
};

export const importTemplateFilename = (kind: ImportKindParam) => `repairos-${kind}-template.csv`;
export const importDryRunFilename = (kind: ImportKindParam, localDate: string) => `repairos-${kind}-dry-run-${localDate}.csv`;
export const importErrorsFilename = (kind: ImportKindParam, localDate: string) => `repairos-${kind}-import-errors-${localDate}.csv`;

// ---------- Outcomes ----------

/** Customer rows (IM3.7). ADD_DEVICE = device added to an existing customer (Skip mode keeps the customer as is). */
export const CustomerImportOutcome = z.enum(['CREATE', 'ADD_DEVICE', 'FILL', 'SKIP', 'MERGE', 'ERROR']);
export type CustomerImportOutcome = z.infer<typeof CustomerImportOutcome>;
/** Ticket rows (screens §0.3). SKIP carries `skipReason`. */
export const TicketImportOutcome = z.enum(['CREATE', 'CREATE_WITH_CUSTOMER', 'SKIP', 'ERROR']);
export type TicketImportOutcome = z.infer<typeof TicketImportOutcome>;
export const DataImportRowOutcome = z.enum(['CREATE', 'ADD_DEVICE', 'FILL', 'SKIP', 'MERGE', 'ERROR', 'CREATE_WITH_CUSTOMER']);
export type DataImportRowOutcome = z.infer<typeof DataImportRowOutcome>;

export const ImportSkipReason = z.enum(['EXISTS', 'CLOSED_STATUS', 'ALREADY_IMPORTED']);
export type ImportSkipReason = z.infer<typeof ImportSkipReason>;

export const ImportExistingMode = z.enum(['SKIP', 'FILL_EMPTY']);
export type ImportExistingMode = z.infer<typeof ImportExistingMode>;

/** Status mapping: normalised status value (`statusValueKey`, "" for empty) → shop status id or "SKIP". */
export const ImportStatusMapping = z.record(z.string().max(120), z.string().min(1).max(64)).refine((m) => Object.keys(m).length <= MAX_IMPORT_STATUS_VALUES, {
  message: `Up to ${MAX_IMPORT_STATUS_VALUES} status values`,
});
export type ImportStatusMapping = z.infer<typeof ImportStatusMapping>;
export const IMPORT_STATUS_SKIP = 'SKIP';

// ---------- Preview ----------

/**
 * Multipart text fields of POST /api/imports/:kind/preview (next to `file`). `mapping` is a JSON `ImportMapping`
 * (omitted → auto-mapping); `statusMapping` a JSON `ImportStatusMapping` (tickets; omitted → suggestions, and values
 * without a suggestion block the dry run). Bad JSON / unknown column index → 400 IMPORT_MAPPING_INVALID.
 */
export const ImportPreviewFields = z.object({
  mapping: z.string().max(30_000).optional(),
  existingMode: ImportExistingMode.default('SKIP'),
  statusMapping: z.string().max(30_000).optional(),
});
export type ImportPreviewFields = z.infer<typeof ImportPreviewFields>;

/**
 * POST /api/imports/previews/:previewId/check (JSON) · `data.import` → 200 `DataImportPreviewResponse` (a NEW previewId):
 * the same dry run on the file already uploaded with that preview (no re-upload), e.g. after changing the matching.
 * 410 IMPORT_PREVIEW_EXPIRED when the original preview is gone (upload again).
 */
export const ImportRecheckInput = z
  .object({ mapping: ImportMapping.optional(), existingMode: ImportExistingMode.default('SKIP'), statusMapping: ImportStatusMapping.optional() })
  .strict();
export type ImportRecheckInput = z.input<typeof ImportRecheckInput>;

export const ImportPreviewColumn = z.object({
  index: z.number().int(),
  header: z.string(),
  samples: z.array(z.string()).max(3),
  /** The field this column is matched to now (auto or requested); null = Ignore. */
  field: z.string().nullable(),
  /** The auto-match suggestion (may differ from `field` after the user changed it). */
  suggestedField: z.string().nullable(),
  autoMatched: z.boolean(),
  /** Passcode-like header: locked on Ignore, "Never imported". */
  neverImported: z.boolean(),
});
export type ImportPreviewColumn = z.infer<typeof ImportPreviewColumn>;

export const ImportStatusValue = z.object({
  /** As first written in the file ("" for empty cells, shown as "(empty)"). */
  value: z.string(),
  /** `statusValueKey(value)`: the key to use in `statusMapping`. */
  key: z.string(),
  rowCount: z.number().int(),
  suggestedStatusId: z.string().nullable(),
  /** The mapping applied in this dry run (status id or "SKIP"); null = not chosen (blocks the dry run). */
  mappedTo: z.string().nullable(),
  /** Reads as finished: only "SKIP" is allowed. */
  closedOnly: z.boolean(),
});
export type ImportStatusValue = z.infer<typeof ImportStatusValue>;

export const ImportPreviewCounts = z.object({
  create: z.number().int(),
  addDevice: z.number().int(),
  fill: z.number().int(),
  skip: z.number().int(),
  merge: z.number().int(),
  error: z.number().int(),
  /** Rows with at least one warning (any outcome). */
  warning: z.number().int(),
  /** Tickets: CREATE_WITH_CUSTOMER rows. */
  createWithCustomer: z.number().int(),
  /** Customers: devices that will be created. */
  devices: z.number().int(),
  /** Rows that will write something (everything but SKIP and ERROR). */
  importable: z.number().int(),
});
export type ImportPreviewCounts = z.infer<typeof ImportPreviewCounts>;

/**
 * POST /api/imports/:kind/preview (multipart `file` + `ImportPreviewFields`) · `data.import` → 200. Nothing is written
 * (dry run, §3.3.1); kept 30 minutes in Redis. `mappingProblems` non-empty → rows are not evaluated (counts 0).
 * Errors: 400 CSV_INVALID `{ reason }`, 400 IMPORT_MAPPING_INVALID, 413 FILE_TOO_LARGE, 413 IMPORT_TOO_LARGE
 * `{ rowCount, maxRows }`, 402 SHOP_READ_ONLY, 404 (tickets with `import.openTickets` off).
 */
export const DataImportPreviewResponse = z.object({
  previewId: z.string(),
  kind: ImportKindParam,
  expiresAt: IsoDateTime,
  fileName: z.string(),
  separator: z.enum([',', ';']),
  /** The file was not UTF-8 (Windows-1252) and was converted: show the "check accents" banner. */
  encodingConverted: z.boolean(),
  rowCount: z.number().int(),
  columns: z.array(ImportPreviewColumn),
  mapping: ImportMapping,
  mappingProblems: z.array(z.string()),
  /** File-level notes: passcode columns ignored, full-name split, UK consent proof, phone region, dates order. */
  notices: z.array(z.object({ code: z.string(), level: z.enum(['info', 'warning']), text: z.string() })),
  existingMode: ImportExistingMode,
  /** Tickets only. */
  statusValues: z.array(ImportStatusValue).optional(),
  dateOrder: z.enum(['MDY', 'DMY']),
  counts: ImportPreviewCounts,
  /** Tickets: numbers the import would take if committed now ("T-1043 to T-1210"); null when none. */
  ticketNumberPreview: z.object({ from: z.number().int(), to: z.number().int(), fromLabel: z.string(), toLabel: z.string() }).nullable().optional(),
  /** The commit is allowed (no mapping problems, at least one importable row). */
  canCommit: z.boolean(),
});
export type DataImportPreviewResponse = z.infer<typeof DataImportPreviewResponse>;

export const ImportPreviewShow = z.enum(['problems', 'errors', 'warnings', 'all']);
export type ImportPreviewShow = z.infer<typeof ImportPreviewShow>;

/** GET /api/imports/previews/:previewId/rows?show=&q=&cursor=&limit= · `data.import`. `show` defaults to problems. */
export const DataImportPreviewRowsQuery = z.object({
  show: ImportPreviewShow.default('problems'),
  q: z.string().trim().max(100).optional(),
  /** Opaque (row position). */
  cursor: z.string().regex(/^\d{1,6}$/).optional(),
  limit: z.coerce.number().int().min(1).max(IMPORT_PREVIEW_PAGE_SIZE).default(IMPORT_PREVIEW_PAGE_SIZE),
});
export type DataImportPreviewRowsQuery = z.input<typeof DataImportPreviewRowsQuery>;

export const DataImportPreviewRow = z.object({
  rowNumber: z.number().int(),
  outcome: DataImportRowOutcome,
  skipReason: ImportSkipReason.nullable(),
  /** MERGE: the earlier file row this one joins. */
  mergeWithRow: z.number().int().nullable(),
  /** ADD_DEVICE / FILL / SKIP(EXISTS) / ticket on an existing customer. */
  existingCustomer: z.object({ id: z.string(), name: z.string(), phone: z.string().nullable() }).nullable(),
  /** Ticket SKIP(ALREADY_IMPORTED): the ticket it was imported as. */
  existingTicket: z.object({ id: z.string(), numberLabel: z.string() }).nullable(),
  addsDevice: z.boolean(),
  display: z.object({
    name: z.string().nullable(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    device: z.string().nullable(),
    /** Tickets. */
    externalRef: z.string().nullable(),
    statusName: z.string().nullable(),
  }),
  messages: z.array(ImportMessage),
});
export type DataImportPreviewRow = z.infer<typeof DataImportPreviewRow>;

export const DataImportPreviewRowsResponse = z.object({
  rows: z.array(DataImportPreviewRow),
  nextCursor: z.string().nullable(),
  /** Rows matching `show` + `q`. */
  total: z.number().int(),
});
export type DataImportPreviewRowsResponse = z.infer<typeof DataImportPreviewRowsResponse>;

// ---------- Batches ----------

export const ImportBatchStatus = z.enum(['QUEUED', 'RUNNING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'UNDOING', 'UNDONE']);
export type ImportBatchStatus = z.infer<typeof ImportBatchStatus>;
/** Statuses that block another import / undo in the shop (409 IMPORT_IN_PROGRESS) and that the UI polls. */
export const ACTIVE_IMPORT_STATUSES: readonly ImportBatchStatus[] = ['QUEUED', 'RUNNING', 'UNDOING'];

/** POST /api/imports/previews/:previewId/commit → 202 `{ batchId }` (a repeat of the same preview or key: the same batch). */
export const DataImportCommitResponse = z.object({ batchId: z.string(), status: ImportBatchStatus });
export type DataImportCommitResponse = z.infer<typeof DataImportCommitResponse>;

export const ImportUndoBlockerCode = z.enum(['CUSTOMERS_USED', 'DEVICES_USED', 'TICKETS_CHANGED', 'LATER_TICKET', 'READ_ONLY', 'EXPIRED', 'NOT_COMPLETED']);
export type ImportUndoBlockerCode = z.infer<typeof ImportUndoBlockerCode>;
export const ImportUndoBlocker = z.object({
  code: ImportUndoBlockerCode,
  count: z.number().int(),
  /** Ready-made sentence ("12 customers have new tickets, invoices or messages"). */
  text: z.string(),
  /** Up to 3 links (customer / ticket pages). */
  examples: z.array(z.object({ id: z.string(), label: z.string(), href: z.string() })).max(3),
});
export type ImportUndoBlocker = z.infer<typeof ImportUndoBlocker>;

export const ImportUndoState = z.object({
  allowed: z.boolean(),
  /** completedAt + 7 days (null before completion and after undo). */
  until: IsoDateTime.nullable(),
  blockers: z.array(ImportUndoBlocker),
  /** What undo deletes (for the dialog). */
  deletes: z.object({ customers: z.number().int(), devices: z.number().int(), tickets: z.number().int() }),
});
export type ImportUndoState = z.infer<typeof ImportUndoState>;

export const ImportBatchSummary = z.object({
  id: z.string(),
  kind: ImportKindParam,
  status: ImportBatchStatus,
  fileName: z.string(),
  rowCount: z.number().int(),
  progressRows: z.number().int(),
  createdCount: z.number().int(),
  updatedCount: z.number().int(),
  skippedCount: z.number().int(),
  errorCount: z.number().int(),
  warningCount: z.number().int(),
  mergedCount: z.number().int(),
  /** Customers: devices created. */
  devicesCreatedCount: z.number().int(),
  /** Tickets: customers created from rows. */
  customersCreatedCount: z.number().int(),
  existingMode: ImportExistingMode,
  ticketNumbers: z.object({ from: z.number().int(), to: z.number().int(), fromLabel: z.string(), toLabel: z.string() }).nullable(),
  createdBy: z.object({ userId: z.string(), name: z.string() }),
  createdByName: z.string(),
  createdAt: IsoDateTime,
  startedAt: IsoDateTime.nullable(),
  completedAt: IsoDateTime.nullable(),
  undoneAt: IsoDateTime.nullable(),
  undoneBy: z.object({ userId: z.string(), name: z.string() }).nullable(),
  /** completedAt + 7 days, while not undone (the list's "Until 2 Jan"); the detail's `undo` block says if allowed. */
  undoUntil: IsoDateTime.nullable(),
  /** Null when there are no errors, and once the error rows were purged (`errorsPurged`). */
  errorCsvUrl: z.string().nullable(),
  /**
   * Sprint 7 review N7: the batch's rows (and so its error details) were deleted IMPORT_ROW_RETENTION_DAYS after it
   * finished; GET …/errors.csv is then 410 IMPORT_ERRORS_PURGED.
   */
  errorsPurged: z.boolean().default(false),
  version: z.number().int(),
});
export type ImportBatchSummary = z.infer<typeof ImportBatchSummary>;

/** GET /api/imports/:batchId · `data.import` → 200. Poll every 2 s while QUEUED | RUNNING | UNDOING. */
export const ImportBatchDetail = ImportBatchSummary.extend({
  /** "Columns used" (file column → field). */
  mapping: z.array(z.object({ index: z.number().int(), header: z.string(), field: z.string().nullable() })),
  statusMapping: z.array(z.object({ value: z.string(), statusId: z.string().nullable(), statusName: z.string().nullable() })).nullable(),
  /** FAILED: the batch can continue from the last committed chunk. */
  canResume: z.boolean(),
  /** Fresh undo eligibility (computed on every read once completed). */
  undo: ImportUndoState,
  /** Sprint 7 review N7: "Error details are no longer available (deleted 7 days after the import finished)." or null. */
  errorsNote: z.string().nullable().default(null),
  /**
   * Sprint 7 review S5: QUEUED / RUNNING unchanged for IMPORT_STUCK_MINUTES, or UNDOING for IMPORT_UNDO_STUCK_MINUTES.
   * Then `canRetry` (POST …/retry: the job is sent again) and `canCancel` (POST …/cancel) are true.
   */
  stuck: z.boolean().default(false),
  canRetry: z.boolean().default(false),
  canCancel: z.boolean().default(false),
  /** Sprint 7 review S5: the last problem, ready to show ("Undo was blocked: …", "The import stopped unexpectedly…"). */
  lastError: z.string().nullable().default(null),
});
export type ImportBatchDetail = z.infer<typeof ImportBatchDetail>;

/** GET /api/imports?kind=&cursor=&limit= · `data.import` → newest first, last 12 months. */
export const ImportBatchListQuery = z.object({
  kind: ImportKindParam.optional(),
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ImportBatchListQuery = z.input<typeof ImportBatchListQuery>;
export const ImportBatchListResponse = z.object({ items: z.array(ImportBatchSummary), nextCursor: z.string().nullable() });
export type ImportBatchListResponse = z.infer<typeof ImportBatchListResponse>;

/** `me.runningImport` (contract ask 17): the shop's QUEUED/RUNNING/UNDOING batch, for the frame toast and wizard. */
export const MeRunningImport = z.object({ batchId: z.string(), kind: ImportKindParam, status: ImportBatchStatus, startedByMe: z.boolean() });
export type MeRunningImport = z.infer<typeof MeRunningImport>;

/** Imported-record fields on the ticket DTO (contract ask 14). */
export const TicketImportInfo = z.object({
  externalRef: z.string().nullable(),
  importBatchId: z.string().nullable(),
  originalCheckedInAt: IsoDateTime.nullable(),
  importedDeposit: z.object({ amountMinor: z.number().int(), currency: z.string() }).nullable(),
  /** false for imported tickets: "Intake checklist and signature: not recorded (imported)". */
  intakeRecorded: z.boolean(),
});
export type TicketImportInfo = z.infer<typeof TicketImportInfo>;

export const IMPORT_PATHS = {
  template: '/api/imports/:kind/template.csv',
  preview: '/api/imports/:kind/preview',
  recheck: '/api/imports/previews/:previewId/check',
  previewRows: '/api/imports/previews/:previewId/rows',
  previewResultCsv: '/api/imports/previews/:previewId/result.csv',
  commit: '/api/imports/previews/:previewId/commit',
  list: '/api/imports',
  detail: '/api/imports/:batchId',
  errorsCsv: '/api/imports/:batchId/errors.csv',
  resume: '/api/imports/:batchId/resume',
  undo: '/api/imports/:batchId/undo',
  /** Sprint 7 review S5: a stuck batch's job is sent again (202 detail). */
  retry: '/api/imports/:batchId/retry',
  /** Sprint 7 review S5: a stuck batch is stopped (202 detail): see `ImportCancelOutcome`. */
  cancel: '/api/imports/:batchId/cancel',
} as const;

/**
 * POST /api/imports/:batchId/cancel of a stuck batch:
 *  - QUEUED / RUNNING → FAILED (rows applied so far stay; "Resume" continues later);
 *  - UNDOING before anything was deleted → back to COMPLETED / COMPLETED_WITH_ERRORS (undo can be tried again);
 *  - UNDOING after deleting started → UNDONE, keeping whatever was not deleted yet (`lastError` says how much).
 */
export const ImportCancelOutcome = z.enum(['FAILED', 'RESTORED', 'UNDONE_PARTLY']);
export type ImportCancelOutcome = z.infer<typeof ImportCancelOutcome>;

/**
 * The `import.openTickets` feature flag key (story PB6.1). The API answers 404 on the ticket import routes while it is
 * off for the caller's shop (env `IMPORT_OPEN_TICKETS=1` is a development/test override; FLAGS_FORCE_OFF wins).
 */
export const IMPORT_OPEN_TICKETS_FLAG = 'import.openTickets';
