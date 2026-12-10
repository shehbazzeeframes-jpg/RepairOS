/**
 * PL4.4 / screens §1 edge case: changing the shop's `pricesIncludeTax` never recalculates the price list, so the
 * owner is told how many services were entered the other way: in the confirmation (Settings → Tax) and, afterwards,
 * as a banner above the price list until dismissed.
 *
 * The API doesn't record when the mode changed, so the banner is remembered per shop in this browser (set when the
 * change is saved here). Storage is best-effort: unavailable storage just means no banner.
 */

export interface PriceModeFlip {
  /** The mode the existing services were entered in (the mode before the change). */
  enteredIncludingTax: boolean;
  at: string;
}

const key = (shopId: string) => `repairos.priceModeFlip.${shopId}`;

function store(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** "Prices in your price list are not recalculated. 12 services were entered including tax." */
export function priceListNotice(count: string | number, enteredIncludingTax: boolean): string {
  const n = typeof count === 'number' ? count : Number.parseInt(count, 10);
  const noun = n === 1 ? 'service was' : 'services were';
  return `Prices in your price list are not recalculated. ${count} ${noun} entered ${enteredIncludingTax ? 'including' : 'excluding'} tax.`;
}

export function rememberPriceModeFlip(shopId: string, enteredIncludingTax: boolean, s: Storage | null = store()): void {
  try {
    const existing = readPriceModeFlip(shopId, s);
    // Flipping back to the mode the services were entered in clears the notice.
    if (existing && existing.enteredIncludingTax !== enteredIncludingTax) s?.removeItem(key(shopId));
    else s?.setItem(key(shopId), JSON.stringify({ enteredIncludingTax, at: new Date().toISOString() } satisfies PriceModeFlip));
  } catch {
    /* best-effort */
  }
}

export function readPriceModeFlip(shopId: string, s: Storage | null = store()): PriceModeFlip | null {
  try {
    const raw = s?.getItem(key(shopId));
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<PriceModeFlip>;
    return typeof v.enteredIncludingTax === 'boolean' && typeof v.at === 'string' ? { enteredIncludingTax: v.enteredIncludingTax, at: v.at } : null;
  } catch {
    return null;
  }
}

/** The banner shows while the shop's current mode differs from the mode the services were entered in. */
export function priceModeFlipToShow(flip: PriceModeFlip | null, shopPricesIncludeTax: boolean): PriceModeFlip | null {
  return flip && flip.enteredIncludingTax !== shopPricesIncludeTax ? flip : null;
}

export function dismissPriceModeFlip(shopId: string, s: Storage | null = store()): void {
  try {
    s?.removeItem(key(shopId));
  } catch {
    /* best-effort */
  }
}
