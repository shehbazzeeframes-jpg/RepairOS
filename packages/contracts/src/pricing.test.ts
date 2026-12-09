import { describe, expect, it } from 'vitest';
import {
  CreateProductInput,
  CreateServiceInput,
  SERVICE_CSV_COLUMNS,
  SERVICE_CSV_TEMPLATE_ROWS,
  UpdateServiceInput,
  appliesToLabel,
  buildSearchText,
  csvCell,
  matchesAllWords,
  normaliseModelKey,
  parseServiceCsvRow,
  queryNamesModel,
  serviceCsvMatchKey,
  serviceCsvPrice,
  serviceRankGroup,
} from './index';

const usd = (amountMinor: number) => ({ amountMinor, currency: 'USD' as const });

describe('normalisation', () => {
  it('modelKey ignores case, accents, spaces and dashes', () => {
    for (const s of ['iPhone 13', 'iphone13', 'IPHONE-13 ', ' i phone 13', 'iPhone_13']) expect(normaliseModelKey(s)).toBe('iphone13');
    expect(normaliseModelKey('Galaxy S23 Ultra')).toBe('galaxys23ultra');
    expect(normaliseModelKey('Pixel Café')).toBe('pixelcafe');
    expect(normaliseModelKey('  ')).toBeNull();
    expect(normaliseModelKey(null)).toBeNull();
  });
  it('words match in any order, accent-insensitive (PL2.1)', () => {
    const t = buildSearchText(['Screen replacement', 'SCR-IP13', 'Apple', 'iPhone 13']);
    expect(matchesAllWords(t, '13 screen iphone')).toBe(true);
    expect(matchesAllWords(t, 'iphone13')).toBe(true);
    expect(matchesAllWords(t, 'scr-ip13')).toBe(true);
    expect(matchesAllWords(t, 'battery iphone')).toBe(false);
    expect(matchesAllWords(buildSearchText(['Réparation écran']), 'reparation ECRAN')).toBe(true);
  });
  it('applies-to label', () => {
    expect(appliesToLabel({ deviceType: null, brand: null, model: null })).toBe('Any type');
    expect(appliesToLabel({ deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' }, (t) => (t === 'PHONE' ? 'Phone' : t))).toBe('Phone · Apple iPhone 13');
    expect(appliesToLabel({ deviceType: 'PHONE', brand: 'Apple', model: null })).toBe('PHONE · Apple');
  });
});

describe('serviceRankGroup (PL2.2)', () => {
  const device = { type: 'PHONE', brand: 'Apple', model: 'iPhone 13' };
  const svc = (deviceType: string | null, brand: string | null, model: string | null) => ({ deviceType, brand, modelKey: normaliseModelKey(model) });
  it('exact model → same brand → same type → any type; others hidden', () => {
    expect(serviceRankGroup(svc('PHONE', 'apple', 'iphone13'), device)).toBe('EXACT_MODEL');
    expect(serviceRankGroup(svc('PHONE', 'Apple', null), device)).toBe('SAME_BRAND');
    expect(serviceRankGroup(svc('PHONE', null, null), device)).toBe('SAME_TYPE');
    expect(serviceRankGroup(svc(null, null, null), device)).toBe('ANY_TYPE');
    expect(serviceRankGroup(svc('PHONE', 'Apple', 'iPhone 12'), device)).toBe('OTHER_MODELS');
    expect(serviceRankGroup(svc('PHONE', 'Samsung', null), device)).toBe('OTHER_MODELS');
    expect(serviceRankGroup(svc('TABLET', null, null), device)).toBe('OTHER_MODELS');
  });
  it('other models only when the query names the model', () => {
    expect(queryNamesModel('iphone 12 screen', 'iphone12')).toBe(true);
    expect(queryNamesModel('screen', 'iphone12')).toBe(false);
    expect(queryNamesModel('screen', null)).toBe(false);
  });
});

describe('service and part inputs', () => {
  it('a model needs a type and a brand', () => {
    expect(CreateServiceInput.safeParse({ name: 'Screen', price: usd(12_900), model: 'iPhone 13' }).success).toBe(false);
    expect(CreateServiceInput.safeParse({ name: 'Screen', price: usd(12_900), deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' }).success).toBe(true);
  });
  it('defaults: services class, 90 days warranty, no parts; price 0 allowed', () => {
    const v = CreateServiceInput.parse({ name: 'Free diagnostic', price: usd(0) });
    expect(v).toMatchObject({ taxClass: 'SERVICES', warrantyDays: 90, parts: [], taxRateId: null, code: null });
  });
  it('PKR prices are whole rupees; max 1,000,000', () => {
    expect(CreateServiceInput.safeParse({ name: 'X', price: { amountMinor: 499_950, currency: 'PKR' } }).success).toBe(false);
    expect(CreateServiceInput.safeParse({ name: 'X', price: { amountMinor: 499_900, currency: 'PKR' } }).success).toBe(true);
    expect(CreateServiceInput.safeParse({ name: 'X', price: usd(100_000_001) }).success).toBe(false);
  });
  it('linked parts: max 10, unique, quantity 1–99; exempt has no rate', () => {
    const parts = Array.from({ length: 11 }, (_, i) => ({ productId: `p${i}` }));
    expect(CreateServiceInput.safeParse({ name: 'X', price: usd(1), parts }).success).toBe(false);
    expect(CreateServiceInput.safeParse({ name: 'X', price: usd(1), parts: [{ productId: 'a' }, { productId: 'a' }] }).success).toBe(false);
    expect(CreateServiceInput.parse({ name: 'X', price: usd(1), parts: [{ productId: 'a' }] }).parts[0]).toEqual({ productId: 'a', quantity: 1, chargeMode: 'INCLUDED' });
    expect(CreateServiceInput.safeParse({ name: 'X', price: usd(1), taxClass: 'EXEMPT', taxRateId: 'r1' }).success).toBe(false);
  });
  it('update needs a version and a change', () => {
    expect(UpdateServiceInput.safeParse({ version: 1 }).success).toBe(false);
    expect(UpdateServiceInput.safeParse({ name: 'X' }).success).toBe(false);
    expect(UpdateServiceInput.safeParse({ version: 1, name: 'X' }).success).toBe(true);
  });
  it('part: SKU format, goods by default', () => {
    expect(CreateProductInput.parse({ name: 'LCD', sku: 'LCD-IP13', price: usd(4500) }).taxClass).toBe('GOODS');
    expect(CreateProductInput.safeParse({ name: 'LCD', sku: 'has space', price: usd(4500) }).success).toBe(false);
  });
});

describe('CSV rows (PL3)', () => {
  const ctx = { currency: 'USD' as const, taxRateNames: new Set(['sales tax']), knownSkus: new Set(['lcd-ip13']) };
  it('the template rows are valid', () => {
    for (const row of SERVICE_CSV_TEMPLATE_ROWS) {
      expect(Object.keys(row)).toEqual([...SERVICE_CSV_COLUMNS]);
      expect(parseServiceCsvRow(2, row, ctx).ok).toBe(true);
    }
  });
  it('parses a full row', () => {
    const r = parseServiceCsvRow(2, SERVICE_CSV_TEMPLATE_ROWS[0]!, ctx);
    expect(r).toEqual({
      ok: true,
      value: {
        code: 'SCR-IP13', name: 'Screen replacement', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13', priceMinor: 12_900,
        taxClass: 'SERVICES', taxRateName: null, durationMinutes: 60, warrantyDays: 90, issueCode: 'SCREEN_CRACKED',
        linkedParts: [{ sku: 'LCD-IP13', quantity: 1, chargeMode: 'INCLUDED' }], active: true,
      },
    });
  });
  it('reports per-cell errors with the row number', () => {
    const r = parseServiceCsvRow(14, { name: 'X', price: 'abc', device_type: 'Mobile', linked_parts: 'BAT-13:1:separate', tax_rate_name: 'VAT' }, ctx);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.map((e) => e.message)).toEqual([
        "Row 14: device_type 'Mobile' – use PHONE, TABLET, LAPTOP, DESKTOP, CONSOLE, WATCH, OTHER",
        "Row 14: price 'abc' is not a number",
        "Row 14: tax rate 'VAT' not found",
        "Row 14: part SKU 'BAT-13' not found",
      ]);
      expect(r.errors.map((e) => e.column)).toEqual(['device_type', 'price', 'tax_rate_name', 'linked_parts']);
    }
  });
  it('PKR price rounds to whole rupees; missing optional cells use defaults', () => {
    const r = parseServiceCsvRow(2, { name: 'Screen', price: '4999.6' }, { currency: 'PKR' });
    expect(r.ok && r.value).toMatchObject({ priceMinor: 500_000, warrantyDays: 90, taxClass: 'SERVICES', deviceType: null, active: true });
  });
  it('model needs type + brand; active must be boolean', () => {
    const r = parseServiceCsvRow(3, { name: 'X', price: '1', model: 'iPhone 13', active: 'maybe' }, ctx);
    expect(!r.ok && r.errors.map((e) => e.column)).toEqual(['model', 'active']);
  });
  it('match key: code first, else name + applies-to (normalised)', () => {
    expect(serviceCsvMatchKey({ code: 'SCR', name: 'a', deviceType: null, brand: null, model: null })).toBe('code:scr');
    const a = serviceCsvMatchKey({ code: null, name: 'Screen ', deviceType: 'PHONE', brand: 'apple', model: 'iphone13' });
    const b = serviceCsvMatchKey({ code: null, name: 'screen', deviceType: 'PHONE', brand: 'Apple', model: 'iPhone 13' });
    expect(a).toBe(b);
  });
  it('export prices and CSV-injection escaping (PL3.7)', () => {
    expect(serviceCsvPrice(12_900, 'USD')).toBe('129.00');
    expect(serviceCsvPrice(499_900, 'PKR')).toBe('4999');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell('-1')).toBe("'-1");
  });
});
