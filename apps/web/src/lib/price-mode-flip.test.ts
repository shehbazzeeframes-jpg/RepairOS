import { describe, expect, it } from 'vitest';
import { dismissPriceModeFlip, priceListNotice, priceModeFlipToShow, readPriceModeFlip, rememberPriceModeFlip } from './price-mode-flip';
import { memoryStorage } from './test-storage';

describe('price mode change notice (PL4.4)', () => {
  it('wording', () => {
    expect(priceListNotice(12, true)).toBe('Prices in your price list are not recalculated. 12 services were entered including tax.');
    expect(priceListNotice('1', false)).toBe('Prices in your price list are not recalculated. 1 service was entered excluding tax.');
    expect(priceListNotice('100+', true)).toContain('100+ services were');
  });
  it('remembered per shop; flipping back clears it; shown only while the mode differs', () => {
    const s = memoryStorage();
    rememberPriceModeFlip('shop1', true, s);
    const f = readPriceModeFlip('shop1', s)!;
    expect(f.enteredIncludingTax).toBe(true);
    expect(priceModeFlipToShow(f, false)).toEqual(f);
    expect(priceModeFlipToShow(f, true)).toBeNull();
    expect(readPriceModeFlip('shop2', s)).toBeNull();
    rememberPriceModeFlip('shop1', false, s);
    expect(readPriceModeFlip('shop1', s)).toBeNull();
    rememberPriceModeFlip('shop1', true, s);
    dismissPriceModeFlip('shop1', s);
    expect(readPriceModeFlip('shop1', s)).toBeNull();
    s.setItem('repairos.priceModeFlip.shop1', '{bad');
    expect(readPriceModeFlip('shop1', s)).toBeNull();
  });
});
