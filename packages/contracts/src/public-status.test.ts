import { describe, expect, it } from 'vitest';
import {
  API_ERROR_STATUS,
  ApiErrorCode,
  ChangeTicketStatusInput,
  CreateTicketInput,
  CustomerExportManifest,
  EraseCustomerInput,
  PublicDecisionInput,
  PublicToken,
  SPRINT3_TIMELINE_EVENT_TYPES,
  TIMELINE_EVENT_TYPES,
  TIMELINE_FILTER_TYPES,
  TicketTimelineItem,
  customerExportFilePath,
  customerExportZipFilename,
  PublicStatusQuery,
  linkedRevisionSuperseded,
  publicLinkState,
  publicProgressIndex,
  publicProgressStep,
  publicStatusUrl,
  redactPublicTokens,
  webhookTimestampFresh,
} from './index';

const now = new Date('2026-12-09T12:00:00Z');

describe('public link (SEC1, B31)', () => {
  it('token is 22 base64url chars', () => {
    expect(PublicToken.safeParse('AbCdEfGhIjKlMnOpQrStUv').success).toBe(true);
    expect(PublicToken.safeParse('short').success).toBe(false);
    expect(PublicToken.safeParse('AbCdEfGhIjKlMnOpQrSt+/').success).toBe(false);
  });
  it('valid while open and 30 days after closing; revoked wins', () => {
    expect(publicLinkState({ revokedAt: null }, { closedAt: null }, now)).toBe('VALID');
    expect(publicLinkState({ revokedAt: null }, { closedAt: '2026-11-10T12:00:01Z' }, now)).toBe('VALID');
    expect(publicLinkState({ revokedAt: null }, { closedAt: '2026-11-09T12:00:00Z' }, now)).toBe('EXPIRED');
    expect(publicLinkState({ revokedAt: '2026-12-01T00:00:00Z' }, { closedAt: null }, now)).toBe('REVOKED');
    expect(publicLinkState({ revokedAt: null, purpose: 'EMAIL_OPT_OUT' }, { closedAt: '2020-01-01T00:00:00Z' }, now)).toBe('VALID');
  });
  it('urls carry only the token (+ channel hint, #quote)', () => {
    expect(publicStatusUrl('https://app.repairos.com/', 'AbCdEfGhIjKlMnOpQrStUv')).toBe('https://app.repairos.com/s/AbCdEfGhIjKlMnOpQrStUv');
    expect(publicStatusUrl('https://app.repairos.com', 'tok', { via: 'w', quote: true })).toBe('https://app.repairos.com/s/tok?v=w#quote');
  });
  it('tokens are redacted from log lines', () => {
    expect(redactPublicTokens('GET /api/public/s/AbCdEfGhIjKlMnOpQrStUv 200')).toBe('GET /api/public/s/[token] 200');
    expect(redactPublicTokens('POST /api/public/unsubscribe/AbCdEfGhIjKlMnOpQrStUv')).toBe('POST /api/public/unsubscribe/[token]');
    expect(redactPublicTokens('GET /s/AbCdEfGhIjKlMnOpQrStUv?v=s')).toBe('GET /s/[token]?v=s');
  });
  it('progress steps from categories', () => {
    expect(publicProgressStep('OPEN', 'INITIAL')).toBe('RECEIVED');
    expect(publicProgressStep('OPEN', null)).toBe('IN_PROGRESS');
    expect(publicProgressStep('WAITING', null)).toBe('IN_PROGRESS');
    expect(publicProgressStep('READY', null)).toBe('READY');
    expect(publicProgressStep('CLOSED', 'COLLECTED')).toBe('COLLECTED');
    expect(publicProgressStep('CLOSED', 'CANCELLED')).toBe('CANCELLED');
    expect(publicProgressStep('CLOSED', null)).toBe('CANCELLED');
  });
  it('decision: approve needs the checkbox; reason only for declines', () => {
    expect(PublicDecisionInput.safeParse({ decision: 'APPROVED' }).success).toBe(false);
    expect(PublicDecisionInput.safeParse({ decision: 'APPROVED', accept: true, name: 'Ali' }).success).toBe(true);
    expect(PublicDecisionInput.safeParse({ decision: 'APPROVED', accept: true, reason: 'x' }).success).toBe(false);
    expect(PublicDecisionInput.parse({ decision: 'DECLINED', reason: ' Too expensive ' }).reason).toBe('Too expensive');
    expect(PublicDecisionInput.safeParse({ decision: 'DECLINED', reason: 'x'.repeat(501) }).success).toBe(false);
  });
});

describe('webhooks (SEC3)', () => {
  it('replay window ±5 minutes', () => {
    const t = now.getTime() / 1000;
    expect(webhookTimestampFresh(t - 300, now)).toBe(true);
    expect(webhookTimestampFresh(t - 301, now)).toBe(false);
    expect(webhookTimestampFresh(t + 301, now)).toBe(false);
    expect(webhookTimestampFresh(Number.NaN, now)).toBe(false);
  });
  it('signature failures are 403, public link misses 404', () => {
    expect(API_ERROR_STATUS.WEBHOOK_SIGNATURE_INVALID).toBe(403);
    expect(API_ERROR_STATUS.PUBLIC_LINK_NOT_FOUND).toBe(404);
    expect(API_ERROR_STATUS.UNSUPPORTED_FILE_TYPE).toBe(415);
    expect(API_ERROR_STATUS.FILE_TOO_LARGE).toBe(413);
    expect(API_ERROR_STATUS.IMAGE_UNREADABLE).toBe(422);
    expect(API_ERROR_STATUS.STORAGE_UNAVAILABLE).toBe(503);
    expect(new Set(ApiErrorCode.options).size).toBe(ApiErrorCode.options.length);
  });
});

describe('timeline (Sprint 3 kinds)', () => {
  const base = { id: 'e1', createdAt: '2026-12-09T12:00:00.000Z', actor: null };
  it('14 Sprint 3 kinds; payment_recorded stays reserved; messages filter', () => {
    expect(SPRINT3_TIMELINE_EVENT_TYPES).toHaveLength(14);
    expect(TIMELINE_EVENT_TYPES).toHaveLength(28);
    expect(new Set(TIMELINE_EVENT_TYPES).size).toBe(28);
    expect(TIMELINE_FILTER_TYPES.messages).toEqual(['message_sent', 'message_received', 'approval_requested']);
    expect(TIMELINE_FILTER_TYPES.all).toContain('printed');
  });
  it('parses the new item shapes', () => {
    const items = [
      { ...base, type: 'attachment_added', data: { count: 1, photos: [{ attachmentId: 'a', kind: 'PHOTO', visibility: 'INTERNAL', thumb: null, deleted: false }] } },
      { ...base, type: 'attachment_deleted', data: { attachmentId: 'a', kind: 'PHOTO', reason: 'PERSONAL_DATA' } },
      { ...base, type: 'printed', data: { document: 'intake_receipt', format: 'THERMAL_80', copy: 2, copies: 1 } },
      { ...base, type: 'approval_decided', data: { revisionId: 'r', revisionNumber: 2, decision: 'APPROVED', channel: 'LINK', via: 'WHATSAPP', reason: null, signerName: 'Ali' } },
      { ...base, type: 'item_added', data: { itemId: 'i', kind: 'CUSTOM', description: 'Repair estimate', quantity: 1, total: { amountMinor: 12_000, currency: 'USD' }, parentItemId: null, isCustom: true } },
      { ...base, type: 'message_sent', data: { messageId: 'm', message: null } },
      { ...base, type: 'public_link_revoked', data: { reason: 'staff_reset' } },
      {
        ...base,
        type: 'payment_recorded',
        data: { action: 'deposit', amountMinor: 5000, currency: 'USD', invoice: null, creditNote: null, paymentIds: ['p'], methods: ['Cash'], balanceDueMinor: null },
      },
      { ...base, type: 'invoice_emailed', data: { document: 'invoice', messageId: 'm', numberDisplay: 'INV-00042', toMasked: 'j•••@gmail.com' } },
    ];
    for (const i of items) expect(TicketTimelineItem.safeParse(i).success, i.type).toBe(true);
    // Sprint 5 (PR1.4): printing a ticket invoice is a `printed` event too; unknown documents are still rejected.
    expect(TicketTimelineItem.safeParse({ ...base, type: 'printed', data: { document: 'invoice', format: 'A4', copy: 1, copies: 1 } }).success).toBe(true);
    expect(TicketTimelineItem.safeParse({ ...base, type: 'printed', data: { document: 'warranty_card', format: 'A4', copy: 1, copies: 1 } }).success).toBe(false);
  });
});

describe('ticket inputs extended for Sprint 3', () => {
  it('check-in accepts an intake signature and mute; Collect a pickup signature', () => {
    const sig = { stagedId: 'u1', termsVersionId: 't3', signerName: 'Ali Khan' };
    const r = CreateTicketInput.safeParse({ customerId: 'c', deviceId: 'd', issues: [{ code: 'BATTERY' }], intakeSignature: sig, notificationsMuted: true });
    expect(r.success).toBe(true);
    expect(CreateTicketInput.safeParse({ customerId: 'c', deviceId: 'd', issues: [{ code: 'BATTERY' }], intakeSignature: { ...sig, signerName: '' } }).success).toBe(false);
    expect(ChangeTicketStatusInput.safeParse({ statusId: 's', pickupSignature: sig }).success).toBe(true);
  });
  it('erase can purge all photos', () => {
    expect(EraseCustomerInput.parse({ confirm: 'ERASE', deleteAllPhotos: true }).deleteAllPhotos).toBe(true);
    expect(EraseCustomerInput.safeParse({ confirm: 'ERASE' }).success).toBe(true);
  });
});

describe('customer export ZIP (B17)', () => {
  it('file paths and filename', () => {
    expect(customerExportFilePath('T-1042', 'att1', 'image/jpeg')).toBe('files/T-1042/att1.jpg');
    expect(customerExportFilePath('T-1042', 'sig1', 'image/png')).toBe('files/T-1042/sig1.png');
    expect(customerExportZipFilename('c1', '2026-12-09')).toBe('customer-c1-2026-12-09.zip');
  });
  it('manifest schema', () => {
    const m = {
      formatVersion: 2,
      exportedAt: now.toISOString(),
      customerId: 'c1',
      shopName: 'FixIt',
      counts: { tickets: 1, devices: 1, photos: 1, signatures: 0, messages: 0, quoteDecisions: 0 },
      files: [{ path: 'files/T-1042/a.jpg', attachmentId: 'a', ticketNumber: 'T-1042', kind: 'PHOTO', contentType: 'image/jpeg', byteSize: 10, sha256: 'a'.repeat(64), createdAt: now.toISOString() }],
    };
    expect(CustomerExportManifest.safeParse(m).success).toBe(true);
    expect(CustomerExportManifest.safeParse({ ...m, formatVersion: 1 }).success).toBe(false);
  });
});

describe('design review asks (R3, R8, §15)', () => {
  it('R8: quote links carry the revision number; an older link is flagged, the latest stays approvable', () => {
    expect(publicStatusUrl('https://a.co', 'tok', { via: 's', revisionNumber: 2, quote: true })).toBe('https://a.co/s/tok?v=s&q=2#quote');
    expect(linkedRevisionSuperseded(1, 2)).toBe(true);
    expect(linkedRevisionSuperseded(2, 2)).toBe(false);
    expect(linkedRevisionSuperseded(undefined, 2)).toBe(false);
    expect(linkedRevisionSuperseded(1, null)).toBe(false);
    expect(PublicStatusQuery.parse({ q: '2', v: 'w' })).toEqual({ q: 2, v: 'w' });
    expect(PublicStatusQuery.parse({ q: 'abc', v: 'zz' })).toEqual({ q: undefined, v: undefined });
    expect(API_ERROR_STATUS.QUOTE_REVISION_SUPERSEDED).toBe(409);
  });
  it('progress index 0–3', () => {
    expect((['RECEIVED', 'IN_PROGRESS', 'READY', 'COLLECTED', 'CANCELLED'] as const).map(publicProgressIndex)).toEqual([0, 1, 2, 3, 3]);
  });
  it('R3: check-in claims staged photos (max 20, unique) and list-price lines; no estimate with lines', () => {
    const base = { customerId: 'c', deviceId: 'd', issues: [{ code: 'BATTERY' as const }] };
    expect(CreateTicketInput.safeParse({ ...base, stagedAttachmentIds: ['s1', 's2'] }).success).toBe(true);
    expect(CreateTicketInput.safeParse({ ...base, stagedAttachmentIds: ['s1', 's1'] }).success).toBe(false);
    expect(CreateTicketInput.safeParse({ ...base, stagedAttachmentIds: Array.from({ length: 21 }, (_, i) => `s${i}`) }).success).toBe(false);
    const items = [
      { item: { kind: 'SERVICE', serviceId: 'svc' } },
      { item: { kind: 'CUSTOM', description: 'Clean', unitPrice: { amountMinor: 500, currency: 'USD' } }, quantity: 2 },
    ];
    expect(CreateTicketInput.safeParse({ ...base, items }).success).toBe(true);
    expect(CreateTicketInput.safeParse({ ...base, items, estimate: { amountMinor: 100, currency: 'USD' } }).success).toBe(false);
    expect(CreateTicketInput.safeParse({ ...base, items: [{ item: { kind: 'SERVICE', serviceId: 'svc' }, priceOverride: {} }] }).success).toBe(false);
  });
});
