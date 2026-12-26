/**
 * Read-side helpers shared by the Sprint 2 services: shop context, user/status references, and the contract DTOs
 * for customers, devices and tickets. Everything runs inside the caller's `tenantDb(...).tx` (RLS applies).
 * Passcode columns are never selected here (only `passcodeKeyVersion`, to know one is on file).
 */
import {
  type BusinessHoursWeek,
  type SignatureMode,
  type ChecklistItemKey,
  type ChecklistResult,
  completeChecklist,
  type CountryCode,
  type CurrencyCode,
  type CustomerDetail,
  currentConsent,
  type Device as DeviceDto,
  type StatusRef,
  type TicketDetail,
  type TicketLink,
  type TicketListItem,
  type TicketStatus as TicketStatusDto,
  formatTicketNumber,
  isOverdue,
  REOPEN_WINDOW_DAYS,
  type StatusCategory,
  type StatusColour,
  type UserRef,
  type AccessoryCode,
  type IssueCode,
  type CancelReason,
  type DeviceType,
} from '@repairos/contracts';
import type { Prisma, ScopedTx, TicketStatus as StatusRow } from '@repairos/db';
import { notFound } from '../common/errors';
import { type LineViewer, quoteSummary, ticketItems } from '../quotes/quote-read';
import type { SignatureContext, TicketPaymentState } from '@repairos/contracts';
import { ticketPaymentSummary, ticketWarrantyLines } from '../sales/sales-read';
import { toWeek } from '../shop-settings/shop-settings.service';
import { lockCustomers } from './locks';

export { lockCustomers };

export interface ShopInfo {
  id: string;
  name: string;
  country: CountryCode;
  currency: CurrencyCode;
  locale: string;
  timezone: string;
  pricesIncludeTax: boolean;
  hours: BusinessHoursWeek;
  prefix: string;
  turnaroundDays: number;
  deletePasscodeOnClose: boolean;
  /** Sprint 4 BK5: ShopTicketSettings signature modes (defaults when the row is missing). */
  signatureModes: { intake: SignatureMode; pickup: SignatureMode };
}

interface ShopInfoRow {
  id: string;
  name: string;
  country: CountryCode;
  currency: CurrencyCode;
  locale: string;
  timezone: string;
  pricesIncludeTax: boolean;
  numberPrefix: string | null;
  defaultTurnaroundDays: number | null;
  deletePasscodeOnClose: boolean | null;
  intakeSignature: string | null;
  pickupSignature: string | null;
  hours: { weekday: number; isOpen: boolean; opensAt: string | null; closesAt: string | null }[];
}

/** The transaction's shop with its hours and ticket settings, in one round trip (every Sprint 2 request needs it). */
export async function loadShopInfo(tx: ScopedTx): Promise<ShopInfo> {
  const [shop] = await tx.$queryRaw<ShopInfoRow[]>`
    SELECT s."id", s."name", s."country"::text AS "country", s."currency"::text AS "currency", s."locale", s."timezone",
           s."pricesIncludeTax", st."numberPrefix", st."defaultTurnaroundDays", st."deletePasscodeOnClose",
           st."intakeSignature", st."pickupSignature",
           (SELECT coalesce(json_agg(json_build_object('weekday', h."weekday", 'isOpen', h."isOpen", 'opensAt', h."opensAt",
                                                       'closesAt', h."closesAt") ORDER BY h."weekday"), '[]'::json)
              FROM "business_hours" h WHERE h."shopId" = s."id") AS "hours"
    FROM "shops" s LEFT JOIN "shop_ticket_settings" st ON st."shopId" = s."id"
    WHERE s."id" = app_current_shop_id()`;
  if (!shop) throw notFound();
  return {
    id: shop.id,
    name: shop.name,
    country: shop.country,
    currency: shop.currency,
    locale: shop.locale,
    timezone: shop.timezone,
    pricesIncludeTax: shop.pricesIncludeTax,
    hours: toWeek(shop.hours as Parameters<typeof toWeek>[0]),
    prefix: shop.numberPrefix ?? 'T-',
    turnaroundDays: shop.defaultTurnaroundDays ?? 2,
    deletePasscodeOnClose: shop.deletePasscodeOnClose ?? true,
    signatureModes: {
      intake: (shop.intakeSignature ?? 'OPTIONAL') as SignatureMode,
      pickup: (shop.pickupSignature ?? 'OFF') as SignatureMode,
    },
  };
}

const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ---------- Users ----------

/**
 * userId → UserRef (name + whether still an ACTIVE member of this shop). Unknown ids → "Former member".
 * PERF-01: one statement (the Prisma `include` of the user was a second one). The memberships are limited to the
 * transaction's shop explicitly: under RLS `memberships_self_read` would also show the viewer's rows in other shops.
 */
export async function userRefs(tx: ScopedTx, ids: Iterable<string | null | undefined>): Promise<Map<string, UserRef>> {
  const unique = [...new Set([...ids].filter((x): x is string => !!x))];
  const out = new Map<string, UserRef>();
  if (unique.length === 0) return out;
  const members = await tx.$queryRaw<{ userId: string; status: string; name: string }[]>`
    SELECT m."userId", m."status"::text AS "status", u."name"
      FROM "memberships" m JOIN "users" u ON u."id" = m."userId"
     WHERE m."shopId" = app_current_shop_id() AND m."userId" = ANY(${unique}::text[])`;
  for (const m of members) out.set(m.userId, { userId: m.userId, name: m.name, active: m.status === 'ACTIVE' });
  for (const id of unique) if (!out.has(id)) out.set(id, { userId: id, name: 'Former member', active: false });
  return out;
}

export const nameRef = (u: UserRef | undefined | null) => (u ? { userId: u.userId, name: u.name } : null);

// ---------- Statuses ----------

export type StatusMap = Map<string, StatusRow>;

export async function statusMap(tx: ScopedTx): Promise<StatusMap> {
  const rows = await tx.ticketStatus.findMany({ orderBy: [{ position: 'asc' }, { id: 'asc' }] });
  return new Map(rows.map((r) => [r.id, r]));
}

export function toStatusRef(s: StatusRow): StatusRef {
  return {
    id: s.id,
    name: s.name,
    category: s.category as StatusCategory,
    colour: s.colour as StatusColour,
    systemRole: s.systemRole,
  };
}

export function statusRefOf(statuses: StatusMap, id: string): StatusRef {
  const s = statuses.get(id);
  if (!s) throw new Error(`Unknown status ${id}`);
  return toStatusRef(s);
}

export function toTicketStatusDto(s: StatusRow, ticketCount: number): TicketStatusDto {
  return {
    ...toStatusRef(s),
    position: s.position,
    isHidden: s.isHidden,
    notifyCustomer: s.notifyCustomer,
    requiresNote: s.requiresNote,
    ticketCount,
    createdAt: iso(s.createdAt),
    updatedAt: iso(s.updatedAt),
  };
}

export function ticketLink(prefix: string, t: { id: string; number: number }): TicketLink {
  return { id: t.id, number: t.number, numberLabel: formatTicketNumber(prefix, t.number) };
}

// ---------- Devices ----------

/** Device columns every read uses (never the ciphertext/IV/tag). */
export const DEVICE_SELECT = {
  id: true,
  customerId: true,
  type: true,
  brand: true,
  model: true,
  colour: true,
  imei: true,
  serial: true,
  notes: true,
  lockType: true,
  passcodeKeyVersion: true,
  passcodeSetAt: true,
  passcodeViewCount: true,
  passcodeLastViewedAt: true,
  passcodeLastViewedByUserId: true,
  archivedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DeviceSelect;
export type DeviceRow = Prisma.DeviceGetPayload<{ select: typeof DEVICE_SELECT }>;

/** Device rows → contract `Device` (ticket counts, open ticket, last ticket, last viewer resolved in batch). */
export async function deviceDtos(tx: ScopedTx, rows: DeviceRow[], prefix: string): Promise<DeviceDto[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [stats, open, viewers] = await Promise.all([
    tx.ticket.groupBy({ by: ['deviceId'], where: { deviceId: { in: ids } }, _count: { _all: true }, _max: { createdAt: true } }),
    tx.ticket.findMany({
      where: { deviceId: { in: ids }, statusCategory: { not: 'CLOSED' } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, number: true, deviceId: true },
    }),
    userRefs(tx, rows.map((r) => r.passcodeLastViewedByUserId)),
  ]);
  const statBy = new Map(stats.map((s) => [s.deviceId, s]));
  const openBy = new Map<string, { id: string; number: number }>();
  for (const t of open) if (!openBy.has(t.deviceId)) openBy.set(t.deviceId, t);
  return rows.map((r) => {
    const st = statBy.get(r.id);
    const openTicket = openBy.get(r.id);
    return {
      id: r.id,
      customerId: r.customerId,
      type: r.type,
      brand: r.brand,
      model: r.model,
      colour: r.colour,
      imei: r.imei,
      serial: r.serial,
      notes: r.notes,
      lockType: r.lockType,
      passcodeOnFile: r.passcodeKeyVersion !== null,
      passcodeSetAt: r.passcodeKeyVersion !== null ? isoOrNull(r.passcodeSetAt) : null,
      passcodeViewCount: r.passcodeViewCount,
      passcodeLastViewedAt: isoOrNull(r.passcodeLastViewedAt),
      passcodeLastViewedBy: nameRef(viewers.get(r.passcodeLastViewedByUserId ?? '')),
      ticketCount: st?._count._all ?? 0,
      openTicket: openTicket ? ticketLink(prefix, openTicket) : null,
      lastTicketAt: isoOrNull(st?._max.createdAt),
      archivedAt: isoOrNull(r.archivedAt),
      createdAt: iso(r.createdAt),
      updatedAt: iso(r.updatedAt),
    };
  });
}

export async function deviceDto(tx: ScopedTx, id: string, prefix: string): Promise<DeviceDto> {
  const row = await tx.device.findFirst({ where: { id }, select: DEVICE_SELECT });
  if (!row) throw notFound();
  return (await deviceDtos(tx, [row], prefix))[0]!;
}

// ---------- Customers ----------

export const PHONE_ORDER = [{ position: 'asc' }, { id: 'asc' }] satisfies Prisma.CustomerPhoneOrderByWithRelationInput[];

export function toPhoneDto(p: { id: string; e164: string; label: string; isPrimary: boolean; position: number }) {
  return { id: p.id, e164: p.e164, label: p.label as 'MOBILE', isPrimary: p.isPrimary, position: p.position };
}

/** primary phone (E.164) per customer id. */
export async function primaryPhones(tx: ScopedTx, customerIds: string[]): Promise<Map<string, string>> {
  if (customerIds.length === 0) return new Map();
  const rows = await tx.customerPhone.findMany({ where: { customerId: { in: customerIds }, isPrimary: true }, select: { customerId: true, e164: true } });
  return new Map(rows.map((r) => [r.customerId, r.e164]));
}

/** GET /api/customers/:id shape. Erased (or missing) → 404. */
export async function customerDetail(tx: ScopedTx, id: string): Promise<CustomerDetail> {
  const c = await tx.customer.findFirst({ where: { id, erasedAt: null } });
  if (!c) throw notFound();
  const [phones, events, ticketCount, deviceCount, owed] = await Promise.all([
    tx.customerPhone.findMany({ where: { customerId: id }, orderBy: PHONE_ORDER }),
    tx.customerConsentEvent.findMany({ where: { customerId: id }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    tx.ticket.count({ where: { customerId: id } }),
    tx.device.count({ where: { customerId: id, archivedAt: null } }),
    // Sprint 5 (G19): money the customer still owes on non-void invoices.
    tx.invoice.aggregate({ where: { customerId: id, voidedAt: null }, _sum: { balanceDueMinor: true } }),
  ]);
  const users = await userRefs(tx, [c.createdByUserId, ...events.map((e) => e.recordedByUserId)]);
  const consent = currentConsent(
    events.map((e) => ({
      channel: e.channel,
      purpose: e.purpose,
      state: e.state,
      source: e.source,
      createdAt: iso(e.createdAt),
      recordedBy: nameRef(users.get(e.recordedByUserId ?? '')),
    })),
  );
  const primary = phones.find((p) => p.isPrimary);
  return {
    id: c.id,
    kind: c.kind,
    displayName: c.displayName,
    businessContactName: c.businessContactName,
    primaryPhone: primary?.e164 ?? null,
    email: c.email,
    tags: c.tags,
    openTicketCount: c.openTicketCount,
    lastVisitAt: isoOrNull(c.lastVisitAt),
    createdAt: iso(c.createdAt),
    archivedAt: isoOrNull(c.archivedAt),
    firstName: c.firstName,
    lastName: c.lastName,
    businessName: c.businessName,
    phones: phones.map(toPhoneDto),
    whatsappPhoneId: phones.find((p) => p.isWhatsapp)?.id ?? null,
    addressLine1: c.addressLine1,
    addressLine2: c.addressLine2,
    city: c.city,
    region: c.region,
    postcode: c.postcode,
    notes: c.notes,
    preferredChannel: c.preferredChannel ?? 'SMS',
    serviceOptOutSms: c.serviceOptOutSms,
    serviceOptOutEmail: c.serviceOptOutEmail,
    serviceOptOutWhatsapp: c.serviceOptOutWhatsapp,
    consent,
    ticketCount,
    deviceCount,
    balanceDueMinor: owed._sum.balanceDueMinor ?? 0,
    version: c.version,
    createdBy: nameRef(users.get(c.createdByUserId ?? '')),
    updatedAt: iso(c.updatedAt),
    externalId: c.externalId,
    importBatchId: c.importBatchId,
  };
}

/**
 * Keeps `customers.openTicketCount` and `lastVisitAt` equal to the tickets (non-closed count, latest createdAt).
 * Called in the same transaction as every ticket write that can change them. Does not bump `version`
 * (that is for edits of the customer record itself).
 *
 * M1: the customer rows are locked first (callers normally hold them already: lock order in ./locks), in a separate statement, so the recount (a new statement, i.e. a new
 * READ COMMITTED snapshot) sees the ticket changes of any transaction that held the lock before: two tickets of one
 * customer closing at the same time can no longer both count the other as still open.
 */
export async function refreshCustomerCounters(tx: ScopedTx, customerIds: Iterable<string>): Promise<void> {
  const unique = [...new Set(customerIds)].sort();
  await lockCustomers(tx, unique);
  for (const id of unique) {
    await tx.$executeRaw`
      UPDATE "customers" c SET
        "openTicketCount" = (SELECT count(*)::int FROM "tickets" t WHERE t."shopId" = c."shopId" AND t."customerId" = c."id" AND t."statusCategory" <> 'CLOSED'),
        "lastVisitAt" = (SELECT max(t."createdAt") FROM "tickets" t WHERE t."shopId" = c."shopId" AND t."customerId" = c."id")
      WHERE c."id" = ${id} AND c."shopId" = app_current_shop_id()`;
  }
}

// ---------- Tickets ----------

export const REOPEN_WINDOW_MS = REOPEN_WINDOW_DAYS * 86_400_000;

/** Full ticket detail (also the response of every ticket mutation). Missing → 404. */
/** `viewer`: Sprint 4 line cost fields (`unitCostMinor`, `quote.margin`) only for `inventory.view_cost`. */
/**
 * PERF-07: check-in reads its response BEFORE it takes the ticket number (the number is the last statement), so the
 * detail carries the provisional number in the two places a brand-new ticket's own number appears: the ticket itself
 * and its device's open ticket (the newest open ticket of the device is this one). Nothing else can reference a ticket
 * created in the same transaction.
 */
export function withAssignedNumber(detail: TicketDetail, number: number, prefix: string): TicketDetail {
  const link = ticketLink(prefix, { id: detail.id, number });
  const openTicket = detail.device.openTicket;
  return {
    ...detail,
    number,
    numberLabel: link.numberLabel,
    device: { ...detail.device, openTicket: openTicket && openTicket.id === detail.id ? link : openTicket },
  };
}

export async function ticketDetail(tx: ScopedTx, id: string, shop: ShopInfo, now = new Date(), viewer?: LineViewer): Promise<TicketDetail> {
  const t = await tx.ticket.findFirst({ where: { id } });
  if (!t) throw notFound();
  // PERF-01: every read below depends only on the ticket row, so they are issued together (the transaction's
  // connection runs them back to back) and the small per-ticket lists come from one statement (`detailExtras`).
  const [statuses, customer, phones, deviceRow, extras, warrantyOf, items, signatureRows, users, payment, warranty] = await Promise.all([
    statusMap(tx),
    tx.customer.findFirst({ where: { id: t.customerId } }),
    tx.customerPhone.findMany({ where: { customerId: t.customerId }, orderBy: PHONE_ORDER }),
    tx.device.findFirst({ where: { id: t.deviceId }, select: DEVICE_SELECT }),
    detailExtras(tx, t),
    t.warrantyOfTicketId ? tx.ticket.findFirst({ where: { id: t.warrantyOfTicketId }, select: { id: true, number: true, closedAt: true, statusId: true } }) : null,
    // Sprint 3 A: quote panel, signatures card.
    ticketItems(tx, id),
    tx.attachment.findMany({ where: { ticketId: id, kind: 'SIGNATURE', deletedAt: null }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    userRefs(tx, [t.assigneeUserId, t.createdByUserId]),
    // Sprint 5: the Payment card (tender details need pos.sell) and the Warranty card.
    ticketPaymentSummary(tx, t, viewer?.canSell ?? false),
    ticketWarrantyLines(tx, t, shop, now),
  ]);
  if (!customer || !deviceRow) throw notFound();
  const { issues, checklist, accessories, warrantyTickets, previousTicketCount, photoCount, messaging } = extras;
  const termsIds = signatureRows.map((s) => s.termsVersionId).filter((x): x is string => !!x);
  const [quote, terms, [device], coveredLines] = await Promise.all([
    quoteSummary(tx, t, items, now, viewer),
    termsIds.length ? tx.termsVersion.findMany({ where: { id: { in: termsIds } }, select: { id: true, number: true } }) : [],
    deviceDtos(tx, [deviceRow], shop.prefix),
    warrantyOf ? ticketWarrantyLines(tx, warrantyOf, shop, now) : null,
  ]);
  const sigTerms = new Map(terms.map((v) => [v.id, v.number]));
  const erased = customer.erasedAt !== null;
  const results = Object.fromEntries(checklist.map((c) => [c.itemKey, c.result])) as Partial<Record<ChecklistItemKey, ChecklistResult>>;
  const accessoryOrder = (code: string) => ['SIM_CARD', 'SIM_TRAY', 'MEMORY_CARD', 'CASE', 'CHARGER', 'CABLE', 'STYLUS', 'BOX', 'OTHER'].indexOf(code);
  const closed = t.statusCategory === 'CLOSED';
  return {
    id: t.id,
    number: t.number,
    numberLabel: formatTicketNumber(shop.prefix, t.number),
    status: statusRefOf(statuses, t.statusId),
    statusChangedAt: iso(t.statusChangedAt),
    statusBeforeClose: closed && t.statusIdBeforeClose ? statusRefOf(statuses, t.statusIdBeforeClose) : null,
    priority: t.priority,
    customer: {
      id: customer.id,
      kind: customer.kind,
      displayName: customer.displayName,
      phones: erased ? [] : phones.map(toPhoneDto),
      whatsappPhoneId: erased ? null : (phones.find((p) => p.isWhatsapp)?.id ?? null),
      email: erased ? null : customer.email,
      preferredChannel: erased ? null : customer.preferredChannel,
      notes: erased ? null : customer.notes,
      archived: customer.archivedAt !== null,
      erased,
    },
    device: { ...device!, previousTicketCount },
    assignee: t.assigneeUserId ? (users.get(t.assigneeUserId) ?? null) : null,
    issues: issues.map((i) => ({ code: (i.code as IssueCode | null) ?? null, label: i.label })),
    description: t.description,
    checklist: completeChecklist(deviceRow.type as DeviceType, results) as Record<ChecklistItemKey, ChecklistResult>,
    conditionNotes: t.conditionNotes,
    accessories: accessories.map((a) => a as AccessoryCode).sort((a, b) => accessoryOrder(a) - accessoryOrder(b)),
    accessoriesOther: t.accessoriesOther,
    estimate: t.estimateMinor === null ? null : { amountMinor: t.estimateMinor, currency: t.currency },
    estimateIncludesTax: shop.pricesIncludeTax,
    dueAt: iso(t.dueAt),
    dueHasTime: t.dueHasTime,
    isOverdue: isOverdue({ statusCategory: t.statusCategory as StatusCategory, dueAt: t.dueAt }, now),
    warrantyOf: warrantyOf ? { ...ticketLink(shop.prefix, warrantyOf), coveredLines: coveredLines ?? [] } : null,
    warrantyTickets: warrantyTickets.map((w) => ticketLink(shop.prefix, w)),
    closedAt: isoOrNull(t.closedAt),
    cancelReason: closed ? ((t.cancelReason as CancelReason | null) ?? null) : null,
    cancelNote: closed ? t.cancelNote : null,
    reopenCount: t.reopenCount,
    reopenableUntil: closed && t.closedAt ? new Date(t.closedAt.getTime() + REOPEN_WINDOW_MS).toISOString() : null,
    version: t.version,
    createdBy: nameRef(users.get(t.createdByUserId ?? '')),
    createdAt: iso(t.createdAt),
    updatedAt: iso(t.updatedAt),
    pricesIncludeTax: t.pricesIncludeTax,
    quote,
    photoCount,
    signatures: signatureRows.map((s) => ({
      attachmentId: s.id,
      context: s.signatureContext as SignatureContext,
      signerName: s.signerName,
      termsVersionNumber: s.termsVersionId ? (sigTerms.get(s.termsVersionId) ?? null) : null,
      createdAt: iso(s.createdAt),
    })),
    signatureModes: shop.signatureModes,
    // Sprint 3 B: messaging flags and the public link
    ...messaging,
    // Sprint 5: the Payment card (tender details need pos.sell) and the Warranty card.
    payment,
    warranty,
    // Sprint 7 (contract ask 14): imported open repairs.
    externalRef: t.externalRef,
    importBatchId: t.importBatchId,
    originalCheckedInAt: isoOrNull(t.originalCheckedInAt),
    importedDeposit: t.importedDepositMinor !== null ? { amountMinor: t.importedDepositMinor, currency: t.currency } : null,
    intakeRecorded: t.importBatchId === null,
  };
}

interface DetailExtrasRow {
  issues: { code: string | null; label: string }[];
  checklist: { itemKey: string; result: string }[];
  accessories: string[];
  warrantyTickets: { id: string; number: number }[];
  previousTicketCount: number;
  photoCount: number;
  muted: boolean | null;
  hasUnreadReply: boolean | null;
  lastMessageFailed: boolean | null;
  hasPublicLink: boolean;
}

/**
 * PERF-01: the ticket's issues, checklist, accessories, warranty tickets, earlier tickets of the device, photo count and
 * messaging flags ("Customer updates" switch, "New reply" / "Message failed" badges, Copy/Reset status link) in one statement (was eight). Same filters and orders as the Prisma reads.
 */
async function detailExtras(tx: ScopedTx, t: { id: string; deviceId: string; createdAt: Date }) {
  const [r] = await tx.$queryRaw<DetailExtrasRow[]>`
    SELECT
      (SELECT coalesce(json_agg(json_build_object('code', i."code", 'label', i."label") ORDER BY i."position", i."id"), '[]'::json)
         FROM "ticket_issues" i WHERE i."shopId" = t."shopId" AND i."ticketId" = t."id") AS "issues",
      (SELECT coalesce(json_agg(json_build_object('itemKey', c."itemKey", 'result', c."result")), '[]'::json)
         FROM "ticket_checklist_items" c WHERE c."shopId" = t."shopId" AND c."ticketId" = t."id") AS "checklist",
      ARRAY(SELECT a."code" FROM "ticket_accessories" a
             WHERE a."shopId" = t."shopId" AND a."ticketId" = t."id" ORDER BY a."createdAt") AS "accessories",
      (SELECT coalesce(json_agg(json_build_object('id', w."id", 'number', w."number") ORDER BY w."createdAt" DESC, w."id" DESC), '[]'::json)
         FROM "tickets" w WHERE w."shopId" = t."shopId" AND w."warrantyOfTicketId" = t."id") AS "warrantyTickets",
      (SELECT count(*)::int FROM "tickets" p
        WHERE p."shopId" = t."shopId" AND p."deviceId" = t."deviceId" AND p."id" <> t."id" AND p."createdAt" < t."createdAt") AS "previousTicketCount",
      (SELECT count(*)::int FROM "attachments" ph
        WHERE ph."shopId" = t."shopId" AND ph."ticketId" = t."id" AND ph."kind" = 'PHOTO' AND ph."deletedAt" IS NULL) AS "photoCount",
      ns."muted", ns."hasUnreadReply", ns."lastMessageFailed",
      EXISTS (SELECT 1 FROM "public_ticket_links" l
               WHERE l."shopId" = t."shopId" AND l."ticketId" = t."id" AND l."purpose" = 'STATUS' AND l."revokedAt" IS NULL) AS "hasPublicLink"
      FROM "tickets" t
      LEFT JOIN "ticket_notification_states" ns ON ns."shopId" = t."shopId" AND ns."ticketId" = t."id"
     WHERE t."shopId" = app_current_shop_id() AND t."id" = ${t.id}`;
  if (!r) throw notFound();
  return {
    issues: r.issues,
    checklist: r.checklist,
    accessories: r.accessories,
    warrantyTickets: r.warrantyTickets,
    previousTicketCount: r.previousTicketCount,
    photoCount: r.photoCount,
    messaging: {
      notificationsMuted: r.muted ?? false,
      hasUnreadReply: r.hasUnreadReply ?? false,
      lastMessageFailed: r.lastMessageFailed ?? false,
      hasPublicLink: r.hasPublicLink,
    },
  };
}

/** Ticket ids → list items, in the given order. */
interface TicketListRow {
  id: string;
  number: number;
  warrantyOfTicketId: string | null;
  description: string | null;
  priority: TicketListItem['priority'];
  dueAt: Date;
  dueHasTime: boolean;
  statusCategory: string;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  quoteTotalMinor: number | null;
  currency: CurrencyCode;
  quoteDeclinedAt: Date | null;
  paymentState: string;
  depositMinor: number;
  balanceDueMinor: number | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  assigneeStatus: string | null;
  customerId: string;
  customerName: string;
  customerErased: boolean;
  primaryPhone: string | null;
  deviceId: string;
  deviceType: DeviceType;
  brand: string;
  model: string;
  issues: string[];
  statusId: string;
  statusName: string;
  statusColour: string;
  statusSystemRole: StatusRef['systemRole'];
  hasUnreadReply: boolean | null;
  lastMessageFailed: boolean | null;
}

/**
 * List rows (ticket list, dashboard queues) in the order of `ids`. PERF-01 / BF3: one statement (was 8: the tickets,
 * statuses, customers, primary phones, devices, issues, assignees and notification states one query each). Same rules
 * as before: the primary phone is hidden for an erased customer, an assignee without a membership row is "Former
 * member", issues are ordered by position.
 */
export async function ticketListItems(tx: ScopedTx, ids: string[], shop: ShopInfo, now = new Date()): Promise<TicketListItem[]> {
  if (ids.length === 0) return [];
  const rows = await tx.$queryRaw<TicketListRow[]>`
    SELECT t."id", t."number", t."warrantyOfTicketId", t."description", t."priority"::text AS "priority", t."dueAt",
           t."dueHasTime", t."statusCategory", t."createdAt", t."updatedAt", t."closedAt", t."quoteTotalMinor",
           t."currency"::text AS "currency", t."quoteDeclinedAt", t."paymentState", t."depositMinor", t."balanceDueMinor",
           t."assigneeUserId", u."name" AS "assigneeName", m."status"::text AS "assigneeStatus",
           c."id" AS "customerId", c."displayName" AS "customerName", (c."erasedAt" IS NOT NULL) AS "customerErased",
           (SELECT p."e164" FROM "customer_phones" p
             WHERE p."shopId" = t."shopId" AND p."customerId" = c."id" AND p."isPrimary" LIMIT 1) AS "primaryPhone",
           d."id" AS "deviceId", d."type"::text AS "deviceType", d."brand", d."model",
           ARRAY(SELECT i."label" FROM "ticket_issues" i
                  WHERE i."shopId" = t."shopId" AND i."ticketId" = t."id" ORDER BY i."position", i."id") AS "issues",
           s."id" AS "statusId", s."name" AS "statusName", s."colour" AS "statusColour",
           s."systemRole"::text AS "statusSystemRole",
           ns."hasUnreadReply", ns."lastMessageFailed"
      FROM "tickets" t
      JOIN "customers" c ON c."shopId" = t."shopId" AND c."id" = t."customerId"
      JOIN "devices" d ON d."shopId" = t."shopId" AND d."id" = t."deviceId"
      JOIN "ticket_statuses" s ON s."shopId" = t."shopId" AND s."id" = t."statusId"
      LEFT JOIN "memberships" m ON m."shopId" = t."shopId" AND m."userId" = t."assigneeUserId"
      LEFT JOIN "users" u ON u."id" = m."userId"
      LEFT JOIN "ticket_notification_states" ns ON ns."shopId" = t."shopId" AND ns."ticketId" = t."id"
     WHERE t."shopId" = app_current_shop_id() AND t."id" = ANY(${ids}::text[])`;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids
    .map((id) => byId.get(id))
    .filter((t): t is TicketListRow => !!t)
    .map((t) => {
      const erased = t.customerErased;
      return {
        id: t.id,
        number: t.number,
        numberLabel: formatTicketNumber(shop.prefix, t.number),
        isWarranty: t.warrantyOfTicketId !== null,
        customer: { id: t.customerId, displayName: t.customerName, primaryPhone: erased ? null : t.primaryPhone, erased },
        device: { id: t.deviceId, type: t.deviceType, brand: t.brand, model: t.model },
        issues: t.issues,
        description: t.description,
        status: { id: t.statusId, name: t.statusName, category: t.statusCategory as StatusCategory, colour: t.statusColour as StatusColour, systemRole: t.statusSystemRole },
        assignee: t.assigneeUserId
          ? t.assigneeStatus !== null
            ? { userId: t.assigneeUserId, name: t.assigneeName ?? '', active: t.assigneeStatus === 'ACTIVE' }
            : { userId: t.assigneeUserId, name: 'Former member', active: false }
          : null,
        priority: t.priority,
        dueAt: iso(t.dueAt),
        dueHasTime: t.dueHasTime,
        isOverdue: isOverdue({ statusCategory: t.statusCategory as StatusCategory, dueAt: t.dueAt }, now),
        createdAt: iso(t.createdAt),
        updatedAt: iso(t.updatedAt),
        closedAt: isoOrNull(t.closedAt),
        quoteTotal: t.quoteTotalMinor === null ? null : { amountMinor: t.quoteTotalMinor, currency: t.currency },
        quoteDeclined: t.quoteDeclinedAt !== null,
        // Sprint 3 B badges
        hasUnreadReply: t.hasUnreadReply ?? false,
        lastMessageFailed: t.lastMessageFailed ?? false,
        // Sprint 5 (§8.7): the list's payment chip.
        payment: { state: t.paymentState as TicketPaymentState, depositMinor: t.depositMinor, balanceDueMinor: t.balanceDueMinor },
      };
    });
}
