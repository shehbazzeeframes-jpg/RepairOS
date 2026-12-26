import { describe, expect, it } from 'vitest';
import { searchHelp, type HelpSearchEntry } from './search';

const e = (slug: string, title: string, text: string, terms = ''): HelpSearchEntry => ({
  slug,
  title,
  summary: '',
  area: 'x',
  areaLabel: 'X',
  terms,
  text,
});
const INDEX = [
  e(
    'printing',
    'Printing receipts and labels',
    'Thermal printer offline or prints blank',
    'printer',
  ),
  e('tax', 'Set up tax', 'VAT, sales tax and GST'),
  e('scanners', 'Barcode scanners', 'A scanner types like a keyboard; check the printer cable too'),
];

describe('searchHelp', () => {
  it('needs 2 characters and every word', () => {
    expect(searchHelp(INDEX, 'p')).toEqual([]);
    expect(searchHelp(INDEX, 'vat').map((r) => r.slug)).toEqual(['tax']);
    expect(searchHelp(INDEX, 'printer blank').map((r) => r.slug)).toEqual(['printing']);
  });
  it('ranks title and term hits above body hits', () => {
    expect(searchHelp(INDEX, 'printer').map((r) => r.slug)).toEqual(['printing', 'scanners']);
  });
});
