import { describe, expect, it } from 'vitest';
import {
  PHOTOS_PER_TICKET,
  PHOTO_ACCEPT,
  PhotoUploadFields,
  StagedUploadFields,
  DeleteAttachmentInput,
  PrintLogInput,
  PublishTermsInput,
  SAMPLE_TERMS,
  canDeleteAttachment,
  defaultPaperSize,
  identifierLast4,
  labelCustomerName,
  lockSummaryLabel,
  normalizeGbVatNumber,
  normalizePkNtn,
  normalizePkStrn,
  parseTicketNumberQuery,
  printSettingsSchema,
  signatureCoverageOk,
  signatureMissing,
  uploadDeclarationProblem,
} from './index';

describe('print helpers (B18–B20)', () => {
  it('label name: first name + last initial; erased', () => {
    expect(labelCustomerName({ firstName: 'Ali', lastName: 'Khan', displayName: 'Ali Khan', erased: false })).toBe('Ali K.');
    expect(labelCustomerName({ firstName: null, lastName: null, displayName: 'Acme Ltd', erased: false })).toBe('Acme');
    expect(labelCustomerName({ firstName: 'Ali', lastName: 'Khan', displayName: 'Erased customer', erased: true })).toBe('Erased customer');
  });
  it('identifier last 4 and lock summary never reveal more', () => {
    expect(identifierLast4('356938035643809')).toBe('…3809');
    expect(identifierLast4('AB1')).toBe('AB1');
    expect(identifierLast4(null)).toBeNull();
    expect(lockSummaryLabel('PIN')).toBe('PIN given');
    expect(lockSummaryLabel(null)).toBe('No passcode');
    expect(lockSummaryLabel('NOT_SHARED')).toBe('Passcode not shared');
  });
  it('paper defaults: Letter US, A4 GB/PK', () => {
    expect(defaultPaperSize('US')).toBe('LETTER');
    expect(defaultPaperSize('GB')).toBe('A4');
    expect(defaultPaperSize('PK')).toBe('A4');
  });
  it('scanner: a label printed with an old prefix still resolves (B18, R11)', () => {
    expect(parseTicketNumberQuery('R-1042', 'T-')).toBe(1042);
    expect(parseTicketNumberQuery('r1042', 'T-')).toBe(1042);
    expect(parseTicketNumberQuery('1042', 'T-')).toBe(1042);
  });
  it('print log: copies 1–5, format must fit the document', () => {
    expect(PrintLogInput.parse({ document: 'device_label', format: 'LABEL_57x32' }).copies).toBe(1);
    expect(PrintLogInput.safeParse({ document: 'device_label', format: 'A4' }).success).toBe(false);
    expect(PrintLogInput.safeParse({ document: 'intake_receipt', format: 'THERMAL_80', copies: 6 }).success).toBe(false);
  });
});

describe('tax IDs (PR4.1)', () => {
  it('GB VAT', () => {
    expect(normalizeGbVatNumber('GB 123 4567 89')).toBe('GB123456789');
    expect(normalizeGbVatNumber('123456789012')).toBe('GB123456789012');
    expect(normalizeGbVatNumber('GB12345')).toBeNull();
  });
  it('PK NTN and STRN', () => {
    expect(normalizePkNtn('1234567')).toBe('1234567');
    expect(normalizePkNtn('1234567-8')).toBe('1234567-8');
    expect(normalizePkNtn('12345678')).toBe('1234567-8');
    expect(normalizePkNtn('123456')).toBeNull();
    expect(normalizePkStrn('32-77-8761-234-56')).toBe('3277876123456');
    expect(normalizePkStrn('123')).toBeNull();
  });
  it('settings schema validates per country and rejects other countries’ IDs', () => {
    expect(printSettingsSchema('GB').parse({ version: 1, vatNumber: 'gb123456789' }).vatNumber).toBe('GB123456789');
    expect(printSettingsSchema('GB').safeParse({ version: 1, ntn: '1234567' }).success).toBe(false);
    expect(printSettingsSchema('PK').safeParse({ version: 1, strn: '12' }).success).toBe(false);
    expect(printSettingsSchema('PK').parse({ version: 1, vatNumber: null, ntn: '1234567' })).toMatchObject({ ntn: '1234567', vatNumber: null });
    expect(printSettingsSchema('US').safeParse({ version: 1 }).success).toBe(false);
  });
  it('terms ≤ 5,000 chars; samples exist for every market', () => {
    expect(PublishTermsInput.safeParse({ body: 'x'.repeat(5001) }).success).toBe(false);
    for (const c of ['US', 'GB', 'PK'] as const) expect(PublishTermsInput.safeParse({ body: SAMPLE_TERMS[c] }).success).toBe(true);
  });
});

describe('uploads and attachments (B14–B17, B36)', () => {
  it('declared type and size per purpose; never SVG', () => {
    expect(uploadDeclarationProblem('TICKET_PHOTO', 'image/webp', 1000)).toBeNull();
    expect(uploadDeclarationProblem('TICKET_PHOTO', 'image/heic', 1000)).toBe('HEIC_UNSUPPORTED');
    expect(uploadDeclarationProblem('TICKET_PHOTO', 'IMAGE/JPEG', 1000)).toBeNull();
    expect(PHOTO_ACCEPT).toBe('image/jpeg,image/png,image/webp');
    expect(PHOTOS_PER_TICKET).toBe(20);
    expect(uploadDeclarationProblem('TICKET_PHOTO', 'image/svg+xml', 1000)).toBe('UNSUPPORTED_FILE_TYPE');
    expect(uploadDeclarationProblem('LOGO', 'image/svg+xml', 1000)).toBe('UNSUPPORTED_FILE_TYPE');
    expect(uploadDeclarationProblem('TICKET_PHOTO', 'image/jpeg', 15 * 1024 * 1024 + 1)).toBe('FILE_TOO_LARGE');
    expect(uploadDeclarationProblem('SIGNATURE', 'image/jpeg', 10)).toBe('UNSUPPORTED_FILE_TYPE');
    expect(uploadDeclarationProblem('SIGNATURE', 'image/png', 200 * 1024 + 1)).toBe('FILE_TOO_LARGE');
  });
  it('multipart fields arrive as strings (R3)', () => {
    expect(PhotoUploadFields.parse({})).toEqual({ visibility: 'INTERNAL', caption: null, containsPersonalData: false });
    expect(PhotoUploadFields.parse({ visibility: 'CUSTOMER', caption: ' Back glass ', containsPersonalData: 'true' })).toEqual({
      visibility: 'CUSTOMER',
      caption: 'Back glass',
      containsPersonalData: true,
    });
    expect(PhotoUploadFields.safeParse({ containsPersonalData: 'yes' }).success).toBe(false);
    expect(StagedUploadFields.safeParse({ purpose: 'LOGO' }).success).toBe(false);
    expect(StagedUploadFields.parse({ purpose: 'SIGNATURE' }).purpose).toBe('SIGNATURE');
  });
  it('delete rules: own ≤ 10 min, O/M any time with reason, signatures never', () => {
    const created = new Date('2026-12-09T10:00:00Z');
    const photo = { kind: 'PHOTO' as const, uploadedByUserId: 'sam', createdAt: created };
    const at = (min: number) => new Date(created.getTime() + min * 60_000);
    const sam = { userId: 'sam', canEdit: true, canDeleteAny: false };
    const owner = { userId: 'own', canEdit: true, canDeleteAny: true };
    expect(canDeleteAttachment(photo, sam, at(10))).toEqual({ ok: true, needsReason: false });
    expect(canDeleteAttachment(photo, sam, at(11))).toEqual({ ok: false, code: 'ATTACHMENT_DELETE_WINDOW_PASSED' });
    expect(canDeleteAttachment(photo, { ...sam, userId: 'ali' }, at(1))).toEqual({ ok: false, code: 'FORBIDDEN' });
    expect(canDeleteAttachment(photo, owner, at(600))).toEqual({ ok: true, needsReason: true });
    expect(canDeleteAttachment({ ...photo, kind: 'SIGNATURE' }, owner, at(1))).toEqual({ ok: false, code: 'ATTACHMENT_NOT_DELETABLE' });
  });
  it('delete reason OTHER needs text', () => {
    expect(DeleteAttachmentInput.safeParse({ reason: 'OTHER' }).success).toBe(false);
    expect(DeleteAttachmentInput.safeParse({}).success).toBe(true);
  });
  it('signature pad coverage ≥ 2% and required mode', () => {
    expect(signatureCoverageOk(2400, 1200, 100)).toBe(true);
    expect(signatureCoverageOk(2399, 1200, 100)).toBe(false);
    expect(signatureMissing('REQUIRED', false)).toBe(true);
    expect(signatureMissing('OPTIONAL', false)).toBe(false);
    expect(signatureMissing('REQUIRED', true)).toBe(false);
  });
});
