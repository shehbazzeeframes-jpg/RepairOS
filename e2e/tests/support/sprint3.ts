import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page, Request, Route } from '@playwright/test';
import {
  AddTicketItemInput,
  Attachment,
  AttachmentListResponse,
  ComposeContext,
  CustomerUpdateChannel,
  ErasePreview,
  ImportCommitResponse,
  ImportPreviewResponse,
  MessageLogResponse,
  MessagingAccountsResponse,
  MessagingSettings,
  NotificationTemplateListResponse,
  PrintData,
  PrintSettings,
  ProductListResponse,
  PublicDecisionResponse,
  PublicStatusPage,
  QuoteRevision,
  QuoteSummary,
  TicketDetail,
  QuoteSendPreview,
  QuoteSettings,
  RecordDecisionResponse,
  SendQuoteResponse,
  Service,
  ServiceListResponse,
  SmsUsageResponse,
  StagedUpload,
  TemplatePreview,
  TermsVersion,
  TicketItem,
  TicketItemsResponse,
  TicketMessage,
  ToSendResponse,
  UpdateTicketItemInput,
  computeLine,
  computeTicketTotals,
  discountFromPercent,
  quoteLinesFingerprint,
  type CurrencyCode,
  type Permission,
  type ServiceSearchResult,
} from '@repairos/contracts';
import { USER, apiError } from './mock-api';

/**
 * Sprint 3 additions to the in-memory fake API (mocked e2e suite). Every fixture and response is
 * parsed with the contracts, and line amounts come from the contracts' own engine, as the API does.
 */

const MEDIA = join(dirname(fileURLToPath(import.meta.url)), 'media');
export const FILES = 'https://files.test';
const T0 = '2026-12-01T10:00:00.000Z';
const inMin = (m: number) => new Date(Date.now() + m * 60_000).toISOString();
const signed = (name: string) => ({ url: `${FILES}/${name}`, expiresAt: inMin(5) });

export interface TicketQuoteState {
  itemsVersion: number;
  items: TicketItem[];
  revisions: QuoteRevision[];
  estimate: { amountMinor: number; currency: CurrencyCode } | null;
  declinedAt: string | null;
}

export interface Sprint3World {
  quotes: Record<string, TicketQuoteState>;
  attachments: Record<string, Attachment[]>;
  messages: Record<string, TicketMessage[]>;
  services: ServiceSearchResult[];
  products: ProductListResponse['items'];
  /** Compose context knobs (Send update / Send quote). */
  quietHoursActive: boolean;
  smsQuota: ComposeContext['smsQuota'];
  printSettings: PrintSettings;
  terms: TermsVersion;
  quoteSettings: QuoteSettings;
  messagingSettings: MessagingSettings;
  accounts: MessagingAccountsResponse;
  templates: NotificationTemplateListResponse;
  usage: SmsUsageResponse;
  toSend: ToSendResponse;
  unmatched: MessageLogResponse;
  publicPages: Record<string, PublicStatusPage>;
  /** Uploads whose file name contains this fail once with a network error (Retry works). */
  failFirstUploadOf: string | null;
  failedOnce: Set<string>;
  // What the page sent
  sentQuotes: unknown[];
  decisions: unknown[];
  sentMessages: unknown[];
  printLogs: unknown[];
  publicDecisions: unknown[];
  itemWrites: { method: string; body: unknown }[];
  stagedCount: number;
}

export const SVC_SCREEN = Service.parse({
  id: 'svc_screen13',
  code: 'SCR-IP13',
  name: 'Screen replacement',
  deviceType: 'PHONE',
  brand: 'Apple',
  model: 'iPhone 13',
  issueCode: 'SCREEN_CRACKED',
  priceMinor: 12999,
  currency: 'GBP',
  priceIncludesTax: true,
  taxClass: 'SERVICES',
  taxRate: null,
  taxRateFallback: false,
  durationMinutes: 60,
  warrantyDays: 90,
  notes: null,
  parts: [{ productId: 'prd_lcd13', name: 'LCD iPhone 13', sku: 'LCD-IP13', quantity: 1, chargeMode: 'INCLUDED', position: 0, priceMinor: 6000, archived: false }],
  archivedAt: null,
  version: 1,
  createdAt: T0,
  updatedAt: T0,
});

function searchRow(s: Service, over: Partial<ServiceSearchResult> = {}): ServiceSearchResult {
  return ServiceListResponse.shape.items.element.parse({
    ...s,
    rankGroup: 'EXACT_MODEL',
    isSuggested: false,
    appliesToLabel: s.model ? `${s.brand} ${s.model}` : s.brand ? `Any ${s.brand} phone` : 'Any device',
    partCount: s.parts.length,
    ...over,
  });
}

export function defaultServices(): ServiceSearchResult[] {
  return [
    searchRow(SVC_SCREEN),
    searchRow(
      Service.parse({ ...SVC_SCREEN, id: 'svc_battery', code: 'BAT-ANY', name: 'Battery replacement', model: null, issueCode: 'BATTERY', priceMinor: 5900, parts: [], durationMinutes: 45 }),
      { rankGroup: 'BRAND' },
    ),
    searchRow(
      Service.parse({ ...SVC_SCREEN, id: 'svc_diag', code: 'DIAG', name: 'Free diagnostic', deviceType: null, brand: null, model: null, issueCode: null, priceMinor: 0, taxClass: 'EXEMPT', parts: [], warrantyDays: 0, durationMinutes: 15 }),
      { rankGroup: 'ANY' },
    ),
  ];
}

export function defaultProducts(): ProductListResponse['items'] {
  return ProductListResponse.parse({
    items: [
      {
        id: 'prd_lcd13',
        kind: 'PART',
        name: 'LCD iPhone 13',
        sku: 'LCD-IP13',
        priceMinor: 6000,
        currency: 'GBP',
        costMinor: 3500,
        taxClass: 'GOODS',
        deviceType: 'PHONE',
        brand: 'Apple',
        model: 'iPhone 13',
        stockTracked: false,
        archivedAt: null,
        version: 1,
        createdAt: T0,
        updatedAt: T0,
        rankGroup: 'EXACT_MODEL',
        isSuggested: false,
      },
    ],
    nextCursor: null,
  }).items;
}

export const TERMS = TermsVersion.parse({
  id: 'tv_3',
  number: 3,
  body: '1. We will repair the device described on this receipt.\n2. Please back up your data.\n3. Our warranty covers the work done for the period on your quote.',
  isSample: false,
  createdBy: { userId: USER.id, name: USER.name },
  createdAt: T0,
});

let itemSeq = 100;

/** A line priced by the contracts' engine, as the API stores it. */
export function makeItem(
  over: Partial<TicketItem> & Pick<TicketItem, 'description' | 'unitPriceMinor'>,
  opts: { pricesIncludeTax?: boolean; currency?: CurrencyCode } = {},
): TicketItem {
  const base = {
    id: `itm_${++itemSeq}`,
    position: 0,
    kind: 'SERVICE' as const,
    serviceId: null,
    productId: null,
    parentItemId: null,
    chargeMode: null,
    quantity: 1,
    listUnitPriceMinor: over.unitPriceMinor,
    priceOverride: null,
    discountMinor: 0,
    discountPercentBp: null,
    discountReason: null,
    taxClass: 'SERVICES' as const,
    taxRateId: 'tax_vat',
    taxRateName: 'VAT',
    rateMilliPct: 20000,
    warrantyDays: 90,
    stockState: 'NOT_TRACKED' as const,
    stock: { state: 'NOT_TRACKED' as const, stockedQuantity: 0 },
    createdBy: { userId: USER.id, name: USER.name, active: true },
    createdAt: T0,
    updatedAt: T0,
    ...over,
  };
  return reprice(base as TicketItem, opts);
}

function reprice(i: TicketItem, opts: { pricesIncludeTax?: boolean; currency?: CurrencyCode } = {}): TicketItem {
  const a = computeLine(
    { quantity: i.quantity, unitPriceMinor: i.unitPriceMinor, discountMinor: i.discountMinor, taxClass: i.taxClass, rateMilliPct: i.rateMilliPct },
    { pricesIncludeTax: opts.pricesIncludeTax ?? true, currency: opts.currency ?? 'GBP' },
  );
  return TicketItem.parse({ ...i, grossMinor: a.grossMinor, netMinor: a.netMinor, taxMinor: a.taxMinor, totalMinor: a.totalMinor, rateMilliPct: a.rateMilliPct });
}

/** As the API (`computeTicketTotals` includes `grossSubtotalMinor`, M1). */
export function totalsOf(items: TicketItem[], currency: CurrencyCode = 'GBP', pricesIncludeTax = true) {
  return { currency, pricesIncludeTax, ...computeTicketTotals(items) };
}

export function newSprint3World(): Sprint3World {
  return {
    quotes: {},
    attachments: {},
    messages: {},
    services: defaultServices(),
    products: defaultProducts(),
    quietHoursActive: false,
    smsQuota: { level: 'OK', remaining: 212, overflowRemaining: 50 },
    printSettings: PrintSettings.parse({
      logo: null,
      logoAttachmentId: null,
      receiptFooter: 'Thank you for choosing Fix It Phones.',
      paperSize: 'A4',
      defaultReceiptFormat: 'THERMAL_80',
      labelSize: '57x32',
      afterCheckIn: 'NONE',
      showQrCode: true,
      vatNumber: 'GB123456789',
      ntn: null,
      strn: null,
      terms: { id: TERMS.id, number: 3, isSample: false, createdAt: T0 },
      version: 2,
      updatedAt: T0,
    }),
    terms: TERMS,
    quoteSettings: QuoteSettings.parse({
      quoteValidityDays: 14,
      quoteSentStatusId: 'st_approval',
      quoteApprovedStatusId: 'st_in_repair',
      quoteDeclinedStatusId: null,
      intakeSignature: 'OPTIONAL',
      pickupSignature: 'OFF',
      hiddenTargetWarning: false,
      updatedAt: T0,
    }),
    messagingSettings: MessagingSettings.parse({
      autoUpdatesEnabled: true,
      quietHoursEnabled: true,
      quietStart: '21:00',
      quietEnd: '08:00',
      smsMonthlyAllowance: 300,
      smsOverflowAllowance: 50,
      replyToEmail: null,
      whatsappMode: 'OFF',
      version: 1,
      updatedAt: T0,
    }),
    accounts: MessagingAccountsResponse.parse({ items: [], email: { status: 'ACTIVE', fromName: 'Fix It Phones', replyTo: null }, smsOffered: true }),
    templates: NotificationTemplateListResponse.parse({
      variables: [],
      items: (['SMS', 'WHATSAPP', 'EMAIL'] as const).flatMap((channel) => [
        {
          key: 'status:st_ready',
          name: 'Ready for pickup',
          statusId: 'st_ready',
          channel,
          subject: channel === 'EMAIL' ? '{{shop.name}}: your repair is ready' : null,
          body: 'Hi {{customer.firstName}}, your {{device.name}} ({{ticket.number}}) is ready for pickup. {{links.status}}',
          whatsappTemplate: null,
          isDefault: true,
          updatedBy: null,
          updatedAt: T0,
        },
        {
          key: 'quote_ready',
          name: 'Quote ready',
          statusId: null,
          channel,
          subject: channel === 'EMAIL' ? 'Your quote' : null,
          body: 'Hi {{customer.firstName}}, your quote is {{quote.total}}. Approve: {{links.approval}}',
          whatsappTemplate: null,
          isDefault: channel !== 'SMS',
          updatedBy: null,
          updatedAt: T0,
        },
      ]),
    }),
    usage: SmsUsageResponse.parse({
      month: '2026-12',
      allowance: 300,
      used: 212,
      overflowAllowance: 50,
      overflowUsed: 0,
      level: 'OK',
      percentUsed: 70,
      byDay: [
        { date: '2026-12-01', segments: 40 },
        { date: '2026-12-02', segments: 22 },
      ],
      topTickets: [{ ticket: { id: 'tkt_1042', numberLabel: 'T-1042' }, segments: 9 }],
      whatsappCount: 41,
      emailCount: 18,
      resetsAt: '2027-01-01T00:00:00.000Z',
    }),
    toSend: ToSendResponse.parse({ items: [], repliesCount: 0 }),
    unmatched: MessageLogResponse.parse({ items: [], nextCursor: null }),
    publicPages: {},
    failFirstUploadOf: null,
    failedOnce: new Set(),
    sentQuotes: [],
    decisions: [],
    sentMessages: [],
    printLogs: [],
    publicDecisions: [],
    itemWrites: [],
    stagedCount: 0,
  };
}

export function quoteFor(w: Sprint3World, t: TicketDetail): TicketQuoteState {
  w.quotes[t.id] ??= { itemsVersion: 1, items: [], revisions: [], estimate: t.estimate, declinedAt: null };
  return w.quotes[t.id]!;
}

export function message(over: Partial<TicketMessage> & Pick<TicketMessage, 'id' | 'status'>): TicketMessage {
  return TicketMessage.parse({
    ticketId: 'tkt_1042',
    customerId: 'cus_1',
    direction: 'OUTBOUND',
    channel: 'SMS',
    trigger: 'MANUAL',
    templateKey: 'status:st_ready',
    templateName: 'Ready for pickup',
    toDisplay: '0740 •••3456',
    fromDisplay: null,
    body: 'Hi Ali, your Apple iPhone 13 (T-1042) is ready for pickup.',
    subject: null,
    segments: 1,
    encoding: 'GSM7',
    skipReason: null,
    blockedReasons: [],
    scheduledFor: null,
    error: null,
    fallbackOfMessageId: null,
    quietHoursOverride: false,
    overQuota: false,
    manualSendUrl: null,
    hasMedia: false,
    sharedNumberCustomerCount: 0,
    sentBy: { userId: USER.id, name: USER.name, active: true },
    createdAt: inMin(-30),
    sentAt: inMin(-30),
    deliveredAt: null,
    failedAt: null,
    actions: [],
    ...over,
  });
}

export function photo(id: string, over: Partial<Attachment> = {}): Attachment {
  return Attachment.parse({
    id,
    ticketId: 'tkt_1042',
    kind: 'PHOTO',
    visibility: 'INTERNAL',
    caption: null,
    containsPersonalData: false,
    contentType: 'image/jpeg',
    width: 1600,
    height: 1200,
    byteSize: 120_000,
    thumb: signed('front-crack-thumb.jpg'),
    full: signed('front-crack.jpg'),
    signature: null,
    uploadedBy: { userId: 'usr_2', name: 'Sam Patel', active: true },
    createdAt: inMin(-60),
    canDelete: true,
    deleteNeedsReason: true,
    ...over,
  });
}

export function publicPage(over: Partial<PublicStatusPage> = {}): PublicStatusPage {
  const items = [
    makeItem({ description: 'Screen replacement', unitPriceMinor: 12999, warrantyDays: 90 }),
    makeItem({ description: 'LCD iPhone 13', unitPriceMinor: 0, chargeMode: 'INCLUDED', kind: 'PART', parentItemId: 'x', warrantyDays: null }),
    makeItem({ description: 'Screen protector', unitPriceMinor: 1500, taxClass: 'GOODS', warrantyDays: null }),
  ];
  return PublicStatusPage.parse({
    shop: {
      name: 'Fix It Phones',
      logo: signed('logo-gb.png'),
      phone: '020 7123 4567',
      phoneHref: 'tel:+442071234567',
      addressLines: ['12 High Street', 'London SW1A 1AA'],
      hoursToday: '9:00–18:00',
      hours: [],
      whatsappUrl: null,
      locale: 'en-GB',
      currency: 'GBP',
      timezone: 'Europe/London',
    },
    greetingName: 'Ali',
    ticket: {
      numberLabel: 'FIX-2207',
      deviceLabel: 'Apple iPhone 13',
      status: { name: 'Awaiting approval', colour: 'yellow', changedAt: inMin(-90), step: 'IN_PROGRESS', progressIndex: 1 },
      due: { dueAt: inMin(60 * 48), dueHasTime: false },
      closed: null,
    },
    notes: [{ body: 'The screen and the frame are both cracked. We have the part in stock.', createdAt: inMin(-80) }],
    photos: [{ id: 'ph1', caption: 'Crack, top left', thumb: signed('front-crack-thumb.jpg'), full: signed('front-crack.jpg'), createdAt: inMin(-85) }],
    quote: {
      revisionId: 'rev_2',
      label: 'Q2',
      state: 'PENDING',
      lines: items.map((i) => ({ description: i.description, quantity: i.quantity, unitPriceMinor: i.unitPriceMinor, discountMinor: i.discountMinor, discountPercentBp: i.discountPercentBp, totalMinor: i.totalMinor, warrantyDays: i.warrantyDays, chargeMode: i.chargeMode })),
      totals: totalsOf(items),
      expiresAt: inMin(60 * 24 * 13),
      terms: { number: 3, body: TERMS.body },
      decision: null,
      linkedRevisionSuperseded: false,
    },
    estimate: null,
    linkExpiresAt: null,
    ...over,
  });
}

type Handler = (route: Route, request: Request) => Promise<void> | void;
type Json = (route: Route, status: number, body: unknown) => Promise<void>;

export interface Sprint3Context {
  s3: Sprint3World;
  json: Json;
  guard: (route: Route, req: Request) => Promise<boolean>;
  findTicket: (id: string) => TicketDetail | undefined;
  permissions: () => readonly Permission[];
}

/** The ticket's `QuoteSummary` (LI5.5) from the fake world's lines, revisions and estimate, as the API builds it. */
export function quoteSummary(s3: Sprint3World, t: TicketDetail): QuoteSummary {
  const q = quoteFor(s3, t);
  const totals = totalsOf(q.items);
  const latest = q.revisions[q.revisions.length - 1] ?? null;
  const fp = quoteLinesFingerprint(q.items);
  const outOfDate = !!latest && (latest.state === 'PENDING' || latest.state === 'APPROVED') && quoteLinesFingerprint(latest.lines) !== fp;
  const source = q.items.length ? 'lines' : q.estimate ? 'estimate' : 'none';
  return QuoteSummary.parse({
    source,
    itemsVersion: q.itemsVersion,
    items: q.items,
    totals: q.items.length ? totals : null,
    total: source === 'lines' ? { amountMinor: totals.totalMinor, currency: 'GBP' } : q.estimate,
    estimate: q.estimate,
    latestRevision: latest ? { ...latest, lines: undefined } : null,
    isOutOfDate: outOfDate,
    outOfDateSince: outOfDate ? (latest!.state === 'APPROVED' ? 'approved' : 'sent') : null,
    outOfDateFromTotalMinor: outOfDate ? latest!.totals.totalMinor : null,
    declinedAt: q.declinedAt,
  });
}

/**
 * A ticket as GET /api/tickets/:id sends it: the Sprint 3 phase A fields (required in the contract) follow the fake
 * world's quote, photos and signatures.
 */
export function withSprint3(s3: Sprint3World, t: TicketDetail): TicketDetail {
  const files = s3.attachments[t.id] ?? [];
  return TicketDetail.parse({
    ...t,
    // BK5: the API reads the ticket's signature modes from the shop's current settings.
    signatureModes: { intake: s3.quoteSettings.intakeSignature, pickup: s3.quoteSettings.pickupSignature },
    quote: quoteSummary(s3, t),
    photoCount: files.filter((a) => a.kind === 'PHOTO').length,
    signatures: files
      .filter((a) => a.kind === 'SIGNATURE' && a.signature)
      .map((a) => ({
        attachmentId: a.id,
        context: a.signature!.context,
        signerName: a.signature!.signerName,
        termsVersionNumber: a.signature!.termsVersion?.number ?? null,
        createdAt: a.createdAt,
      })),
  });
}

function itemsResponse(c: Sprint3Context, t: TicketDetail, extra: Partial<TicketItemsResponse> = {}): TicketItemsResponse {
  const q = quoteFor(c.s3, t);
  const perms = c.permissions();
  return TicketItemsResponse.parse({
    ticketId: t.id,
    itemsVersion: q.itemsVersion,
    currency: 'GBP',
    pricesIncludeTax: true,
    items: q.items,
    totals: totalsOf(q.items),
    quote: quoteSummary(c.s3, t),
    canEdit: t.status.category !== 'CLOSED' && perms.includes('tickets.edit'),
    canDiscount: perms.includes('pos.discount'),
    ...extra,
  });
}

function newRevision(c: Sprint3World, t: TicketDetail, sentVia: QuoteRevision['sentVia']): QuoteRevision {
  const q = quoteFor(c, t);
  for (const r of q.revisions) if (r.state === 'PENDING') r.state = 'SUPERSEDED';
  const rev = QuoteRevision.parse({
    id: `rev_${q.revisions.length + 1}`,
    number: q.revisions.length + 1,
    label: `Q${q.revisions.length + 1}`,
    state: 'PENDING',
    lines: q.items,
    totals: totalsOf(q.items),
    termsVersion: { id: TERMS.id, number: 3 },
    sentVia,
    sentAt: sentVia === 'NONE' ? null : new Date().toISOString(),
    messageId: null,
    expiresAt: inMin(60 * 24 * 14),
    decision: null,
    createdBy: { userId: USER.id, name: USER.name, active: true },
    createdAt: new Date().toISOString(),
  });
  q.revisions.push(rev);
  q.declinedAt = null;
  return rev;
}

function compose(c: Sprint3World, t: TicketDetail, templateKey: string | null, channel: string | null, body?: string): ComposeContext {
  const ch = (channel ?? 'SMS') as 'SMS' | 'EMAIL' | 'WHATSAPP';
  const text = body ?? `Hi Ali, your ${t.device.brand} ${t.device.model} (${t.numberLabel}) ${templateKey === 'quote_ready' ? 'quote is ready: https://app.test/s/AbCdEfGhIjKlMnOpQrStUv#quote' : 'is ready for pickup. https://app.test/s/AbCdEfGhIjKlMnOpQrStUv'}`;
  return ComposeContext.parse({
    templates: [
      { key: 'status:st_ready', name: 'Ready for pickup' },
      { key: 'general_update', name: 'General update' },
    ],
    channels: [
      { channel: 'SMS', address: '0740 •••3456', isPreferred: true, delivery: 'AUTOMATIC', useApprovedTemplate: false, overQuota: c.smsQuota.level === 'ALLOWANCE_USED_UP' },
      { channel: 'EMAIL', address: 'a•••@example.com', isPreferred: false, delivery: 'AUTOMATIC', useApprovedTemplate: false, overQuota: false },
    ].filter((x) => !(x.channel === 'SMS' && c.smsQuota.level === 'OVERFLOW_USED_UP')),
    excluded: [
      { channel: 'WHATSAPP', reasonCode: 'CHANNEL_OFF', reasonText: 'WhatsApp isn’t set up for this shop' },
      ...(c.smsQuota.level === 'OVERFLOW_USED_UP' ? [{ channel: 'SMS', reasonCode: 'QUOTA_USED_UP', reasonText: 'SMS allowance used up until 1 January' }] : []),
    ],
    defaultChannel: c.smsQuota.level === 'OVERFLOW_USED_UP' ? 'EMAIL' : 'SMS',
    preview: TemplatePreview.parse({
      channel: ch,
      subject: ch === 'EMAIL' ? 'Fix It Phones: update on your repair' : null,
      text,
      sms: ch === 'SMS' ? { segments: text.length > 160 ? Math.ceil(text.length / 153) : 1, encoding: 'GSM7', characters: text.length } : null,
      stopNoticeAppended: false,
      whatsappApprovedText: null,
      ticketNumberLabel: t.numberLabel,
    }),
    quietHours: { active: c.quietHoursActive, endsAt: c.quietHoursActive ? inMin(9 * 60) : null },
    smsQuota: c.smsQuota,
    smsAppUrl: null,
    prefersCall: false,
    muted: false,
  });
}

const idAt = (req: Request, i: number) => decodeURIComponent(new URL(req.url()).pathname.split('/')[i]!);

/** Handlers keyed like mockApi's ("METHOD /api/path/:param"). */
export function sprint3Handlers(c: Sprint3Context): Record<string, Handler> {
  const { s3, json, guard } = c;
  const ticketOr404 = async (route: Route, req: Request) => {
    const t = c.findTicket(idAt(req, 3));
    if (!t) await json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
    return t;
  };
  return {
    // ---- Lines & quote
    'GET /api/tickets/:id/items': async (route, req) => {
      const t = await ticketOr404(route, req);
      if (t) return json(route, 200, itemsResponse(c, t));
    },
    'POST /api/tickets/:id/items': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const q = quoteFor(s3, t);
      const body = AddTicketItemInput.parse(req.postDataJSON());
      s3.itemWrites.push({ method: 'POST', body });
      if (body.itemsVersion !== q.itemsVersion) return json(route, 409, apiError(409, 'STALE_RECORD', 'The quote changed.'));
      // Decision L4: a tax-exempt custom line needs pos.discount.
      if (body.item.kind === 'CUSTOM' && body.item.taxClass === 'EXEMPT' && !c.permissions().includes('pos.discount')) {
        return json(route, 403, apiError(403, 'FORBIDDEN', 'You don’t have permission to do that.'));
      }
      if (body.item.kind === 'SERVICE') {
        const svcId = body.item.serviceId;
        const s = s3.services.find((x) => x.id === svcId)!;
        const parent = makeItem({ description: s.name, unitPriceMinor: s.priceMinor, serviceId: s.id, taxClass: s.taxClass, warrantyDays: s.warrantyDays, rateMilliPct: s.taxClass === 'EXEMPT' ? 0 : 20000, taxRateName: s.taxClass === 'EXEMPT' ? null : 'VAT' });
        q.items.push(parent);
        if (s.id === SVC_SCREEN.id) q.items.push(makeItem({ description: 'LCD iPhone 13', unitPriceMinor: 0, listUnitPriceMinor: 0, kind: 'PART', productId: 'prd_lcd13', parentItemId: parent.id, chargeMode: 'INCLUDED', taxClass: 'GOODS', warrantyDays: null }));
      } else if (body.item.kind === 'PART') {
        const p = s3.products.find((x) => x.id === (body.item as { productId: string }).productId)!;
        q.items.push(makeItem({ description: p.name, unitPriceMinor: p.priceMinor, kind: 'PART', productId: p.id, taxClass: p.taxClass, warrantyDays: null }));
      } else {
        q.items.push(makeItem({ description: body.item.description, unitPriceMinor: body.item.unitPrice.amountMinor, listUnitPriceMinor: null, kind: 'CUSTOM', taxClass: body.item.taxClass ?? 'SERVICES', warrantyDays: null }));
      }
      q.items.forEach((i, n) => (i.position = n));
      q.itemsVersion += 1;
      return json(route, 201, itemsResponse(c, t, { skippedParts: [] }));
    },
    /** Sprint 5 §15.4 (here for `itemsResponse`): a no-charge copy of the original's covered line. */
    'POST /api/tickets/:id/items/warranty': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const q = quoteFor(s3, t);
      const body = req.postDataJSON() as { itemsVersion: number; fromInvoiceLineId?: string; fromTicketItemId?: string };
      s3.itemWrites.push({ method: 'POST', body });
      if (body.itemsVersion !== q.itemsVersion) return json(route, 409, apiError(409, 'STALE_RECORD', 'The quote changed.'));
      const line = t.warrantyOf?.coveredLines?.find((l) => l.invoiceLineId === body.fromInvoiceLineId || l.ticketItemId === body.fromTicketItemId);
      if (!line) return json(route, 409, apiError(409, 'WARRANTY_LINE_NOT_COVERED', 'Not covered.'));
      if (line.status !== 'ACTIVE' && !c.permissions().includes('pos.discount')) return json(route, 409, apiError(409, 'WARRANTY_LINE_NOT_COVERED', 'Not covered.'));
      q.items.push(makeItem({ description: line.description, unitPriceMinor: 0, listUnitPriceMinor: line.priceMinor, warrantyDays: 0, position: q.items.length }));
      q.itemsVersion += 1;
      return json(route, 201, itemsResponse(c, t));
    },
    'PATCH /api/tickets/:id/items/:itemId': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const q = quoteFor(s3, t);
      const body = UpdateTicketItemInput.parse(req.postDataJSON());
      s3.itemWrites.push({ method: 'PATCH', body });
      if (body.itemsVersion !== q.itemsVersion) return json(route, 409, apiError(409, 'STALE_RECORD', 'The quote changed.'));
      if ((body.priceOverride !== undefined || body.discount !== undefined) && !c.permissions().includes('pos.discount'))
        return json(route, 403, apiError(403, 'FORBIDDEN', 'Only owners and managers can change prices'));
      const id = idAt(req, 5);
      q.items = q.items.map((i) => {
        if (i.id !== id) return i;
        let next: TicketItem = { ...i };
        if (body.quantity !== undefined) next.quantity = body.quantity;
        if (body.description !== undefined) next.description = body.description;
        if (body.unitPriceMinor !== undefined) next.unitPriceMinor = body.unitPriceMinor;
        if (body.priceOverride === null) next = { ...next, unitPriceMinor: i.listUnitPriceMinor ?? i.unitPriceMinor, priceOverride: null };
        else if (body.priceOverride) next = { ...next, unitPriceMinor: body.priceOverride.unitPriceMinor, priceOverride: { reason: body.priceOverride.reason.code, note: body.priceOverride.reason.note } };
        if (body.discount === null) next = { ...next, discountMinor: 0, discountPercentBp: null, discountReason: null };
        else if (body.discount) {
          const gross = next.unitPriceMinor * next.quantity;
          const amount = body.discount.percentBp !== undefined ? discountFromPercent(gross, body.discount.percentBp, 'GBP') : body.discount.amountMinor!;
          next = { ...next, discountMinor: amount, discountPercentBp: body.discount.percentBp ?? null, discountReason: { reason: body.discount.reason.code, note: body.discount.reason.note } };
        }
        return reprice(next);
      });
      q.itemsVersion += 1;
      return json(route, 200, itemsResponse(c, t));
    },
    'DELETE /api/tickets/:id/items/:itemId': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const q = quoteFor(s3, t);
      const id = idAt(req, 5);
      const withIncluded = new URL(req.url()).searchParams.get('withIncluded') !== 'false';
      q.items = q.items.filter((i) => i.id !== id && !(withIncluded && i.parentItemId === id)).map((i) => (i.parentItemId === id ? { ...i, parentItemId: null } : i));
      q.itemsVersion += 1;
      return json(route, 200, itemsResponse(c, t));
    },
    'POST /api/tickets/:id/items/from-estimate': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const q = quoteFor(s3, t);
      q.items.push(makeItem({ description: 'Repair estimate', unitPriceMinor: q.estimate!.amountMinor, listUnitPriceMinor: null, kind: 'CUSTOM', warrantyDays: null }));
      q.itemsVersion += 1;
      return json(route, 201, itemsResponse(c, t));
    },
    'GET /api/tickets/:id/quote/revisions': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      return json(route, 200, { items: [...quoteFor(s3, t).revisions].reverse() });
    },
    'GET /api/tickets/:id/quote/send-preview': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const q = quoteFor(s3, t);
      return json(
        route,
        200,
        QuoteSendPreview.parse({
          itemsVersion: q.itemsVersion,
          source: q.items.length ? 'lines' : q.estimate ? 'estimate' : 'none',
          lines: q.items,
          totals: totalsOf(q.items),
          validUntil: inMin(60 * 24 * 14),
          compose: compose(s3, t, 'quote_ready', new URL(req.url()).searchParams.get('channel')),
          canSend: computeTicketTotals(q.items).totalMinor > 0,
          blockedBy: computeTicketTotals(q.items).totalMinor > 0 ? null : 'QUOTE_EMPTY',
        }),
      );
    },
    'POST /api/tickets/:id/quote/send': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const body = req.postDataJSON() as { copyOnly?: boolean; channel?: string };
      s3.sentQuotes.push(body);
      const rev = newRevision(s3, t, body.copyOnly ? 'COPIED' : ((body.channel ?? 'SMS') as QuoteRevision['sentVia']));
      return json(
        route,
        201,
        SendQuoteResponse.parse({ revision: rev, messageId: body.copyOnly ? null : 'msg_q', approvalUrl: 'https://app.test/s/AbCdEfGhIjKlMnOpQrStUv?q=1#quote', movedToStatusId: null, items: itemsResponse(c, t) }),
      );
    },
    'POST /api/tickets/:id/quote/decision': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const body = req.postDataJSON() as { revisionId?: string; decision: 'APPROVED' | 'DECLINED'; channel: 'PHONE' | 'IN_PERSON'; note: string };
      s3.decisions.push(body);
      const q = quoteFor(s3, t);
      const rev = body.revisionId ? q.revisions.find((r) => r.id === body.revisionId)! : newRevision(s3, t, 'NONE');
      rev.state = body.decision;
      rev.decision = {
        id: 'dec_1',
        revisionId: rev.id,
        decision: body.decision,
        channel: body.channel,
        via: null,
        signerName: null,
        reason: body.note,
        ip: null,
        userAgent: null,
        signatureAttachmentId: null,
        recordedBy: { userId: USER.id, name: USER.name, active: true },
        createdAt: new Date().toISOString(),
      };
      if (body.decision === 'DECLINED') q.declinedAt = new Date().toISOString();
      return json(route, 201, RecordDecisionResponse.parse({ revision: rev, movedToStatusId: null, items: itemsResponse(c, t) }));
    },
    'GET /api/shop/quote-settings': (route) => json(route, 200, s3.quoteSettings),

    // ---- Price list
    'GET /api/services': (route, req) => {
      const u = new URL(req.url());
      const q = (u.searchParams.get('q') ?? '').toLowerCase();
      const archived = u.searchParams.get('archived') ?? 'active';
      const items = s3.services
        .filter((s) => (archived === 'all' ? true : archived === 'archived' ? !!s.archivedAt : !s.archivedAt))
        .filter((s) => !q || q.split(/\s+/).every((w) => `${s.name} ${s.model ?? ''} ${s.code ?? ''}`.toLowerCase().includes(w)));
      return json(route, 200, ServiceListResponse.parse({ items, nextCursor: null }));
    },
    'GET /api/services/suggestions': (route, req) => {
      const issues = (new URL(req.url()).searchParams.get('issueCode') ?? '').split(',');
      const items = s3.services.filter((s) => s.issueCode && issues.includes(s.issueCode)).map((s) => ({ ...s, isSuggested: true }));
      return json(route, 200, ServiceListResponse.parse({ items, nextCursor: null }));
    },
    'GET /api/services/:id': (route, req) => {
      const row = s3.services.find((s) => s.id === idAt(req, 3));
      if (!row) return json(route, 404, apiError(404, 'NOT_FOUND', 'Not found'));
      return json(route, 200, Service.parse({ ...SVC_SCREEN, ...row, taxRate: null, taxRateFallback: false, notes: null, parts: row.id === SVC_SCREEN.id ? SVC_SCREEN.parts : [], version: 1, createdAt: T0, updatedAt: T0 }));
    },
    'POST /api/services': async (route, req) => {
      if (!(await guard(route, req))) return;
      const b = req.postDataJSON() as { name: string; price: { amountMinor: number } };
      const s = Service.parse({ ...SVC_SCREEN, id: `svc_${s3.services.length + 1}`, code: null, name: b.name, priceMinor: b.price.amountMinor, parts: [] });
      s3.services.push(searchRow(s));
      return json(route, 201, s);
    },
    'GET /api/products': (route) => json(route, 200, ProductListResponse.parse({ items: s3.products, nextCursor: null })),
    'POST /api/services/import/preview': (route) =>
      json(
        route,
        200,
        ImportPreviewResponse.parse({
          previewId: 'imp_1',
          expiresAt: inMin(30),
          priceListVersion: 3,
          separator: ',',
          unknownColumns: ['colour'],
          counts: { create: 2, update: 1, unchanged: 0, error: 1 },
          rows: [
            { rowNumber: 2, outcome: 'CREATE', serviceId: null, name: 'Back glass', appliesToLabel: 'Apple iPhone 14', priceMinor: 8900, changedFields: [], errors: [] },
            { rowNumber: 3, outcome: 'CREATE', serviceId: null, name: 'Camera lens', appliesToLabel: 'Any Apple phone', priceMinor: 4900, changedFields: [], errors: [] },
            { rowNumber: 4, outcome: 'UPDATE', serviceId: 'svc_screen13', name: 'Screen replacement', appliesToLabel: 'Apple iPhone 13', priceMinor: 13999, changedFields: ['price'], errors: [] },
            { rowNumber: 5, outcome: 'ERROR', serviceId: null, name: 'Mystery fix', appliesToLabel: null, priceMinor: null, changedFields: [], errors: [{ column: 'price', message: "Row 5: price 'abc' is not a number" }] },
          ],
        }),
      ),
    'POST /api/services/import/:previewId/commit': (route) =>
      json(route, 200, ImportCommitResponse.parse({ created: 2, updated: 1, unchanged: 0, skipped: 1, errorCsvUrl: '/api/services/import/imp_1/errors.csv', priceListVersion: 4 })),
    'GET /api/services/import/:previewId/errors.csv': (route) =>
      route.fulfill({ status: 200, headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="price-list-errors.csv"' }, body: 'name,price,errors\nMystery fix,abc,price not a number\n' }),
    'GET /api/services/export.csv': (route) =>
      route.fulfill({ status: 200, headers: { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="price-list-2026-12-09.csv"' }, body: '﻿code,name,price\nSCR-IP13,Screen replacement,129.99\n' }),

    // ---- Photos & signatures
    'GET /api/tickets/:id/attachments': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const items = s3.attachments[t.id] ?? [];
      return json(route, 200, AttachmentListResponse.parse({ items, photoCount: items.filter((a) => a.kind === 'PHOTO').length, photoLimit: 20 }));
    },
    'POST /api/tickets/:id/attachments': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const name = /filename="([^"]+)"/.exec(req.postDataBuffer()?.toString('latin1') ?? '')?.[1] ?? 'photo.jpg';
      if (s3.failFirstUploadOf && name.includes(s3.failFirstUploadOf) && !s3.failedOnce.has(name)) {
        s3.failedOnce.add(name);
        return route.abort('connectionreset');
      }
      const list = (s3.attachments[t.id] ??= []);
      const a = photo(`att_${list.length + 1}`, { ticketId: t.id, uploadedBy: { userId: USER.id, name: USER.name, active: true }, createdAt: new Date().toISOString(), deleteNeedsReason: false, thumb: signed('front-thumb.jpg'), full: signed('front.jpg') });
      list.push(a);
      return json(route, 201, a);
    },
    'PATCH /api/tickets/:id/attachments/:aid': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const list = (s3.attachments[t.id] ??= []);
      const b = req.postDataJSON() as Partial<Attachment>;
      const a = list.find((x) => x.id === idAt(req, 5))!;
      Object.assign(a, b);
      return json(route, 200, a);
    },
    'DELETE /api/tickets/:id/attachments/:aid': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      s3.attachments[t.id] = (s3.attachments[t.id] ?? []).filter((x) => x.id !== idAt(req, 5));
      return route.fulfill({ status: 204 });
    },
    'POST /api/tickets/:id/signatures': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const a = photo('sig_1', { kind: 'SIGNATURE', contentType: 'image/png', canDelete: false, signature: { context: 'INTAKE', signerName: 'Ali Khan', termsVersion: { id: TERMS.id, number: 3 } }, thumb: signed('logo-gb.png'), full: signed('logo-gb.png') });
      (s3.attachments[t.id] ??= []).push(a);
      return json(route, 201, a);
    },
    'POST /api/attachments/staged': (route, req) => {
      const purpose = /name="purpose"\r\n\r\n(\w+)/.exec(req.postDataBuffer()?.toString('latin1') ?? '')?.[1] ?? 'TICKET_PHOTO';
      s3.stagedCount += 1;
      return json(
        route,
        201,
        StagedUpload.parse({ stagedId: `stg_${s3.stagedCount}`, purpose, width: 800, height: 600, byteSize: 1000, thumb: signed(purpose === 'SIGNATURE' ? 'logo-gb.png' : 'front-thumb.jpg'), expiresAt: inMin(60 * 24) }),
      );
    },
    'DELETE /api/attachments/staged/:stagedId': (route) => route.fulfill({ status: 204 }),

    // ---- Print
    'GET /api/shop/print-settings': (route) => json(route, 200, s3.printSettings),
    'PATCH /api/shop/print-settings': async (route, req) => {
      if (!(await guard(route, req))) return;
      const b = req.postDataJSON() as Partial<PrintSettings>;
      s3.printSettings = PrintSettings.parse({ ...s3.printSettings, ...b, version: s3.printSettings.version + 1 });
      return json(route, 200, s3.printSettings);
    },
    'GET /api/shop/terms': (route) => json(route, 200, s3.terms),
    'GET /api/shop/terms/versions': (route) => json(route, 200, { items: [s3.terms, { ...s3.terms, id: 'tv_2', number: 2, createdAt: '2026-11-01T10:00:00.000Z' }] }),
    'POST /api/shop/terms': (route, req) => {
      s3.terms = TermsVersion.parse({ ...s3.terms, id: `tv_${s3.terms.number + 1}`, number: s3.terms.number + 1, body: (req.postDataJSON() as { body: string }).body, createdAt: new Date().toISOString() });
      return json(route, 201, s3.terms);
    },
    'GET /api/tickets/:id/print-data': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const doc = new URL(req.url()).searchParams.get('document');
      const q = quoteFor(s3, t);
      const shop = { name: 'Fix It Phones', country: 'GB', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London', logo: null, addressLines: ['12 High Street', 'London SW1A 1AA'], phone: '020 7123 4567', vatNumber: 'GB123456789', ntn: null, strn: null };
      const header = { id: t.id, numberLabel: t.numberLabel, barcodeValue: t.numberLabel, dueAt: t.dueAt, dueHasTime: false, priority: t.priority };
      const body =
        doc === 'device_label'
          ? { document: 'device_label', generatedAt: new Date().toISOString(), labelSize: '57x32', shop: { name: shop.name, locale: shop.locale, timezone: shop.timezone }, ticket: header, customerShortName: 'Ali K.', deviceLabel: `${t.device.brand} ${t.device.model}` }
          : {
              document: 'intake_receipt',
              generatedAt: new Date().toISOString(),
              title: 'Repair intake receipt – not a tax invoice',
              shop,
              settings: { paperSize: 'A4', defaultReceiptFormat: 'THERMAL_80', receiptFooter: 'Thank you.', showQrCode: true },
              ticket: { ...header, checkedInAt: t.createdAt, staffFirstName: 'Alex' },
              customer: { displayName: t.customer.displayName, primaryPhone: '07400 123456', erased: false },
              device: { type: t.device.type, brand: t.device.brand, model: t.device.model, colour: t.device.colour, identifierLast4: '…3809', identifierKind: 'IMEI', lockSummary: 'PIN given' },
              issues: t.issues.map((i) => i.label),
              description: t.description,
              checklist: { failed: ['Screen'], passedCount: 1, untestedCount: 3, allPassed: false },
              conditionNotes: null,
              accessories: ['Case'],
              quote: { source: q.items.length ? 'lines' : q.estimate ? 'estimate' : 'none', lines: q.items, totals: q.items.length ? totalsOf(q.items) : null, estimate: q.estimate },
              terms: { id: TERMS.id, number: 3, body: TERMS.body },
              signature: null,
              statusUrl: 'https://app.test/s/AbCdEfGhIjKlMnOpQrStUv',
            };
      return json(route, 200, PrintData.parse(body));
    },
    'POST /api/tickets/:id/print-log': (route, req) => {
      s3.printLogs.push(req.postDataJSON());
      return json(route, 201, { copy: s3.printLogs.length, eventId: `evt_${s3.printLogs.length}` });
    },
    'POST /api/tickets/:id/public-link/copy': (route) => json(route, 200, { url: 'https://app.test/s/AbCdEfGhIjKlMnOpQrStUv', createdNew: false, expiresAt: null }),
    'POST /api/tickets/:id/public-link/reset': (route) => json(route, 200, { revoked: true }),

    // ---- Messages
    'GET /api/tickets/:id/messages': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      return json(route, 200, { items: s3.messages[t.id] ?? [] });
    },
    'GET /api/tickets/:id/messages/compose': async (route, req) => {
      const t = (await ticketOr404(route, req))!;
      const u = new URL(req.url());
      return json(route, 200, compose(s3, t, u.searchParams.get('templateKey'), u.searchParams.get('channel')));
    },
    'POST /api/tickets/:id/messages': async (route, req) => {
      if (!(await guard(route, req))) return;
      const t = (await ticketOr404(route, req))!;
      const b = req.postDataJSON() as { channel?: string; sendAt?: string; customBody?: string };
      s3.sentMessages.push(b);
      const scheduled = s3.quietHoursActive && b.sendAt !== 'now' && b.channel !== 'EMAIL';
      const m = message({ id: `msg_${s3.sentMessages.length}`, ticketId: t.id, channel: (b.channel ?? 'SMS') as 'SMS', status: scheduled ? 'SCHEDULED' : 'SENT', scheduledFor: scheduled ? inMin(9 * 60) : null, createdAt: new Date().toISOString(), quietHoursOverride: s3.quietHoursActive && b.sendAt === 'now' });
      (s3.messages[t.id] ??= []).push(m);
      return json(route, 201, m);
    },
    'POST /api/notification-templates/preview': (route, req) => {
      const b = req.postDataJSON() as { body?: string; channel: 'SMS' | 'EMAIL' | 'WHATSAPP' };
      const text = (b.body ?? '').replace(/\{\{customer\.firstName\}\}/g, 'Ali').replace(/\{\{[^}]+\}\}/g, 'T-1042');
      if (/\{\{customer\.name\}\}/.test(b.body ?? '')) return json(route, 400, apiError(400, 'TEMPLATE_INVALID', 'Unknown variable {{customer.name}} at character 4'));
      const unicode = [...text].map((ch, index) => ({ ch, index })).filter((x) => x.ch === '’');
      return json(
        route,
        200,
        TemplatePreview.parse({
          channel: b.channel,
          subject: null,
          text,
          sms: b.channel === 'SMS' ? { segments: unicode.length ? Math.max(1, Math.ceil(text.length / 67)) : text.length > 160 ? Math.ceil(text.length / 153) : 1, encoding: unicode.length ? 'UCS2' : 'GSM7', characters: text.length, unicodeCharacters: unicode.map((u) => ({ char: u.ch, index: u.index, replacement: "'" })), overMax: false } : null,
          stopNoticeAppended: false,
          whatsappApprovedText: null,
          ticketNumberLabel: 'T-1042',
        }),
      );
    },
    'POST /api/messages/:id/retry': (route) => json(route, 201, message({ id: 'msg_retry', status: 'QUEUED' })),
    'POST /api/messages/:id/mark-sent': (route) => json(route, 200, message({ id: 'msg_ms', status: 'SENT_MANUALLY', channel: 'WHATSAPP' })),
    'POST /api/messages/:id/dismiss': (route) => json(route, 200, {}),
    'POST /api/messages/:id/link': (route) => json(route, 200, message({ id: 'msg_link', direction: 'INBOUND', status: 'RECEIVED' })),
    'GET /api/messages/to-send': (route) => json(route, 200, s3.toSend),
    'GET /api/messages/unmatched': (route) => json(route, 200, s3.unmatched),
    'GET /api/messages': (route) => json(route, 200, MessageLogResponse.parse({ items: (s3.messages.tkt_1042 ?? []).map((m) => ({ ...m, ticket: { id: 'tkt_1042', numberLabel: 'T-1042' } })), nextCursor: null })),
    'PATCH /api/tickets/:id/notifications': (route, req) => json(route, 200, req.postDataJSON()),
    'GET /api/customers/:id/update-channel': (route) =>
      json(route, 200, CustomerUpdateChannel.parse({ autoUpdatesEnabled: true, channel: 'SMS', delivery: 'AUTOMATIC', toDisplay: '0740 •••3456', prefersCall: false, blockedText: null })),
    'GET /api/customers/:id/erase-preview': (route) =>
      json(route, 200, ErasePreview.parse({ openTickets: 0, signatures: 3, personalDataPhotos: 2, otherPhotos: 6, messages: 14, quoteDecisions: 1, activePublicLinks: 1 })),

    // ---- Settings → Notifications
    'GET /api/shop/messaging-settings': (route) => json(route, 200, s3.messagingSettings),
    'PATCH /api/shop/messaging-settings': async (route, req) => {
      if (!(await guard(route, req))) return;
      s3.messagingSettings = MessagingSettings.parse({ ...s3.messagingSettings, ...(req.postDataJSON() as object), version: s3.messagingSettings.version + 1 });
      return json(route, 200, s3.messagingSettings);
    },
    'GET /api/shop/messaging-accounts': (route) => json(route, 200, s3.accounts),
    'GET /api/notification-templates': (route) => json(route, 200, s3.templates),
    'PUT /api/notification-templates/:key/:channel': (route, req) => {
      const key = idAt(req, 3);
      const channel = idAt(req, 4);
      const t = s3.templates.items.find((x) => x.key === key && x.channel === channel)!;
      Object.assign(t, req.postDataJSON(), { isDefault: false });
      return json(route, 200, t);
    },
    'GET /api/shop/sms-usage': (route) => json(route, 200, s3.usage),

    // ---- Public page (no auth)
    'GET /api/public/s/:token': (route, req) => {
      const page = s3.publicPages[idAt(req, 4)];
      if (!page) return json(route, 404, apiError(404, 'PUBLIC_LINK_NOT_FOUND', 'This link is no longer valid.'));
      const linked = Number(new URL(req.url()).searchParams.get('q') ?? 0);
      const q = page.quote;
      return json(route, 200, PublicStatusPage.parse({ ...page, quote: q ? { ...q, linkedRevisionSuperseded: linked > 0 && linked < Number(q.label.slice(1)) } : null }));
    },
    'POST /api/public/s/:token/quote/:revisionId/decision': (route, req) => {
      const body = req.postDataJSON() as { decision: 'APPROVED' | 'DECLINED' };
      s3.publicDecisions.push(body);
      return json(route, 200, PublicDecisionResponse.parse({ decision: body.decision, decidedAt: new Date().toISOString(), alreadyDecided: false, message: 'Thanks – Fix It Phones has been told.' }));
    },
  };
}

/** Serves the photo/logo fixtures for the signed URLs above. */
export async function routeMedia(page: Page): Promise<void> {
  await page.route(`${FILES}/**`, (route) => {
    const name = new URL(route.request().url()).pathname.slice(1);
    try {
      const body = readFileSync(join(MEDIA, name));
      return route.fulfill({ status: 200, body, contentType: name.endsWith('.png') ? 'image/png' : 'image/jpeg' });
    } catch {
      return route.fulfill({ status: 404, body: '' });
    }
  });
}
