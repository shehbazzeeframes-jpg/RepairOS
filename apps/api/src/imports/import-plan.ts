/**
 * Sprint 7 §3.1 / §3.2: the dry run. Turns parsed cells + a mapping into one evaluated row per file row (outcome,
 * per-cell messages, display values and the payload the background commit applies). Reads the shop's data in a few
 * batched lookups (never one query per row); writes nothing.
 *
 * The same matching runs again when a chunk is applied (import-runner.ts), so a customer created between the dry run
 * and the commit is still never duplicated or overwritten.
 */
import {
  type CountryCode,
  type CurrencyCode,
  customerDisplayName,
  type CustomerImportField,
  type DataImportRowOutcome,
  deviceLabel,
  formatPhone,
  formatTicketNumber,
  type ImportExistingMode,
  IMPORT_STATUS_SKIP,
  importDateFormatLabel,
  type ImportKindParam,
  type ImportMapping,
  type ImportMessage,
  type ImportPreviewCounts,
  type ImportSkipReason,
  type ImportStatusMapping,
  type ImportStatusValue,
  isClosedStatusValue,
  isPasscodeHeader,
  normaliseExternalRef,
  parseImportConsent,
  parseImportDate,
  parseImportDeviceType,
  parseImportImei,
  parseImportMoney,
  parseImportPhone,
  parseImportPriority,
  parseImportSerial,
  PASSCODE_COLUMN_MESSAGE,
  phoneInvalidText,
  splitFullName,
  statusValueKey,
  type TicketImportField,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';

// ---------- Payloads (what the commit applies) ----------

export interface DevicePayload {
  type: 'PHONE' | 'TABLET' | 'LAPTOP' | 'DESKTOP' | 'CONSOLE' | 'WATCH' | 'OTHER';
  brand: string;
  model: string;
  colour: string | null;
  imei: string | null;
  serial: string | null;
  notes: string | null;
}

export interface CustomerPayload {
  kind: 'PERSON' | 'BUSINESS';
  firstName: string | null;
  lastName: string | null;
  businessName: string | null;
  businessContactName: string | null;
  displayName: string;
  email: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postcode: string | null;
  notes: string | null;
  externalId: string | null;
  phones: string[];
  /** Marketing consent from the file (G18): granted channels with the given date (or null = import time). */
  consent: { channels: ('SMS' | 'EMAIL' | 'WHATSAPP')[]; at: string | null } | null;
}

export interface Ident {
  externalId: string | null;
  phones: string[];
  email: string | null;
}

export interface CustomerRowPayload {
  type: 'customer';
  /** The first row of this customer in the file (itself for the head row). */
  headRow: number;
  /** Head rows only. */
  customer: CustomerPayload | null;
  device: DevicePayload | null;
  ident: Ident;
}

export interface TicketRowPayload {
  type: 'ticket';
  externalRef: string;
  checkedInAt: string | null;
  due: { date: string; time: string | null } | null;
  statusId: string;
  customer: CustomerPayload;
  ident: Ident;
  device: DevicePayload;
  problem: string;
  accessories: string | null;
  conditionNotes: string | null;
  internalNote: string | null;
  assigneeUserId: string | null;
  estimateMinor: number | null;
  depositMinor: number | null;
  priority: 'NORMAL' | 'URGENT';
  /**
   * Sprint 7 review S3: the file row whose customer this row reuses (an earlier row naming the same customer by
   * customer ID, phone or email). Absent on the first row of a customer (it creates or matches it).
   */
  customerHeadRow?: number;
}

export type RowPayload = CustomerRowPayload | TicketRowPayload;

export interface EvaluatedRow {
  rowNumber: number;
  position: number;
  outcome: DataImportRowOutcome;
  skipReason: ImportSkipReason | null;
  mergeWithRow: number | null;
  existingCustomer: { id: string; name: string; phone: string | null } | null;
  existingTicket: { id: string; numberLabel: string } | null;
  addsDevice: boolean;
  display: { name: string | null; phone: string | null; email: string | null; device: string | null; externalRef: string | null; statusName: string | null };
  messages: ImportMessage[];
  payload: RowPayload | null;
}

export interface ShopImportContext {
  shopId: string;
  country: CountryCode;
  currency: CurrencyCode;
  timezone: string;
  prefix: string;
  nextNumber: number;
  statuses: { id: string; name: string; category: string; isHidden: boolean; position: number }[];
  /** Active members by lower-cased email. */
  members: Map<string, string>;
}

export interface EvaluateResult {
  rows: EvaluatedRow[];
  counts: ImportPreviewCounts;
  statusValues?: ImportStatusValue[];
  /** Status values without a usable mapping (blocks the commit). */
  statusProblems: string[];
  notices: { code: string; level: 'info' | 'warning'; text: string }[];
  ticketNumberPreview: { from: number; to: number; fromLabel: string; toLabel: string } | null;
}

// ---------- Helpers ----------

const LIMITS: Record<string, number> = {
  first_name: 60,
  last_name: 60,
  full_name: 121,
  company: 120,
  email: 254,
  address_line1: 120,
  address_line2: 120,
  city: 80,
  region: 80,
  postcode: 20,
  notes: 2000,
  external_id: 64,
  device_brand: 40,
  device_model: 60,
  device_color: 30,
  device_notes: 1000,
  external_ref: 40,
  customer_external_id: 64,
  customer_name: 121,
  customer_email: 254,
  problem: 1000,
  accessories: 100,
  condition_notes: 1000,
  internal_note: 2000,
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const err = (field: string | null, code: string, text: string): ImportMessage => ({ field, level: 'error', code, text });
const warn = (field: string | null, code: string, text: string): ImportMessage => ({ field, level: 'warning', code, text });

/** Reads a row's values by field (first mapped column per field). */
export function rowReader(mapping: ImportMapping) {
  const index = new Map<string, number>();
  for (const c of mapping) if (c.field !== 'IGNORE' && !index.has(c.field) && !isPasscodeHeader(c.header)) index.set(c.field, c.index);
  return {
    has: (f: string) => index.has(f),
    get: (cells: readonly string[], f: string): string => {
      const i = index.get(f);
      return i === undefined ? '' : (cells[i] ?? '').trim();
    },
  };
}

function text(get: (f: string) => string, field: string, label: string, messages: ImportMessage[]): string | null {
  const v = get(field).replace(/\s+/g, ' ');
  if (!v) return null;
  const max = LIMITS[field];
  if (max && v.length > max) {
    messages.push(err(field, 'TOO_LONG', `${label} is longer than ${max} characters`));
    return null;
  }
  return v;
}

/** Multi-line text: line breaks kept. */
function longText(get: (f: string) => string, field: string, label: string, messages: ImportMessage[]): string | null {
  const v = get(field).replace(/\r\n?/g, '\n').trim();
  if (!v) return null;
  const max = LIMITS[field];
  if (max && v.length > max) {
    messages.push(err(field, 'TOO_LONG', `${label} is longer than ${max} characters`));
    return null;
  }
  return v;
}

function phoneRegion(raw: string, shop: CountryCode): CountryCode {
  const v = raw.trim().toUpperCase();
  if (v === 'UK' || v === 'GB' || v === 'UNITED KINGDOM') return 'GB';
  if (v === 'US' || v === 'USA' || v === 'UNITED STATES') return 'US';
  if (v === 'PK' || v === 'PAKISTAN') return 'PK';
  return shop;
}

function deviceFrom(
  get: (f: string) => string,
  f: { type: string; brand: string; model: string; imei: string; serial: string; colour?: string; notes?: string },
  messages: ImportMessage[],
  required: boolean,
): DevicePayload | null {
  const any = [f.type, f.brand, f.model, f.imei, f.serial, f.colour, f.notes].some((k) => k && get(k));
  if (!any && !required) return null;
  const typeRaw = get(f.type);
  const brand = text(get, f.brand, 'Brand', messages);
  const model = text(get, f.model, 'Model', messages);
  const colour = f.colour ? text(get, f.colour, 'Colour', messages) : null;
  const notes = f.notes ? longText(get, f.notes, 'Device notes', messages) : null;
  const imei = parseImportImei(get(f.imei));
  if (imei.error) messages.push(err(f.imei, imei.error.code, imei.error.text));
  if (imei.warning) messages.push(warn(f.imei, imei.warning.code, imei.warning.text));
  const serial = parseImportSerial(get(f.serial));
  if (!serial.valid) messages.push(warn(f.serial, 'SERIAL_INVALID', 'Serial numbers use 4–30 letters and numbers: left empty'));
  if (!required && !typeRaw && !brand && !model) {
    messages.push(warn(null, 'DEVICE_SKIPPED', 'No device type, brand or model: the device is not imported'));
    return null;
  }
  const t = parseImportDeviceType(typeRaw);
  if (!t.known) messages.push(warn(f.type, 'DEVICE_TYPE_UNKNOWN', 'Unknown device type: imported as Other'));
  if (required && !brand && !model) messages.push(warn(null, 'DEVICE_UNKNOWN', 'No device brand or model: imported as “Unknown”'));
  return {
    type: t.type ?? 'OTHER',
    brand: brand ?? 'Unknown',
    model: model ?? 'Unknown',
    colour,
    imei: imei.imei,
    serial: serial.serial,
    notes,
  };
}

const consentChannels = (country: CountryCode, hasPhone: boolean, hasEmail: boolean): ('SMS' | 'EMAIL' | 'WHATSAPP')[] => [
  ...(hasPhone ? (country === 'PK' ? (['SMS', 'WHATSAPP'] as const) : (['SMS'] as const)) : []),
  ...(hasEmail ? (['EMAIL'] as const) : []),
];

/** Keys a customer identity is matched by (customer ID, each phone, email), for in-file grouping. */
export function identKeys(i: Ident): string[] {
  return [...(i.externalId ? [`x:${i.externalId.toLowerCase()}`] : []), ...i.phones.map((ph) => `p:${ph}`), ...(i.email ? [`e:${i.email.toLowerCase()}`] : [])];
}

/** Union-find over rows sharing an identifier (in-file duplicates, IM3 rules). */
class Groups {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]!]!;
      i = this.parent[i]!;
    }
    return i;
  }
  union(a: number, b: number) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    // The earlier row is the head.
    if (ra < rb) this.parent[rb] = ra;
    else this.parent[ra] = rb;
  }
}

// ---------- Lookups ----------

export interface ExistingCustomer {
  id: string;
  displayName: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  addressLine1: string | null;
  addressLine2: string | null;
  city: string | null;
  region: string | null;
  postcode: string | null;
  notes: string | null;
  externalId: string | null;
  phone: string | null;
  phoneCount: number;
}

/**
 * Existing (not erased) customers matching each identity: `external_id` first, then phone (E.164, any of the
 * customer's phones), then email (case-insensitive). Name alone never matches.
 */
export async function matchCustomers(tx: ScopedTx, idents: readonly Ident[]): Promise<(string | null)[]> {
  const ext = [...new Set(idents.map((i) => i.externalId?.toLowerCase()).filter((x): x is string => !!x))];
  const phones = [...new Set(idents.flatMap((i) => i.phones))];
  const emails = [...new Set(idents.map((i) => i.email?.toLowerCase()).filter((x): x is string => !!x))];
  const [byExt, byPhone, byEmail] = await Promise.all([
    ext.length
      ? tx.$queryRaw<{ k: string; id: string }[]>`
          SELECT lower(c."externalId") AS "k", c."id" FROM "customers" c
           WHERE c."shopId" = app_current_shop_id() AND c."erasedAt" IS NULL AND lower(c."externalId") = ANY(${ext}::text[])`
      : [],
    phones.length
      ? tx.$queryRaw<{ k: string; id: string }[]>`
          SELECT DISTINCT ON (p."e164") p."e164" AS "k", c."id" FROM "customer_phones" p
            JOIN "customers" c ON c."shopId" = p."shopId" AND c."id" = p."customerId"
           WHERE p."shopId" = app_current_shop_id() AND c."erasedAt" IS NULL AND p."e164" = ANY(${phones}::text[])
           ORDER BY p."e164", c."archivedAt" NULLS FIRST, c."createdAt", c."id"`
      : [],
    emails.length
      ? tx.$queryRaw<{ k: string; id: string }[]>`
          SELECT DISTINCT ON (lower(c."email")) lower(c."email") AS "k", c."id" FROM "customers" c
           WHERE c."shopId" = app_current_shop_id() AND c."erasedAt" IS NULL AND lower(c."email") = ANY(${emails}::text[])
           ORDER BY lower(c."email"), c."archivedAt" NULLS FIRST, c."createdAt", c."id"`
      : [],
  ]);
  const e = new Map(byExt.map((r) => [r.k, r.id]));
  const p = new Map(byPhone.map((r) => [r.k, r.id]));
  const m = new Map(byEmail.map((r) => [r.k, r.id]));
  return idents.map((i) => {
    if (i.externalId && e.has(i.externalId.toLowerCase())) return e.get(i.externalId.toLowerCase())!;
    for (const ph of i.phones) if (p.has(ph)) return p.get(ph)!;
    if (i.email && m.has(i.email.toLowerCase())) return m.get(i.email.toLowerCase())!;
    return null;
  });
}

export async function loadExistingCustomers(tx: ScopedTx, ids: readonly string[]): Promise<Map<string, ExistingCustomer>> {
  if (!ids.length) return new Map();
  const rows = await tx.$queryRaw<ExistingCustomer[]>`
    SELECT c."id", c."displayName", c."firstName", c."lastName", c."email", c."addressLine1", c."addressLine2", c."city",
           c."region", c."postcode", c."notes", c."externalId",
           (SELECT p."e164" FROM "customer_phones" p WHERE p."shopId" = c."shopId" AND p."customerId" = c."id" ORDER BY p."isPrimary" DESC, p."position" LIMIT 1) AS "phone",
           (SELECT count(*)::int FROM "customer_phones" p WHERE p."shopId" = c."shopId" AND p."customerId" = c."id") AS "phoneCount"
      FROM "customers" c WHERE c."shopId" = app_current_shop_id() AND c."id" = ANY(${[...new Set(ids)]}::text[])`;
  return new Map(rows.map((r) => [r.id, { ...r, phoneCount: Number(r.phoneCount) }]));
}

/** "Fill in empty fields only" (IM3.6): the fields this row would set on the existing customer. */
export function fillableFields(existing: ExistingCustomer, c: CustomerPayload, externalIdTaken: boolean): Partial<Record<string, string>> & { phones?: string[] } {
  const out: Partial<Record<string, string>> & { phones?: string[] } = {};
  const fields = ['email', 'addressLine1', 'addressLine2', 'city', 'region', 'postcode', 'notes'] as const;
  for (const f of fields) if (!existing[f] && c[f]) out[f] = c[f]!;
  if (!existing.externalId && c.externalId && !externalIdTaken) out.externalId = c.externalId;
  if (existing.phoneCount === 0 && c.phones.length) out.phones = c.phones;
  return out;
}

// ---------- Customers ----------

function customerRow(
  cells: readonly string[],
  read: ReturnType<typeof rowReader>,
  shop: ShopImportContext,
): { customer: CustomerPayload | null; ident: Ident; device: DevicePayload | null; messages: ImportMessage[]; hasIdentity: boolean } {
  const messages: ImportMessage[] = [];
  const get = (f: string) => read.get(cells, f as CustomerImportField);
  let firstName = text(get, 'first_name', 'First name', messages);
  let lastName = text(get, 'last_name', 'Last name', messages);
  if (read.has('full_name')) {
    const full = text(get, 'full_name', 'Full name', messages);
    if (full) {
      const s = splitFullName(full);
      firstName = s.firstName && s.firstName.length <= 60 ? s.firstName : firstName;
      lastName = s.lastName && s.lastName.length <= 60 ? s.lastName : lastName;
      if ((s.firstName?.length ?? 0) > 60 || (s.lastName?.length ?? 0) > 60) messages.push(err('full_name', 'TOO_LONG', 'Name is longer than 60 characters'));
    }
  }
  const company = text(get, 'company', 'Company', messages);
  const region = phoneRegion(get('country'), shop.country);
  const phones: string[] = [];
  const badPhones: string[] = [];
  for (const f of ['phone', 'phone_2']) {
    const raw = get(f);
    if (!raw) continue;
    const p = parseImportPhone(raw, region);
    if (p.e164) {
      if (!phones.includes(p.e164)) phones.push(p.e164);
    } else badPhones.push(f);
  }
  let email = text(get, 'email', 'Email', messages);
  if (email && !EMAIL_RE.test(email)) {
    messages.push(warn('email', 'EMAIL_INVALID', "This email isn't valid: left empty"));
    email = null;
  }
  for (const f of badPhones) {
    if (phones.length || email) messages.push(warn(f, 'PHONE_INVALID', `Phone ${phoneInvalidText(region)}: left empty`));
    else messages.push(err(f, 'PHONE_INVALID', `Phone ${phoneInvalidText(region)}`));
  }
  const externalId = text(get, 'external_id', 'Customer ID', messages);
  const ident: Ident = { externalId, phones, email: email?.toLowerCase() ?? null };
  const address = {
    addressLine1: text(get, 'address_line1', 'Address line 1', messages),
    addressLine2: text(get, 'address_line2', 'Address line 2', messages),
    city: text(get, 'city', 'City', messages),
    region: text(get, 'region', 'Region', messages),
    postcode: text(get, 'postcode', 'Postcode', messages),
  };
  const notes = longText(get, 'notes', 'Notes', messages);
  const device = deviceFrom(
    get,
    { type: 'device_type', brand: 'device_brand', model: 'device_model', imei: 'imei', serial: 'serial', colour: 'device_color', notes: 'device_notes' },
    messages,
    false,
  );
  const hasName = !!(firstName || lastName || company);
  const hasIdentity = hasName || phones.length > 0 || !!email || !!externalId;
  let consent: CustomerPayload['consent'] = null;
  if (read.has('marketing_consent') && parseImportConsent(get('marketing_consent'))) {
    const channels = consentChannels(shop.country, phones.length > 0, !!email);
    let at: string | null = null;
    const rawAt = get('marketing_consent_date');
    if (rawAt) {
      const d = parseImportDate(rawAt, shop.country, shop.timezone);
      if (!d.ok) messages.push(warn('marketing_consent_date', d.code, `${d.text}: the import date is used`));
      else if (d.at.getTime() > Date.now()) messages.push(warn('marketing_consent_date', 'DATE_FUTURE', 'Consent date is in the future: the import date is used'));
      else at = d.at.toISOString();
    }
    if (channels.length) consent = { channels, at };
  }
  const kind = company ? 'BUSINESS' : 'PERSON';
  const customer: CustomerPayload | null = hasName || phones.length || email
    ? {
        kind,
        firstName: kind === 'PERSON' ? firstName : null,
        lastName: kind === 'PERSON' ? lastName : null,
        businessName: kind === 'BUSINESS' ? company : null,
        businessContactName: kind === 'BUSINESS' ? [firstName, lastName].filter(Boolean).join(' ').slice(0, 120) || null : null,
        displayName: '',
        email,
        ...address,
        notes,
        externalId,
        phones,
        consent,
      }
    : null;
  if (customer) {
    customer.displayName =
      customerDisplayName(customer) || (phones[0] ? formatPhone(phones[0], shop.country) : null) || email || externalId || 'Imported customer';
    if (!customerDisplayName(customer) && customer.kind === 'PERSON') {
      // A customer needs a name: an unnamed row uses its phone / email as the first name (searchable, editable).
      customer.firstName = customer.displayName.slice(0, 60);
    }
  }
  return { customer, ident, device, messages, hasIdentity };
}

async function evaluateCustomers(
  tx: ScopedTx,
  shop: ShopImportContext,
  rows: readonly { rowNumber: number; cells: string[] }[],
  mapping: ImportMapping,
  mode: ImportExistingMode,
): Promise<EvaluatedRow[]> {
  const read = rowReader(mapping);
  const parsed = rows.map((r) => ({ r, ...customerRow(r.cells, read, shop) }));
  // In-file groups over rows without errors that identify a customer.
  const groups = new Groups(parsed.length);
  const keyOwner = new Map<string, number>();
  parsed.forEach((p, i) => {
    if (p.messages.some((m) => m.level === 'error') || !p.hasIdentity) return;
    const keys = [
      ...(p.ident.externalId ? [`x:${p.ident.externalId.toLowerCase()}`] : []),
      ...p.ident.phones.map((ph) => `p:${ph}`),
      ...(p.ident.email ? [`e:${p.ident.email}`] : []),
    ];
    for (const k of keys) {
      const o = keyOwner.get(k);
      if (o === undefined) keyOwner.set(k, i);
      else groups.union(o, i);
    }
  });
  const heads = new Map<number, number[]>();
  parsed.forEach((p, i) => {
    if (p.messages.some((m) => m.level === 'error') || !p.hasIdentity) return;
    const h = groups.find(i);
    const list = heads.get(h) ?? [];
    list.push(i);
    heads.set(h, list);
  });
  // Identity of a group = every identifier of its rows (the head's first).
  const headIdx = [...heads.keys()];
  const groupIdent = headIdx.map((h) => {
    const members = heads.get(h)!;
    const ext = members.map((i) => parsed[i]!.ident.externalId).find(Boolean) ?? null;
    const phones = [...new Set(members.flatMap((i) => parsed[i]!.ident.phones))];
    const email = members.map((i) => parsed[i]!.ident.email).find(Boolean) ?? null;
    return { externalId: ext, phones, email };
  });
  const matched = await matchCustomers(tx, groupIdent);
  const matchOf = new Map(headIdx.map((h, k) => [h, matched[k]!]));
  const existing = await loadExistingCustomers(tx, matched.filter((x): x is string => !!x));
  // Lookalikes (same display name, no phone/email match) and IMEIs already on another customer's device.
  const names = [...new Set(headIdx.filter((h) => !matchOf.get(h)).map((h) => parsed[h]!.customer?.displayName.toLowerCase()).filter((x): x is string => !!x))];
  const lookalikes = names.length
    ? await tx.$queryRaw<{ k: string; name: string }[]>`
        SELECT DISTINCT ON (lower(c."displayName")) lower(c."displayName") AS "k", c."displayName" AS "name" FROM "customers" c
         WHERE c."shopId" = app_current_shop_id() AND c."erasedAt" IS NULL AND lower(c."displayName") = ANY(${names}::text[])`
    : [];
  const lookalike = new Map(lookalikes.map((r) => [r.k, r.name]));
  const imeis = [...new Set(parsed.map((p) => p.device?.imei).filter((x): x is string => !!x))];
  const imeiOwners = imeis.length
    ? await tx.$queryRaw<{ imei: string; customerId: string }[]>`
        SELECT d."imei", d."customerId" FROM "devices" d WHERE d."shopId" = app_current_shop_id() AND d."imei" = ANY(${imeis}::text[])`
    : [];
  const ownersOf = new Map<string, Set<string>>();
  for (const o of imeiOwners) ownersOf.set(o.imei, (ownersOf.get(o.imei) ?? new Set()).add(o.customerId));
  // Devices of matched customers (duplicate devices are not added twice).
  const matchedIds = [...new Set(matched.filter((x): x is string => !!x))];
  const existingDevices = matchedIds.length
    ? await tx.device.findMany({ where: { customerId: { in: matchedIds }, archivedAt: null }, select: { customerId: true, imei: true, serial: true } })
    : [];
  // Who already has each group's external id (FILL never moves an id to a second customer).
  const extOwners = await matchCustomers(tx, groupIdent.map((g) => ({ externalId: g.externalId, phones: [], email: null })));
  const extOwnerOf = new Map(headIdx.map((h, k) => [h, extOwners[k] ?? null]));

  const out: EvaluatedRow[] = [];
  parsed.forEach((p, i) => {
    const { r } = p;
    const messages = [...p.messages];
    const display = {
      name: p.customer?.displayName ?? null,
      phone: p.ident.phones[0] ? formatPhone(p.ident.phones[0], shop.country) : null,
      email: p.ident.email,
      device: p.device ? deviceLabel(p.device) : null,
      externalRef: null,
      statusName: null,
    };
    const base = { rowNumber: r.rowNumber, position: i, skipReason: null, mergeWithRow: null, existingCustomer: null, existingTicket: null, display };
    if (!p.hasIdentity && !messages.some((m) => m.level === 'error')) messages.push(err(null, 'NO_CUSTOMER', 'Add a name, phone, email or customer ID'));
    if (messages.some((m) => m.level === 'error')) {
      out.push({ ...base, outcome: 'ERROR', addsDevice: false, messages, payload: null });
      return;
    }
    const h = groups.find(i);
    const isHead = h === i;
    const existingId = matchOf.get(h) ?? null;
    const ex = existingId ? existing.get(existingId) ?? null : null;
    const existingRef = ex ? { id: ex.id, name: ex.displayName, phone: ex.phone ? formatPhone(ex.phone, shop.country) : null } : null;
    // A device the customer already has (same IMEI or serial) is not added again.
    let device = p.device;
    if (device && existingId) {
      const dup = existingDevices.some((d) => d.customerId === existingId && ((device!.imei && d.imei === device!.imei) || (device!.serial && d.serial === device!.serial)));
      if (dup) {
        messages.push(warn(null, 'DEVICE_EXISTS', 'This device is already on the customer: not added again'));
        device = null;
      }
    }
    if (device?.imei) {
      const owners = ownersOf.get(device.imei);
      if (owners && [...owners].some((o) => o !== existingId)) messages.push(warn('imei', 'IMEI_OTHER_CUSTOMER', 'This IMEI is on another customer’s device (devices change hands): still added'));
    }
    const payload: CustomerRowPayload = {
      type: 'customer',
      headRow: parsed[h]!.r.rowNumber,
      customer: isHead ? p.customer : null,
      device,
      ident: isHead ? groupIdent[headIdx.indexOf(h)]! : p.ident,
    };
    if (!isHead) {
      const head = parsed[h]!;
      if (p.customer && head.customer && customerDisplayName(p.customer) && customerDisplayName(p.customer).toLowerCase() !== customerDisplayName(head.customer).toLowerCase()) {
        messages.push(warn(null, 'NAME_CONFLICT', `Same customer as row ${head.r.rowNumber} with another name: row ${head.r.rowNumber} is used`));
      }
      out.push({ ...base, outcome: 'MERGE', mergeWithRow: head.r.rowNumber, existingCustomer: existingRef, addsDevice: !!device, messages, payload });
      return;
    }
    if (ex) {
      const fill = mode === 'FILL_EMPTY' && p.customer ? fillableFields(ex, p.customer, !!extOwnerOf.get(h) && extOwnerOf.get(h) !== ex.id) : {};
      const fills = Object.keys(fill).length > 0;
      const outcome: DataImportRowOutcome = fills ? 'FILL' : device ? 'ADD_DEVICE' : 'SKIP';
      out.push({ ...base, outcome, skipReason: outcome === 'SKIP' ? 'EXISTS' : null, existingCustomer: existingRef, addsDevice: !!device, messages, payload });
      return;
    }
    if (p.customer && lookalike.has(p.customer.displayName.toLowerCase())) {
      messages.push(warn(null, 'POSSIBLE_DUPLICATE', `Possible duplicate of ${lookalike.get(p.customer.displayName.toLowerCase())} (a name alone never matches)`));
    }
    out.push({ ...base, outcome: 'CREATE', addsDevice: !!device, messages, payload });
  });
  return out;
}

// ---------- Tickets ----------

/** Suggestions for each distinct `status` value (IM4.4): same name → that status; closed words → Skip; empty → first Open. */
function statusSuggestions(shop: ShopImportContext, values: Map<string, { value: string; rowCount: number }>, mapping: ImportStatusMapping | undefined) {
  const usable = shop.statuses.filter((s) => s.category !== 'CLOSED');
  const firstOpen = usable.filter((s) => s.category === 'OPEN' && !s.isHidden).sort((a, b) => a.position - b.position)[0] ?? usable[0];
  const problems: string[] = [];
  const list: ImportStatusValue[] = [...values.entries()].map(([key, v]) => {
    const closedOnly = key !== '' && isClosedStatusValue(v.value);
    const byName = usable.find((s) => statusValueKey(s.name) === key);
    const suggested = closedOnly ? IMPORT_STATUS_SKIP : key === '' ? (firstOpen?.id ?? null) : (byName?.id ?? null);
    let mapped = mapping && key in mapping ? mapping[key]! : suggested;
    if (mapped && mapped !== IMPORT_STATUS_SKIP && !usable.some((s) => s.id === mapped)) {
      problems.push(`“${v.value || '(empty)'}” is mapped to a status that can't be used (only Open, Waiting or Ready statuses)`);
      mapped = null;
    }
    if (closedOnly && mapped !== IMPORT_STATUS_SKIP && mapped !== null) {
      problems.push(`“${v.value}” reads as finished: only repairs still in the shop are imported`);
      mapped = IMPORT_STATUS_SKIP;
    }
    if (mapped === null) problems.push(`Choose a status for “${v.value || '(empty)'}”`);
    return { value: v.value, key, rowCount: v.rowCount, suggestedStatusId: suggested === IMPORT_STATUS_SKIP ? null : suggested, mappedTo: mapped, closedOnly };
  });
  return { list, problems };
}

async function evaluateTickets(
  tx: ScopedTx,
  shop: ShopImportContext,
  rows: readonly { rowNumber: number; cells: string[] }[],
  mapping: ImportMapping,
  statusMapping: ImportStatusMapping | undefined,
  now: Date,
): Promise<{ rows: EvaluatedRow[]; statusValues: ImportStatusValue[]; statusProblems: string[] }> {
  const read = rowReader(mapping);
  const values = new Map<string, { value: string; rowCount: number }>();
  for (const r of rows) {
    const v = read.get(r.cells, 'status');
    const k = statusValueKey(v);
    const e = values.get(k);
    if (e) e.rowCount++;
    else values.set(k, { value: v, rowCount: 1 });
  }
  const { list: statusValues, problems: statusProblems } = statusSuggestions(shop, values, statusMapping);
  const mappedOf = new Map(statusValues.map((s) => [s.key, s.mappedTo]));
  const statusName = new Map(shop.statuses.map((s) => [s.id, s.name]));

  // Refs: in-file duplicates and already imported ones.
  const refs = rows.map((r) => normaliseExternalRef(read.get(r.cells, 'external_ref')).toLowerCase());
  const refCount = new Map<string, number>();
  for (const k of refs) if (k) refCount.set(k, (refCount.get(k) ?? 0) + 1);
  const knownRefs = [...refCount.keys()];
  const imported = knownRefs.length
    ? await tx.$queryRaw<{ k: string; id: string; number: number }[]>`
        SELECT lower(t."externalRef") AS "k", t."id", t."number" FROM "tickets" t
         WHERE t."shopId" = app_current_shop_id() AND lower(t."externalRef") = ANY(${knownRefs}::text[])`
    : [];
  const importedBy = new Map(imported.map((t) => [t.k, t]));

  const parsed = rows.map((r) => {
    const cells = r.cells;
    const get = (f: string) => read.get(cells, f as TicketImportField);
    const messages: ImportMessage[] = [];
    const externalRef = normaliseExternalRef(get('external_ref'));
    if (!externalRef) messages.push(err('external_ref', 'REQUIRED', 'Add the old ticket number'));
    else if (externalRef.length > 40) messages.push(err('external_ref', 'TOO_LONG', 'Old ticket number is longer than 40 characters'));
    const problem = longText(get, 'problem', 'Problem', messages);
    if (!problem && !messages.some((m) => m.field === 'problem')) messages.push(err('problem', 'REQUIRED', 'Add the problem'));
    let checkedInAt: string | null = null;
    if (get('checked_in_at')) {
      const d = parseImportDate(get('checked_in_at'), shop.country, shop.timezone);
      if (!d.ok) messages.push(err('checked_in_at', d.code, d.text));
      else if (d.at.getTime() > now.getTime()) messages.push(err('checked_in_at', 'DATE_FUTURE', 'Check-in date is in the future'));
      else checkedInAt = d.at.toISOString();
    }
    let due: TicketRowPayload['due'] = null;
    if (get('due_at')) {
      const d = parseImportDate(get('due_at'), shop.country, shop.timezone);
      if (!d.ok) messages.push(err('due_at', d.code, d.text));
      else {
        due = { date: d.date, time: d.time };
        if (d.at.getTime() < now.getTime() - 86_400_000 || (d.time && d.at.getTime() < now.getTime())) {
          messages.push(warn('due_at', 'DUE_PAST', 'Due date is in the past: the repair shows as overdue'));
        }
      }
    }
    const statusKey = statusValueKey(get('status'));
    const statusTarget = mappedOf.get(statusKey) ?? null;
    // Customer
    const nameRaw = text(get, 'customer_name', 'Customer name', messages);
    const split = nameRaw ? splitFullName(nameRaw) : { firstName: null, lastName: null };
    if ((split.firstName?.length ?? 0) > 60 || (split.lastName?.length ?? 0) > 60) messages.push(err('customer_name', 'TOO_LONG', 'Name is longer than 60 characters'));
    const phoneRaw = get('customer_phone');
    let phone: string | null = null;
    let email = text(get, 'customer_email', 'Customer email', messages);
    if (email && !EMAIL_RE.test(email)) {
      messages.push(warn('customer_email', 'EMAIL_INVALID', "This email isn't valid: left empty"));
      email = null;
    }
    if (phoneRaw) {
      const p = parseImportPhone(phoneRaw, shop.country);
      if (p.e164) phone = p.e164;
      else if (email || nameRaw) messages.push(warn('customer_phone', 'PHONE_INVALID', `Phone ${phoneInvalidText(shop.country)}: left empty`));
      else messages.push(err('customer_phone', 'PHONE_INVALID', `Phone ${phoneInvalidText(shop.country)}`));
    }
    const customerExternalId = text(get, 'customer_external_id', 'Customer ID', messages);
    if (!nameRaw && !phone && !email && !customerExternalId && !messages.some((m) => m.field === 'customer_phone')) {
      messages.push(err(null, 'NO_CUSTOMER', 'Add a customer name, phone, email or customer ID'));
    }
    const firstName = split.firstName?.slice(0, 60) ?? null;
    const lastName = split.lastName?.slice(0, 60) ?? null;
    const customer: CustomerPayload = {
      kind: 'PERSON',
      firstName,
      lastName,
      businessName: null,
      businessContactName: null,
      displayName: '',
      email: email?.toLowerCase() ?? null,
      addressLine1: null,
      addressLine2: null,
      city: null,
      region: null,
      postcode: null,
      notes: null,
      externalId: customerExternalId,
      phones: phone ? [phone] : [],
      consent: null,
    };
    customer.displayName = customerDisplayName(customer) || (phone ? formatPhone(phone, shop.country) : null) || customer.email || customerExternalId || 'Imported customer';
    if (!firstName) customer.firstName = customer.displayName.slice(0, 60);
    const device = deviceFrom(get, { type: 'device_type', brand: 'device_brand', model: 'device_model', imei: 'imei', serial: 'serial' }, messages, true)!;
    const accessories = text(get, 'accessories', 'Accessories', messages);
    const conditionNotes = longText(get, 'condition_notes', 'Condition notes', messages);
    const internalNote = longText(get, 'internal_note', 'Internal note', messages);
    let assigneeUserId: string | null = null;
    const assignee = get('assigned_to_email').toLowerCase();
    if (assignee) {
      assigneeUserId = shop.members.get(assignee) ?? null;
      if (!assigneeUserId) messages.push(warn('assigned_to_email', 'ASSIGNEE_UNKNOWN', 'No active team member with this email: left unassigned'));
    }
    const money = (field: 'estimate' | 'deposit_paid', label: string) => {
      const m = parseImportMoney(get(field), shop.currency);
      if (m.error) messages.push(err(field, 'AMOUNT_INVALID', `${label} ${m.error}`));
      if (m.rounded) messages.push(warn(field, 'AMOUNT_ROUNDED', `${label} rounded to whole rupees`));
      return m.minor && m.minor > 0 ? m.minor : null;
    };
    const estimateMinor = money('estimate', 'Estimate');
    const depositMinor = money('deposit_paid', 'Deposit');
    return {
      r,
      messages,
      externalRef,
      statusKey,
      statusTarget,
      named: !!nameRaw,
      payload: {
        type: 'ticket' as const,
        externalRef,
        checkedInAt,
        due,
        statusId: statusTarget && statusTarget !== IMPORT_STATUS_SKIP ? statusTarget : '',
        customer,
        ident: { externalId: customerExternalId, phones: customer.phones, email: customer.email },
        device,
        problem: problem ?? '',
        accessories,
        conditionNotes,
        internalNote,
        assigneeUserId,
        estimateMinor,
        depositMinor,
        priority: parseImportPriority(get('priority')),
      } satisfies TicketRowPayload,
    };
  });

  const matched = await matchCustomers(tx, parsed.map((p) => p.payload.ident));
  const existing = await loadExistingCustomers(tx, matched.filter((x): x is string => !!x));
  const out: EvaluatedRow[] = parsed.map((p, i) => {
    const messages = [...p.messages];
    const refKey = p.externalRef.toLowerCase();
    if (refKey && (refCount.get(refKey) ?? 0) > 1) messages.push(err('external_ref', 'REF_DUPLICATE', 'This old ticket number is in the file more than once'));
    const exId = matched[i];
    const ex = exId ? existing.get(exId) : undefined;
    const display = {
      name: ex?.displayName ?? p.payload.customer.displayName,
      phone: p.payload.customer.phones[0] ? formatPhone(p.payload.customer.phones[0], shop.country) : null,
      email: p.payload.customer.email,
      device: deviceLabel(p.payload.device),
      externalRef: p.externalRef || null,
      statusName: p.statusTarget && p.statusTarget !== IMPORT_STATUS_SKIP ? (statusName.get(p.statusTarget) ?? null) : null,
    };
    const base = {
      rowNumber: p.r.rowNumber,
      position: i,
      mergeWithRow: null,
      existingCustomer: ex ? { id: ex.id, name: ex.displayName, phone: ex.phone ? formatPhone(ex.phone, shop.country) : null } : null,
      addsDevice: true,
      display,
    };
    if (messages.some((m) => m.level === 'error')) return { ...base, outcome: 'ERROR', skipReason: null, existingTicket: null, messages, payload: null };
    const done = importedBy.get(refKey);
    if (done) {
      const label = formatTicketNumber(shop.prefix, Number(done.number));
      messages.push(warn('external_ref', 'ALREADY_IMPORTED', `Already imported (${label})`));
      return { ...base, outcome: 'SKIP', skipReason: 'ALREADY_IMPORTED', existingTicket: { id: done.id, numberLabel: label }, messages, payload: null };
    }
    if (p.statusTarget === IMPORT_STATUS_SKIP) {
      return { ...base, outcome: 'SKIP', skipReason: 'CLOSED_STATUS', existingTicket: null, messages: [...messages, warn('status', 'STATUS_SKIPPED', 'Only repairs still in the shop are imported')], payload: null };
    }
    if (!p.statusTarget) return { ...base, outcome: 'ERROR', skipReason: null, existingTicket: null, messages: [...messages, err('status', 'STATUS_UNMAPPED', 'Choose a status for this value')], payload: null };
    return { ...base, outcome: ex ? 'CREATE' : 'CREATE_WITH_CUSTOMER', skipReason: null, existingTicket: null, messages, payload: p.payload };
  });
  shareNewCustomers(out, parsed.map((p) => p.named));
  return { rows: out, statusValues, statusProblems };
}

/**
 * Sprint 7 review S3 (IM3 "in-file rows merge", for tickets): rows that will be imported and name the same customer
 * (customer ID, phone or email, transitively) get ONE customer. The group's head is its first row that matched an
 * existing customer, else its first row (which creates the customer, `CREATE_WITH_CUSTOMER`). Every other row that
 * would have created a customer becomes `CREATE` with `mergeWithRow` = the head and `customerHeadRow` in its payload,
 * so the dry run counts one new customer and the commit reuses it, also across chunks. The head's identity becomes
 * the whole group's, so a customer added between the dry run and the commit is still matched by any of them.
 */
function shareNewCustomers(out: EvaluatedRow[], named: readonly boolean[]): void {
  const groups = new Groups(out.length);
  const eligible: number[] = [];
  const owner = new Map<string, number>();
  out.forEach((row, i) => {
    if (row.outcome !== 'CREATE' && row.outcome !== 'CREATE_WITH_CUSTOMER') return;
    eligible.push(i);
    for (const k of identKeys((row.payload as TicketRowPayload).ident)) {
      const o = owner.get(k);
      if (o === undefined) owner.set(k, i);
      else groups.union(o, i);
    }
  });
  const members = new Map<number, number[]>();
  for (const i of eligible) {
    const root = groups.find(i);
    members.set(root, [...(members.get(root) ?? []), i]);
  }
  for (const list of members.values()) {
    if (list.length < 2) continue;
    const head = list.find((i) => out[i]!.outcome === 'CREATE') ?? list[0]!;
    const headRow = out[head]!;
    const headPayload = headRow.payload as TicketRowPayload;
    if (headRow.outcome === 'CREATE_WITH_CUSTOMER') {
      const idents = list.map((i) => (out[i]!.payload as TicketRowPayload).ident);
      headPayload.ident = {
        externalId: idents.map((x) => x.externalId).find(Boolean) ?? null,
        phones: [...new Set(idents.flatMap((x) => x.phones))],
        email: idents.map((x) => x.email).find(Boolean) ?? null,
      };
    }
    for (const i of list) {
      const row = out[i]!;
      if (i === head || row.outcome !== 'CREATE_WITH_CUSTOMER') continue;
      const payload = row.payload as TicketRowPayload;
      payload.customerHeadRow = headRow.rowNumber;
      row.outcome = 'CREATE';
      row.mergeWithRow = headRow.rowNumber;
      row.existingCustomer = headRow.existingCustomer;
      if (headRow.existingCustomer) row.display = { ...row.display, name: headRow.existingCustomer.name };
      const name = customerDisplayName(payload.customer);
      const headName = headRow.existingCustomer?.name ?? (named[head] ? customerDisplayName(headPayload.customer) : '');
      if (named[i] && name && headName && name.toLowerCase() !== headName.toLowerCase()) {
        row.messages.push(warn(null, 'NAME_CONFLICT', `Same customer as row ${headRow.rowNumber} with another name: row ${headRow.rowNumber} is used`));
      }
    }
  }
}

// ---------- Entry point ----------

export function countRows(rows: readonly Pick<EvaluatedRow, 'outcome' | 'messages' | 'addsDevice'>[]): ImportPreviewCounts {
  const c: ImportPreviewCounts = { create: 0, addDevice: 0, fill: 0, skip: 0, merge: 0, error: 0, warning: 0, createWithCustomer: 0, devices: 0, importable: 0 };
  for (const r of rows) {
    if (r.outcome === 'CREATE') c.create++;
    else if (r.outcome === 'ADD_DEVICE') c.addDevice++;
    else if (r.outcome === 'FILL') c.fill++;
    else if (r.outcome === 'SKIP') c.skip++;
    else if (r.outcome === 'MERGE') c.merge++;
    else if (r.outcome === 'ERROR') c.error++;
    else if (r.outcome === 'CREATE_WITH_CUSTOMER') c.createWithCustomer++;
    if (r.messages.some((m) => m.level === 'warning')) c.warning++;
    if (r.outcome !== 'SKIP' && r.outcome !== 'ERROR') {
      c.importable++;
      if (r.addsDevice) c.devices++;
    }
  }
  return c;
}

export async function evaluateImport(
  tx: ScopedTx,
  kind: ImportKindParam,
  shop: ShopImportContext,
  header: readonly string[],
  rows: readonly { rowNumber: number; cells: string[] }[],
  mapping: ImportMapping,
  opts: { existingMode: ImportExistingMode; statusMapping?: ImportStatusMapping; now: Date },
): Promise<EvaluateResult> {
  const notices: EvaluateResult['notices'] = [];
  const passcodes = header.filter((h) => isPasscodeHeader(h));
  if (passcodes.length) notices.push({ code: 'PASSCODE_IGNORED', level: 'warning', text: `${PASSCODE_COLUMN_MESSAGE} (${passcodes.join(', ')})` });
  const used = new Set(mapping.filter((m) => m.field !== 'IGNORE').map((m) => m.field));
  if (kind === 'customers') {
    if (used.has('full_name')) notices.push({ code: 'FULL_NAME_SPLIT', level: 'warning', text: 'Full names are split on the last space (Mary Ann | Smith). Check a few rows.' });
    if (used.has('marketing_consent') && shop.country === 'GB') notices.push({ code: 'CONSENT_PROOF', level: 'warning', text: 'Only import consent you can prove you collected.' });
    if (used.has('marketing_consent_date')) notices.push({ code: 'DATE_ORDER', level: 'info', text: `Dates are read as YYYY-MM-DD or ${importDateFormatLabel(shop.country)}.` });
    const evaluated = await evaluateCustomers(tx, shop, rows, mapping, opts.existingMode);
    return { rows: evaluated, counts: countRows(evaluated), statusProblems: [], notices, ticketNumberPreview: null };
  }
  if (used.has('checked_in_at') || used.has('due_at')) notices.push({ code: 'DATE_ORDER', level: 'info', text: `Dates are read as YYYY-MM-DD or ${importDateFormatLabel(shop.country)}, in your shop's time zone.` });
  if (used.has('estimate')) notices.push({ code: 'ESTIMATE_TAX', level: 'warning', text: 'Estimates become one line “Estimate from previous system” with your default services tax: check tax on imported estimates.' });
  if (used.has('deposit_paid')) notices.push({ code: 'DEPOSIT_NOTE', level: 'info', text: 'Deposits are not recorded as payments: each becomes a note, and front desk takes it at checkout with “Paid before RepairOS”.' });
  notices.push({ code: 'NO_NOTIFICATIONS', level: 'info', text: 'Importing sends no messages to customers. The next status change notifies as usual.' });
  const t = await evaluateTickets(tx, shop, rows, mapping, opts.statusMapping, opts.now);
  const counts = countRows(t.rows);
  const n = counts.importable;
  return {
    rows: t.rows,
    counts,
    statusValues: t.statusValues,
    statusProblems: t.statusProblems,
    notices,
    ticketNumberPreview: n
      ? { from: shop.nextNumber, to: shop.nextNumber + n - 1, fromLabel: formatTicketNumber(shop.prefix, shop.nextNumber), toLabel: formatTicketNumber(shop.prefix, shop.nextNumber + n - 1) }
      : null,
  };
}

/** Lower-cased text the rows endpoint's `q` searches (name, phone digits, email, refs). */
export function rowSearchText(r: EvaluatedRow): string {
  return [r.display.name, r.display.phone?.replace(/\D/g, ''), r.display.email, r.display.externalRef, r.display.device, String(r.rowNumber)]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .slice(0, 300);
}
