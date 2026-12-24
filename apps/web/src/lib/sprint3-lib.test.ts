import {
  DeviceLabelData,
  GlobalSearchResponse,
  IntakeReceiptData,
  PublicStatusPage,
  QuoteRevision,
  TicketItem,
  TicketMessage,
  computeLine,
  type AttachmentListResponse,
} from '@repairos/contracts';
import { renderDeviceLabel, renderIntakeReceipt } from '@repairos/print';
import { describe, expect, it } from 'vitest';
import { photoTile, photosOf, signedUrlsExpiring, withVisibility } from './attachments';
import { buildCreateTicketInput, checkInProblems, checkInQuoteSummary, emptyCheckIn, isWorthDrafting } from './check-in';
import { messageHeadline, messageStatusChip, sharedNumberText } from './message-display';
import { uploadErrorFor } from './photo-transport';
import {
  checklistFor,
  labelFormatFor,
  labelInput,
  passcodeState,
  quoteFor,
  receiptFormatFor,
  receiptInput,
  taxIdFor,
  thermalLengthMm,
} from './print-mapping';
import { nbTicket, nextUrlExpiry, publicQuery, statusSentence, statusTone } from './public-status';
import {
  decisionTarget,
  draftFromItem,
  durationText,
  lineTaxLabel,
  parsePercentBp,
  percentText,
  planLineUpdate,
  priceModeLabel,
  quoteStrip,
  sendQuoteLabel,
  taxRowLabel,
  unitCellText,
} from './quote';
import { resolveScan, ticketIdFromPath } from './scan';
import { apiPath } from './sprint3-queries';

const T = '2026-12-09T10:42:00.000Z';
const money = (n: number) => `£${(n / 100).toFixed(2)}`;

function item(over: Partial<TicketItem> = {}): TicketItem {
  return TicketItem.parse({
    id: 'it1',
    position: 0,
    kind: 'SERVICE',
    serviceId: 'svc1',
    productId: null,
    parentItemId: null,
    chargeMode: null,
    description: 'Screen replacement',
    quantity: 1,
    listUnitPriceMinor: 12999,
    unitPriceMinor: 12999,
    priceOverride: null,
    discountMinor: 0,
    discountPercentBp: null,
    discountReason: null,
    taxClass: 'SERVICES',
    taxRateId: 'r1',
    taxRateName: 'VAT',
    rateMilliPct: 20000,
    grossMinor: 12999,
    netMinor: 10833,
    taxMinor: 2166,
    totalMinor: 12999,
    warrantyDays: 90,
    stockState: 'NOT_TRACKED',
    stock: { state: 'NOT_TRACKED', stockedQuantity: 0 },
    createdBy: null,
    createdAt: T,
    updatedAt: T,
    ...over,
  });
}

const GBP = { currency: 'GBP' as const, pricesIncludeTax: true };

describe('Edit line plan (B3/B4, R1 preview via computeLine)', () => {
  it('a manager discount needs a reason and previews with the contracts engine', () => {
    const i = item();
    const draft = { ...draftFromItem(i, 'GBP'), discountMode: 'percent' as const, discount: '10' };
    const noReason = planLineUpdate(i, draft, { ...GBP, canDiscount: true });
    expect(noReason.body).toBeNull();
    expect(noReason.errors.reason).toBe('Choose a reason');
    const expected = computeLine({ quantity: 1, unitPriceMinor: 12999, discountPercentBp: 1000, taxClass: 'SERVICES', rateMilliPct: 20000 }, { currency: 'GBP', pricesIncludeTax: true });
    expect(noReason.previewTotalMinor).toBe(expected.totalMinor);
    const ok = planLineUpdate(i, { ...draft, reason: 'GOODWILL' }, { ...GBP, canDiscount: true });
    expect(ok.body).toEqual({ discount: { percentBp: 1000, reason: { code: 'GOODWILL', note: null } } });
  });

  it('a price override on a service line is sent as priceOverride; back to list price clears it', () => {
    const i = item();
    const over = planLineUpdate(i, { ...draftFromItem(i, 'GBP'), price: '119.99', reason: 'PRICE_MATCH' }, { ...GBP, canDiscount: true });
    expect(over.body).toEqual({ priceOverride: { unitPriceMinor: 11999, reason: { code: 'PRICE_MATCH', note: null } } });
    const changed = item({ unitPriceMinor: 11999, priceOverride: { reason: 'PRICE_MATCH', note: null } });
    const back = planLineUpdate(changed, { ...draftFromItem(changed, 'GBP'), price: '129.99' }, { ...GBP, canDiscount: true });
    expect(back.body).toEqual({ priceOverride: null });
  });

  it('without pos.discount only the description changes; a custom line keeps its own price', () => {
    const i = item();
    const fd = planLineUpdate(i, { ...draftFromItem(i, 'GBP'), description: 'Screen', price: '1.00', discount: '5' }, { ...GBP, canDiscount: false });
    expect(fd.body).toEqual({ description: 'Screen' });
    const c = item({ kind: 'CUSTOM', serviceId: null, listUnitPriceMinor: null });
    const custom = planLineUpdate(c, { ...draftFromItem(c, 'GBP'), price: '100' }, { ...GBP, canDiscount: false });
    expect(custom.body).toEqual({ unitPriceMinor: 10000 });
  });

  it('a custom line carries an optional warranty (Sprint 5 WA1.2); other lines never send one', () => {
    const c = item({ kind: 'CUSTOM', serviceId: null, listUnitPriceMinor: null, warrantyDays: null });
    expect(planLineUpdate(c, { ...draftFromItem(c, 'GBP'), warrantyDays: 30 }, { ...GBP, canDiscount: false }).body).toEqual({ warrantyDays: 30 });
    const w = item({ kind: 'CUSTOM', serviceId: null, listUnitPriceMinor: null, warrantyDays: 30 });
    expect(planLineUpdate(w, draftFromItem(w, 'GBP'), { ...GBP, canDiscount: false }).body).toBeNull();
    expect(planLineUpdate(w, { ...draftFromItem(w, 'GBP'), warrantyDays: null }, { ...GBP, canDiscount: false }).body).toEqual({ warrantyDays: null });
    expect(planLineUpdate(w, { ...draftFromItem(w, 'GBP'), warrantyDays: 0 }, { ...GBP, canDiscount: false }).body).toEqual({ warrantyDays: null });
    const svc = item();
    expect(planLineUpdate(svc, { ...draftFromItem(svc, 'GBP'), warrantyDays: 5 }, { ...GBP, canDiscount: true }).body).toBeNull();
  });

  it("OTHER needs a note; a discount over the line amount is the engine's error", () => {
    const i = item();
    const other = planLineUpdate(i, { ...draftFromItem(i, 'GBP'), discount: '5', reason: 'OTHER' }, { ...GBP, canDiscount: true });
    expect(other.errors.note).toBe('Say why');
    const tooBig = planLineUpdate(i, { ...draftFromItem(i, 'GBP'), discount: '500', reason: 'GOODWILL' }, { ...GBP, canDiscount: true });
    expect(tooBig.errors.discount).toBe("Discount can't be more than the line amount");
  });

  it('PKR discounts are whole rupees (R16) in the preview', () => {
    const i = item({ unitPriceMinor: 499900, listUnitPriceMinor: 499900, taxClass: 'EXEMPT', rateMilliPct: 0, taxRateName: null });
    const plan = planLineUpdate(i, { ...draftFromItem(i, 'PKR'), discountMode: 'percent', discount: '3.33', reason: 'BUNDLE' }, { currency: 'PKR', pricesIncludeTax: false, canDiscount: true });
    expect(plan.previewTotalMinor! % 100).toBe(0);
  });
});

describe('quote display', () => {
  const rev = QuoteRevision.omit({ lines: true }).parse({
    id: 'rev2',
    number: 2,
    label: 'Q2',
    state: 'PENDING',
    totals: { currency: 'GBP', pricesIncludeTax: true, grossSubtotalMinor: 14499, subtotalMinor: 12083, discountTotalMinor: 0, taxTotalMinor: 2416, taxLines: [], totalMinor: 14499, exemptNetMinor: 0, lineCount: 2 },
    termsVersion: null,
    sentVia: 'WHATSAPP',
    sentAt: T,
    messageId: 'm1',
    expiresAt: '2026-12-23T10:42:00.000Z',
    decision: null,
    createdBy: null,
    createdAt: T,
  });
  const time = () => '10:42';
  const date = () => '23/12/2026';
  it('status strip says how and when it was sent', () => {
    expect(quoteStrip({ latestRevision: null }, money, time, date)).toEqual({ state: 'NOT_SENT', text: 'Not sent' });
    expect(quoteStrip({ latestRevision: rev }, money, time, date).text).toBe('Q2 sent by WhatsApp 10:42 · £144.99');
    expect(quoteStrip({ latestRevision: { ...rev, state: 'EXPIRED' } }, money, time, date).text).toBe('Q2 expired 23/12/2026');
  });
  it('primary button label follows the quote state (R15)', () => {
    expect(sendQuoteLabel({ latestRevision: null, isOutOfDate: false })).toBe('Send quote');
    expect(sendQuoteLabel({ latestRevision: rev, isOutOfDate: false })).toBe('Resend quote');
    expect(sendQuoteLabel({ latestRevision: rev, isOutOfDate: true })).toBe('Send updated quote');
  });
  it('record approval acts on the pending revision unless the lines changed', () => {
    expect(decisionTarget({ latestRevision: rev, isOutOfDate: false, itemsVersion: 4 })).toEqual({ revisionId: 'rev2' });
    expect(decisionTarget({ latestRevision: rev, isOutOfDate: true, itemsVersion: 4 })).toEqual({ itemsVersion: 4 });
  });
  it('labels', () => {
    expect(lineTaxLabel({ taxClass: 'EXEMPT', rateMilliPct: 0 })).toBe('Exempt');
    expect(lineTaxLabel({ taxClass: 'GOODS', rateMilliPct: 8250 })).toBe('8.25%');
    expect(taxRowLabel({ name: 'VAT', rateMilliPct: 20000 }, true)).toBe('Includes VAT 20%');
    expect(taxRowLabel({ name: 'GST', rateMilliPct: 18000 }, false)).toBe('GST 18%');
    expect(unitCellText({ unitPriceMinor: 0, chargeMode: 'INCLUDED' }, money)).toBe('—');
    expect(unitCellText({ unitPriceMinor: 0, chargeMode: null }, money)).toBe('Free');
    expect(percentText(1050)).toBe('10.5%');
    expect(parsePercentBp('12,5')).toBe(1250);
    expect(parsePercentBp('101')).toBeNull();
    expect(priceModeLabel(true, 'GB')).toBe('incl. VAT');
    expect(priceModeLabel(false, 'US')).toBe('excl. sales tax');
    expect(durationText(90)).toBe('1 h 30 min');
    expect(durationText(2880)).toBe('2 days');
  });
});

describe('check-in additions', () => {
  const base = { ...emptyCheckIn('2026-12-11'), customer: { id: 'c1', displayName: 'Ali Khan', primaryPhone: null, email: null, archived: false }, customerDone: true, deviceChoice: 'd1', device: { id: 'd1', type: 'PHONE' as const, brand: 'Apple', model: 'iPhone 13' }, deviceDone: true, issues: ['SCREEN_CRACKED' as const] };
  const line = { key: 'l1', source: { kind: 'SERVICE' as const, serviceId: 'svc1' }, label: 'Screen replacement', unitPriceMinor: 12999, quantity: 1 };
  it('sends lines, staged photos, the signature and mute; drops the estimate when lines exist', () => {
    const body = buildCreateTicketInput({ ...base, items: [line], estimate: '100', notificationsMuted: true }, 'GBP', {
      stagedAttachmentIds: ['st1'],
      intakeSignature: { stagedId: 'sig1', termsVersionId: 'tv3', signerName: 'Ali Khan' },
    });
    expect(body).toMatchObject({
      items: [{ item: { kind: 'SERVICE', serviceId: 'svc1' }, quantity: 1 }],
      estimate: null,
      stagedAttachmentIds: ['st1'],
      intakeSignature: { stagedId: 'sig1', termsVersionId: 'tv3', signerName: 'Ali Khan' },
      notificationsMuted: true,
    });
    const plain = buildCreateTicketInput(base, 'GBP');
    expect(plain).not.toHaveProperty('items');
    expect(plain).not.toHaveProperty('notificationsMuted');
  });
  it('a required signature blocks Create; lines make it worth a draft; the summary line', () => {
    expect(checkInProblems(base, { signatureRequired: true, hasSignature: false }).map((p) => p.key)).toEqual(['signature']);
    expect(checkInProblems(base, { signatureRequired: true, hasSignature: true })).toEqual([]);
    expect(isWorthDrafting({ ...emptyCheckIn(''), items: [line] })).toBe(true);
    expect(checkInQuoteSummary([line, { ...line, key: 'l2', label: 'Battery', unitPriceMinor: 5000 }], money)).toBe('Screen replacement + 1 more · £179.99');
  });
});

describe('messages on the timeline', () => {
  const msg = (over: Partial<TicketMessage>) =>
    TicketMessage.parse({
      id: 'm1', ticketId: 't1', customerId: 'c1', direction: 'OUTBOUND', channel: 'SMS', trigger: 'STATUS', templateKey: 'status:x', templateName: 'Ready for pickup',
      toDisplay: '0740 •••3456', fromDisplay: null, body: 'Hi', subject: null, segments: 1, encoding: 'GSM7', status: 'DELIVERED', skipReason: null, blockedReasons: [],
      scheduledFor: null, error: null, fallbackOfMessageId: null, quietHoursOverride: false, overQuota: false, manualSendUrl: null, hasMedia: false,
      sharedNumberCustomerCount: 0, sentBy: null, createdAt: T, sentAt: T, deliveredAt: T, failedAt: null, actions: [], ...over,
    });
  it('chips say the current status in words', () => {
    expect(messageStatusChip(msg({}), () => '14:02')).toMatchObject({ label: 'Delivered 14:02', tone: 'success' });
    expect(messageStatusChip(msg({ status: 'FAILED', error: { code: '30003', message: "Number can't receive SMS" } }), () => '')).toMatchObject({ label: "Failed: Number can't receive SMS", tone: 'error' });
    expect(messageStatusChip(msg({ status: 'SKIPPED', skipReason: 'STATUS_CHANGED' }), () => '').label).toBe('Not sent: status changed');
    expect(messageStatusChip(msg({ status: 'BLOCKED', blockedReasons: [{ channel: 'SMS', reason: 'OPTED_OUT' }, { channel: 'EMAIL', reason: 'NO_EMAIL' }] }), () => '').label).toBe('Blocked: opted out of SMS, no email');
    expect(messageStatusChip(msg({ status: 'SENT_MANUALLY', channel: 'WHATSAPP' }), () => '').label).toBe('Sent from WhatsApp (delivery unknown)');
  });
  it('headline and shared number', () => {
    expect(messageHeadline(msg({}))).toBe('SMS to 0740 •••3456 · Ready for pickup');
    expect(messageHeadline(msg({ direction: 'INBOUND', status: 'RECEIVED' }), 'Ali')).toBe('Ali replied by SMS');
    expect(sharedNumberText(msg({ direction: 'INBOUND', sharedNumberCustomerCount: 1 }))).toBe('Matched by phone; also used by 1 other customer');
  });
});

describe('scan anywhere', () => {
  const search = (exact: string | null) => async () =>
    GlobalSearchResponse.parse({
      tickets: exact ? [{ id: exact, numberLabel: 'T-1042', customerDisplayName: 'Ali Khan', deviceLabel: 'Apple iPhone 13', status: { id: 's', name: 'In repair', category: 'OPEN', colour: 'blue', systemRole: null } }] : [],
      customers: [],
      devices: [],
      exactMatch: exact ? { kind: 'ticket', ticketId: exact } : null,
    });
  it('opens the exact ticket; any prefix; already open; not found; not a ticket number', async () => {
    expect(await resolveScan('R-1042', search('tkt_1'), null)).toEqual({ kind: 'open', ticketId: 'tkt_1', label: 'T-1042' });
    expect(await resolveScan('T-1042', search('tkt_1'), 'tkt_1')).toEqual({ kind: 'already-open', label: 'T-1042' });
    expect(await resolveScan('T-9999', search(null), null)).toEqual({ kind: 'not-found', label: 'T-9999' });
    expect((await resolveScan('ABCDEFG', search(null), null)).kind).toBe('not-a-ticket');
    expect(ticketIdFromPath('/tickets/tkt_1')).toBe('tkt_1');
    expect(ticketIdFromPath('/tickets/new')).toBeNull();
  });
});

describe('print mapping (PrintData → @repairos/print)', () => {
  const data = IntakeReceiptData.parse({
    document: 'intake_receipt',
    generatedAt: T,
    title: 'Repair intake receipt – not a tax invoice',
    shop: { name: 'Fix It Phones', country: 'GB', currency: 'GBP', locale: 'en-GB', timezone: 'Europe/London', logo: null, addressLines: ['1 High St'], phone: '020 7123 4567', vatNumber: 'GB123456789', ntn: null, strn: null },
    settings: { paperSize: 'A4', defaultReceiptFormat: 'THERMAL_80', receiptFooter: 'Thanks', showQrCode: true },
    ticket: { id: 't1', numberLabel: 'T-1042', barcodeValue: 'T-1042', dueAt: T, dueHasTime: false, priority: 'URGENT', checkedInAt: T, staffFirstName: 'Alex' },
    customer: { displayName: 'Ali Khan', primaryPhone: '07400 123456', erased: false },
    device: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13', colour: 'Blue', identifierLast4: '…3809', identifierKind: 'IMEI', lockSummary: 'PIN given' },
    issues: ['Screen cracked'],
    description: null,
    checklist: { failed: ['Screen'], passedCount: 3, untestedCount: 2, allPassed: false },
    conditionNotes: null,
    accessories: ['Case'],
    quote: { source: 'estimate', lines: [], totals: null, estimate: { amountMinor: 12900, currency: 'GBP' } },
    terms: { id: 'tv1', number: 1, body: 'Terms' },
    signature: null,
    statusUrl: 'https://app.example/s/abc',
  });
  it('never prints a passcode; maps checklist, tax id, estimate', () => {
    const r = receiptInput(data, { logoDataUrl: null });
    expect(r.device.passcode).toBe('on_file');
    expect(r.device.imei).toBe('…3809');
    expect(r.shop.taxId).toEqual({ label: 'VAT No.', value: 'GB123456789' });
    expect(r.ticket.priority).toBe('Urgent');
    expect(r.quote?.kind).toBe('estimate');
    expect(checklistFor(data.checklist)).toEqual([
      { label: 'Screen', result: 'fail' },
      { label: '3 checks passed', result: 'pass' },
      { label: '2 not tested', result: 'untested' },
    ]);
    expect(passcodeState('Passcode not shared')).toBe('not_provided');
    expect(passcodeState('No passcode')).toBe('none');
    expect(taxIdFor({ ...data.shop, vatNumber: null, ntn: '1234567-8', strn: null })).toEqual({ label: 'Tax IDs', value: 'NTN 1234567-8' });
    expect(quoteFor({ source: 'none', lines: [], totals: null, estimate: null }, 'en-GB')).toBeNull();
  });
  it('BUG-01: title per country, terms version, QR when showQrCode is on, "Quote to follow" without a quote', () => {
    const r = receiptInput({ ...data, quote: { source: 'none', lines: [], totals: null, estimate: null } });
    expect(r.shop.country).toBe('GB');
    expect(r.termsVersion).toBe(1);
    expect(r.ticket.statusQrCode).toBe(true);
    expect(r.quote).toBeNull();
    expect(r.quoteToFollow).toBe(true);
    expect(receiptInput(data).quoteToFollow).toBe(false);
    expect(receiptInput({ ...data, settings: { ...data.settings, showQrCode: false } }).ticket.statusQrCode).toBe(false);
    expect(receiptInput({ ...data, statusUrl: null }).ticket.statusQrCode).toBe(false);
    const html = renderIntakeReceipt(r, { paper: 'a4' });
    expect(html).toContain('Repair intake receipt – not a VAT invoice');
    expect(html).toContain('Terms and conditions (version 1)');
    expect(html).toContain('data-qr-value="https://app.example/s/abc"');
    expect(html).toContain('Quote to follow');
  });
  it('BUG-02: the device label carries the Urgent priority', () => {
    const label = DeviceLabelData.parse({
      document: 'device_label',
      generatedAt: T,
      labelSize: '57x32',
      shop: { name: 'Fix It Phones', locale: 'en-GB', timezone: 'Europe/London' },
      ticket: { id: 't1', numberLabel: 'T-1042', barcodeValue: 'T-1042', dueAt: T, dueHasTime: false, priority: 'URGENT' },
      customerShortName: 'Ali K.',
      deviceLabel: 'Apple iPhone 13',
    });
    expect(labelInput(label).priority).toBe('Urgent');
    expect(labelInput({ ...label, ticket: { ...label.ticket, priority: 'NORMAL' } }).priority).toBeNull();
    expect(renderDeviceLabel(labelInput(label), { size: '57x32mm' })).toContain('URGENT');
  });
  it('format: asked, then remembered, then the shop default; thermal length', () => {
    expect(receiptFormatFor('A4', null, data.settings)).toBe('A4');
    expect(receiptFormatFor(null, 'THERMAL_80', { ...data.settings, defaultReceiptFormat: 'FULL_PAGE' })).toBe('THERMAL_80');
    expect(receiptFormatFor(null, null, { paperSize: 'LETTER', defaultReceiptFormat: 'FULL_PAGE' })).toBe('LETTER');
    expect(labelFormatFor('51x25')).toBe('LABEL_51x25');
    expect(thermalLengthMm(960)).toBe(256); // 254 mm + 2 mm tail
    expect(thermalLengthMm(10)).toBe(50);
  });
});

describe('public status helpers', () => {
  const page = PublicStatusPage.parse({
    shop: { name: 'Fix It', logo: null, phone: null, phoneHref: null, addressLines: [], hoursToday: '9:00–18:00', hours: [], whatsappUrl: null, locale: 'en-GB', currency: 'GBP', timezone: 'Europe/London' },
    greetingName: 'Ali',
    ticket: { numberLabel: 'FIX-2207', deviceLabel: 'Apple iPhone 13', status: { name: 'Diagnosing', colour: 'blue', changedAt: T, step: 'IN_PROGRESS', progressIndex: 1 }, due: null, closed: null },
    notes: [],
    photos: [{ id: 'p1', caption: null, thumb: { url: 'https://x/t', expiresAt: '2026-12-09T10:47:00.000Z' }, full: { url: 'https://x/f', expiresAt: '2026-12-09T10:46:00.000Z' }, createdAt: T }],
    quote: null,
    estimate: null,
    linkExpiresAt: null,
  });
  it('wording, tone, non-breaking ticket number, earliest URL expiry, query passthrough', () => {
    expect(nbTicket('FIX-2207')).toBe('FIX‑2207');
    expect(statusSentence(page)).toBe("We're checking your device. We'll send you a price before we start.");
    expect(statusTone('READY', null)).toBe('success');
    expect(statusTone('IN_PROGRESS', 'PENDING')).toBe('warning');
    expect(nextUrlExpiry(page)).toBe(Date.parse('2026-12-09T10:46:00.000Z'));
    expect(publicQuery({ v: 's', q: '1' })).toBe('?v=s&q=1');
    expect(publicQuery({})).toBe('');
  });
});

describe('attachments and transport', () => {
  const list: AttachmentListResponse = {
    items: [
      { id: 'a2', ticketId: 't', kind: 'PHOTO', visibility: 'CUSTOMER', caption: null, containsPersonalData: false, contentType: 'image/jpeg', width: 1, height: 1, byteSize: 1, thumb: { url: 'https://x/t2', expiresAt: T }, full: { url: 'https://x/f2', expiresAt: T }, signature: null, uploadedBy: { userId: 'u', name: 'Sam', active: true }, createdAt: '2026-12-09T11:00:00.000Z', canDelete: true, deleteNeedsReason: true },
      { id: 'a1', ticketId: 't', kind: 'PHOTO', visibility: 'INTERNAL', caption: 'Crack', containsPersonalData: false, contentType: 'image/jpeg', width: 1, height: 1, byteSize: 1, thumb: null, full: { url: 'https://x/f1', expiresAt: '2030-01-01T00:00:00.000Z' }, signature: null, uploadedBy: null, createdAt: T, canDelete: false, deleteNeedsReason: false },
    ],
    photoCount: 2,
    photoLimit: 20,
  };
  it('tiles in upload order with the API delete rule; expiry check; optimistic visibility', () => {
    const photos = photosOf(list);
    expect(photos.map((p) => p.id)).toEqual(['a1', 'a2']);
    expect(photoTile(photos[0]!, 0, 'T-1', () => 'x')).toMatchObject({ thumbUrl: 'https://x/f1', deletion: 'none', alt: 'Photo 1 of T-1' });
    expect(photoTile(photos[1]!, 1, 'T-1', () => 'x').deletion).toBe('with-reason');
    expect(signedUrlsExpiring(list, Date.parse(T))).toBe(true);
    expect(withVisibility(list, 'a1', 'CUSTOMER').items.find((a) => a.id === 'a1')?.visibility).toBe('CUSTOMER');
  });
  it('maps upload failures to retryable or final', () => {
    expect(uploadErrorFor(0, '')).toMatchObject({ code: 'NETWORK', isRetryable: true });
    expect(uploadErrorFor(415, JSON.stringify({ statusCode: 415, code: 'HEIC_UNSUPPORTED', message: 'x' }))).toMatchObject({ code: 'HEIC_UNSUPPORTED', isRetryable: false });
    expect(uploadErrorFor(503, 'oops')).toMatchObject({ code: 'STORAGE_UNAVAILABLE', isRetryable: true });
    expect(uploadErrorFor(413, '')).toMatchObject({ code: 'FILE_TOO_LARGE', isRetryable: false });
  });
  it('apiPath fills params and drops empty query values', () => {
    expect(apiPath('/api/tickets/:id/items/:itemId', { id: 't 1', itemId: 'i' }, { withIncluded: 'false', x: null, y: '' })).toBe('/api/tickets/t%201/items/i?withIncluded=false');
  });
});
