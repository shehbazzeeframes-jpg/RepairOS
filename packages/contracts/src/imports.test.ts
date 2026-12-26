import { describe, expect, it } from 'vitest';
import {
  autoMapImport,
  CUSTOMER_IMPORT_COLUMNS,
  CUSTOMER_IMPORT_FIELD_LABELS,
  CUSTOMER_IMPORT_FIELDS,
  CUSTOMER_IMPORT_HEADER_SYNONYMS,
  importDateFormatLabel,
  importMappingProblems,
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
  splitFullName,
  TICKET_IMPORT_FIELD_LABELS,
  TICKET_IMPORT_FIELDS,
  TICKET_IMPORT_HEADER_SYNONYMS,
} from './imports';

describe('import vocabulary', () => {
  it('labels and synonyms cover every field', () => {
    for (const f of CUSTOMER_IMPORT_FIELDS) {
      expect(CUSTOMER_IMPORT_FIELD_LABELS[f], f).toBeTruthy();
      expect(CUSTOMER_IMPORT_HEADER_SYNONYMS[f], f).toBeDefined();
    }
    for (const f of TICKET_IMPORT_FIELDS) {
      expect(TICKET_IMPORT_FIELD_LABELS[f], f).toBeTruthy();
      expect(TICKET_IMPORT_HEADER_SYNONYMS[f], f).toBeDefined();
    }
    expect(CUSTOMER_IMPORT_COLUMNS[0]).toBe('first_name');
  });

  it('detects passcode headers as whole words only', () => {
    for (const h of ['Passcode', 'Device PIN', 'unlock_code', 'Screen lock', 'Pattern', 'password']) expect(isPasscodeHeader(h), h).toBe(true);
    for (const h of ['Pinned', 'Spinner', 'Phone', 'Shipping']) expect(isPasscodeHeader(h), h).toBe(false);
  });

  it('reads closed status synonyms case- and spacing-insensitively', () => {
    for (const v of ['Completed', 'picked up', 'Picked-Up', 'COLLECTED', 'Cancelled', 'Closed', 'Refunded']) expect(isClosedStatusValue(v), v).toBe(true);
    for (const v of ['In repair', 'Awaiting parts', '']) expect(isClosedStatusValue(v), v).toBe(false);
  });
});

describe('autoMapImport', () => {
  it('maps exact names, then synonyms, never passcodes, first header wins', () => {
    const m = autoMapImport('customers', ['First Name', 'Surname', 'Mobile', 'Cell', 'E-mail', 'Passcode', 'Zip', 'Whatever']);
    expect(m.map((c) => c.field)).toEqual(['first_name', 'last_name', 'phone', 'IGNORE', 'email', 'IGNORE', 'postcode', 'IGNORE']);
  });
  it('drops full_name when split name columns exist', () => {
    const m = autoMapImport('customers', ['Name', 'First name', 'Last name']);
    expect(m.map((c) => c.field)).toEqual(['IGNORE', 'first_name', 'last_name']);
  });
  it('maps a RepairDesk-style ticket export', () => {
    const m = autoMapImport('tickets', ['Ticket #', 'Created', 'Status', 'Customer', 'Mobile', 'Device', 'Issue', 'Pin']);
    expect(m.map((c) => c.field)).toEqual(['external_ref', 'checked_in_at', 'status', 'customer_name', 'customer_phone', 'device_model', 'problem', 'IGNORE']);
  });
  it('reports mapping problems', () => {
    expect(importMappingProblems('customers', [{ index: 0, header: 'Notes', field: 'notes' }])).toContain('Match a name or a phone column to continue.');
    expect(
      importMappingProblems('customers', [
        { index: 0, header: 'A', field: 'phone' },
        { index: 1, header: 'B', field: 'phone' },
      ]),
    ).toEqual(['Phone is already used by “A”']);
    expect(importMappingProblems('customers', [{ index: 0, header: 'PIN', field: 'notes' }, { index: 1, header: 'Phone', field: 'phone' }])).toEqual([
      "Passcodes aren't imported. Ask the customer at the counter.",
    ]);
    expect(importMappingProblems('tickets', [{ index: 0, header: 'Ref', field: 'external_ref' }])).toHaveLength(1);
    expect(importMappingProblems('tickets', [{ index: 0, header: 'X', field: 'first_name' }, { index: 1, header: 'R', field: 'external_ref' }, { index: 2, header: 'P', field: 'problem' }])).toHaveLength(1);
  });
});

describe('cell parsers per market', () => {
  it('phones: national formats per country, + numbers of any country, Excel numbers rejected', () => {
    expect(parseImportPhone('(212) 555-0123', 'US')).toEqual({ e164: '+12125550123', valid: true });
    expect(parseImportPhone('07400 123456', 'GB')).toEqual({ e164: '+447400123456', valid: true });
    expect(parseImportPhone('0300 1234567', 'PK')).toEqual({ e164: '+923001234567', valid: true });
    expect(parseImportPhone('+44 7400 123456', 'US').e164).toBe('+447400123456');
    expect(parseImportPhone('0044 7400 123456', 'US').e164).toBe('+447400123456');
    expect(parseImportPhone('12345', 'US').valid).toBe(false);
    expect(parseImportPhone('9.23001E+11', 'PK').valid).toBe(false);
    expect(parseImportPhone('  ', 'US')).toEqual({ e164: null, valid: true });
  });

  it('IMEI: Excel notation, length and check digit', () => {
    expect(parseImportImei('356938035643809')).toEqual({ imei: '356938035643809' });
    expect(parseImportImei('35-693803-564380-9').imei).toBe('356938035643809');
    expect(parseImportImei('3.56938E+14').error?.code).toBe('IMEI_EXCEL');
    expect(parseImportImei('35693803564380').error?.code).toBe('IMEI_LENGTH');
    expect(parseImportImei('356938035643801').warning?.code).toBe('IMEI_CHECK_DIGIT');
  });

  it('dates: ISO always, the locale order per market, the other order is an error', () => {
    const us = parseImportDate('12/14/2026 10:30', 'US', 'America/New_York');
    expect(us.ok && us.at.toISOString()).toBe('2026-12-14T15:30:00.000Z');
    const gb = parseImportDate('14/12/2026', 'GB', 'Europe/London');
    expect(gb.ok && gb.date).toBe('2026-12-14');
    const pk = parseImportDate('2026-12-14 09:00', 'PK', 'Asia/Karachi');
    expect(pk.ok && pk.at.toISOString()).toBe('2026-12-14T04:00:00.000Z');
    const wrong = parseImportDate('25/12/2026', 'US', 'America/New_York');
    expect(!wrong.ok && wrong.code).toBe('DATE_ORDER');
    expect(parseImportDate('31/02/2026', 'GB', 'Europe/London').ok).toBe(false);
    expect(parseImportDate('yesterday', 'GB', 'Europe/London').ok).toBe(false);
    const pm = parseImportDate('12/14/2026 3:05 pm', 'US', 'America/New_York');
    expect(pm.ok && pm.time).toBe('15:05');
    expect(importDateFormatLabel('US')).toBe('MM/DD/YYYY');
    expect(importDateFormatLabel('PK')).toBe('DD/MM/YYYY');
  });

  it('money: symbols and separators, PKR rounded to whole rupees', () => {
    expect(parseImportMoney('$1,299.99', 'USD')).toEqual({ minor: 129999, rounded: false, error: null });
    expect(parseImportMoney('£20', 'GBP').minor).toBe(2000);
    expect(parseImportMoney('Rs 4,999.6', 'PKR')).toEqual({ minor: 500000, rounded: true, error: null });
    expect(parseImportMoney('5000', 'PKR')).toEqual({ minor: 500000, rounded: false, error: null });
    expect(parseImportMoney('abc', 'USD').error).toBeTruthy();
    expect(parseImportMoney('2000000', 'USD').error).toBeTruthy();
    expect(parseImportMoney('', 'USD').minor).toBeNull();
  });

  it('consent, names, device types, priority, refs', () => {
    expect(['yes', 'TRUE', '1'].map(parseImportConsent)).toEqual([true, true, true]);
    expect(['no', '', 'maybe', 'unknown'].map(parseImportConsent)).toEqual([false, false, false, false]);
    expect(splitFullName('Mary Ann Smith')).toEqual({ firstName: 'Mary Ann', lastName: 'Smith' });
    expect(splitFullName('Cher')).toEqual({ firstName: 'Cher', lastName: null });
    expect(parseImportDeviceType('iPhone')).toEqual({ type: 'PHONE', known: true });
    expect(parseImportDeviceType('Drone')).toEqual({ type: 'OTHER', known: false });
    expect(parseImportPriority('Urgent')).toBe('URGENT');
    expect(parseImportPriority('normal')).toBe('NORMAL');
    expect(normaliseExternalRef(' #4512 ')).toBe('4512');
  });
});
