import type { LowStockGroup, PurchaseOrderLine, StockWarning, TaxModeNotice } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { searchItems } from '@/components/CommandSearch';
import { lowStockTileValues } from '@/components/Dashboard';
import { marginText, stockWarningText } from '@/components/quote/QuoteStock';
import { taxModeNoticeText } from '@/components/TaxModeNoticeBanner';
import { readLabelJob, saveLabelJob, labelCount } from '@/lib/label-job';
import { pickupModeFor } from '@/components/tickets/status-change';
import { resolveScanAnywhere } from '@/lib/scan';
import { MINUS, adjustPreview, lineCostText, lineStockText, onHandText, reopenStockText, signedQty, stockBadge, stockPhrase } from '@/lib/stock-display';
import { purchaseOrderNotFoundCopy } from './fields';
import { ScanCaptureDetector } from '@/lib/use-scan-capture';
import { BarcodeBurstDetector } from '@/lib/barcode-burst';
import { fromLowStockBody, initialGroupState } from './FromLowStockDialog';
import { missingRequired, retarget, type MatchRow } from './ProductImportWizard';
import { productFiltersFrom, productFiltersToApi, productFiltersToUrl } from './ProductListPage';
import { addOrBump, lineInputs, type EditLine } from './PurchaseOrderEditPage';
import { lineForScan, receiveBody } from './ReceivePage';

class MemoryStorage {
  private m = new Map<string, string>();
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  clear() {
    this.m.clear();
  }
  key() {
    return null;
  }
  get length() {
    return this.m.size;
  }
}

describe('stock display', () => {
  it('uses a real minus sign and a dash for untracked', () => {
    expect(onHandText(-2)).toBe(`${MINUS}2`);
    expect(onHandText(null)).toBe('—');
    expect(signedQty(3)).toBe('+3');
    expect(signedQty(-1)).toBe(`${MINUS}1`);
  });
  it('phrases stock for the picker', () => {
    expect(stockPhrase({ trackStock: false, onHand: null, status: 'NOT_TRACKED' })).toBe('Not tracked');
    expect(stockPhrase({ trackStock: true, onHand: 0, status: 'OUT' })).toBe('Out of stock');
    expect(stockPhrase({ trackStock: true, onHand: 4, status: 'IN_STOCK' })).toBe('4 in stock');
  });
  it('shows no badge for in-stock products', () => {
    expect(stockBadge('IN_STOCK')).toBeNull();
    expect(stockBadge('NEGATIVE')?.label).toBeTruthy();
  });
  it('previews an adjustment', () => {
    expect(adjustPreview('ADD', 2, 3).after).toBe(5);
    expect(adjustPreview('REMOVE', 2, 3).after).toBe(-1);
    expect(adjustPreview('SET', 2, 7)).toEqual({ after: 7, change: 5 });
  });
});

describe('scan capture (D6)', () => {
  const key = (k: string, time: number) => ({ key: k, time, hasModifier: false, isRepeat: false, isComposing: false });
  it('reports a fast burst ended by Enter or Tab', () => {
    for (const end of ['Enter', 'Tab']) {
      const d = new ScanCaptureDetector();
      let t = 0;
      const first = d.handle(key('0', t));
      expect(first).toEqual({ type: 'none', startsBurst: true });
      for (const c of '194252') d.handle(key(c, (t += 10)));
      expect(d.handle(key(end, (t += 10)))).toEqual({ type: 'scan', value: '0194252' });
    }
  });
  it('ignores slow typing', () => {
    const d = new ScanCaptureDetector();
    let t = 0;
    for (const c of '12345') d.handle(key(c, (t += 200)));
    expect(d.handle(key('Enter', (t += 200))).type).toBe('none');
  });
  it('Sprint 3 detector accepts Tab as a terminator too', () => {
    const d = new BarcodeBurstDetector();
    let t = 0;
    const out: unknown[] = [];
    for (const c of 'T-1042') out.push(d.handle({ key: c, time: (t += 10), hasModifier: false, isRepeat: false, isComposing: false } as never));
    out.push(d.handle({ key: 'Tab', time: (t += 10), hasModifier: false, isRepeat: false, isComposing: false } as never));
    expect(JSON.stringify(out)).toContain('T-1042');
  });
});

describe('scan anywhere: ticket → product', () => {
  const noTicket = async () => ({ tickets: [], customers: [], devices: [], exactMatch: null }) as never;
  const product = { id: 'p1', name: 'iPhone 13 screen' };
  it('opens a product when no ticket matches', async () => {
    const r = await resolveScanAnywhere('0194252707234', { search: noTicket, lookup: async () => ({ product, matchedBy: 'barcode', isArchived: false }) as never }, null, {
      tickets: true,
      products: true,
    });
    expect(r).toEqual({ kind: 'product', productId: 'p1', name: 'iPhone 13 screen', isArchived: false });
  });
  it('skips the product step without inventory.view', async () => {
    const r = await resolveScanAnywhere('0194252707234', { search: noTicket, lookup: async () => ({ product, matchedBy: 'barcode', isArchived: false }) as never }, null, {
      tickets: true,
      products: false,
    });
    expect(r.kind).not.toBe('product');
  });
  it('says nothing was found', async () => {
    const r = await resolveScanAnywhere('ZZZZ9', { search: noTicket, lookup: async () => ({ product: null, matchedBy: null, isArchived: false }) as never }, null, {
      tickets: false,
      products: true,
    });
    expect(r).toEqual({ kind: 'not-found', label: 'ZZZZ9' });
  });
});

describe('label jobs', () => {
  it('saves and reads a job, then expires it', () => {
    const s = new MemoryStorage() as unknown as Storage;
    const now = new Date('2026-12-01T10:00:00Z');
    const key = saveLabelJob({ items: [{ productId: 'p1', quantity: 3 }], labelSize: '57x32', showPrice: true }, s, now);
    expect(readLabelJob(key, s, now.getTime())?.items[0]?.quantity).toBe(3);
    expect(readLabelJob(key, s, now.getTime() + 7 * 3600_000)).toBeNull();
    expect(readLabelJob(null, s)).toBeNull();
    expect(labelCount([{ quantity: 2 }, { quantity: 5 }])).toBe(7);
  });
});

describe('product list filters', () => {
  it('round-trips the URL and builds the API query', () => {
    const f = productFiltersFrom(new URLSearchParams('stock=low&kind=PART&q=screen&bogus=1'));
    expect(f).toMatchObject({ stock: 'low', kind: 'PART', q: 'screen', sort: 'name', limit: 25 });
    expect(productFiltersToUrl(f)).toBe('q=screen&stock=low&kind=PART');
    const api = new URLSearchParams(productFiltersToApi(f, 'c1'));
    expect(api.get('archived')).toBe('active');
    expect(api.get('cursor')).toBe('c1');
    expect(productFiltersFrom(new URLSearchParams('stock=nope')).stock).toBeNull();
  });
});

describe('purchase orders', () => {
  const line = (productId: string, qty = 1): EditLine => ({
    key: `new-${productId}`,
    productId,
    name: productId,
    sku: productId,
    stockText: null,
    supplierSku: '',
    qty,
    received: 0,
    cost: '',
    costEdited: false,
  });
  it('bumps a product already on the order instead of duplicating it', () => {
    const ls = addOrBump(addOrBump([], line('a', 2)), line('a'));
    expect(ls).toHaveLength(1);
    expect(ls[0]?.qty).toBe(3);
  });
  it('sends cost only when entered', () => {
    const [a, b] = lineInputs([{ ...line('a'), cost: '12.50' }, line('b')], 'USD');
    expect(a?.unitCost).toEqual({ amountMinor: 1250, currency: 'USD' });
    expect(b && 'unitCost' in b).toBe(false);
  });
  const poLine = (id: string, sku: string, barcode: string | null, unitCostMinor: number | null) =>
    ({ id, qtyOrdered: 5, qtyReceived: 0, unitCostMinor, product: { id: `p-${id}`, sku, barcode } }) as unknown as PurchaseOrderLine;
  it('receives without cost for front desk', () => {
    const po = { version: 3, lines: [poLine('l1', 'P-1', null, 1000)] };
    expect(receiveBody(po, { l1: 2 }, { l1: '12.00' }, 'USD', false, '', false)).toEqual({
      version: 3,
      lines: [{ lineId: 'l1', quantity: 2 }],
      note: null,
      confirmOver: false,
    });
    expect(receiveBody(po, { l1: 2 }, { l1: '12.00' }, 'USD', true, ' box 2 ', true).lines[0]).toEqual({
      lineId: 'l1',
      quantity: 2,
      unitCost: { amountMinor: 1200, currency: 'USD' },
    });
  });
  it('matches a scanned barcode or SKU to a line', () => {
    const lines = [poLine('l1', 'P-1', '0194252707234', null), poLine('l2', 'A-7', null, null)];
    expect(lineForScan(lines, '0194252707234')?.id).toBe('l1');
    expect(lineForScan(lines, 'a-7')?.id).toBe('l2');
    expect(lineForScan(lines, 'nope')).toBeUndefined();
  });
});

describe('create POs from low stock', () => {
  const groups = [
    {
      supplier: { id: 's1', name: 'Mobile Parts Co' },
      items: [
        { productId: 'p1', suggestedQty: 5, covered: false },
        { productId: 'p2', suggestedQty: 3, covered: true },
      ],
    },
    { supplier: null, items: [{ productId: 'p3', suggestedQty: 2, covered: false }] },
  ] as unknown as LowStockGroup[];
  it('leaves covered rows unticked and skips groups without a supplier', () => {
    const state = initialGroupState(groups);
    expect(state[0]?.lines.p2?.checked).toBe(false);
    expect(fromLowStockBody(state)).toEqual({
      groups: [{ supplierId: 's1', addToPoId: null, makePreferred: false, lines: [{ productId: 'p1', quantity: 5 }] }],
    });
  });
});

describe('product import matching', () => {
  const rows: MatchRow[] = [
    { index: 0, header: 'Item code', samples: [], target: 'sku', auto: true },
    { index: 1, header: 'Item Name', samples: [], target: 'name', auto: true },
    { index: 2, header: 'Code', samples: [], target: 'IGNORE', auto: false },
  ];
  it('moves a field to the newly chosen column', () => {
    const r = retarget(rows, 2, 'sku');
    expect(r.movedFrom).toBe('Item code');
    expect(r.rows.map((x) => x.target)).toEqual(['IGNORE', 'name', 'sku']);
  });
  it('requires Name and Price', () => {
    expect(missingRequired(rows)).toEqual(['price']);
  });
});

describe('ticket stock and notices', () => {
  it('words stock warnings', () => {
    const w: StockWarning = { code: 'STOCK_NEGATIVE', productId: 'p1', name: 'iPhone 13 screen', onHandAfter: -1 };
    expect(stockWarningText(w)).toBe(`iPhone 13 screen: stock is now ${MINUS}1. Order more?`);
  });
  it('words the margin line', () => {
    expect(marginText({ partsCostMinor: 8400, marginMinor: 9600, marginBp: 5333, unknownCostLines: 0 }, (m) => `$${(m / 100).toFixed(2)}`)).toBe(
      'Parts cost $84.00 · Margin $96.00 (53%)',
    );
  });
  it('words the tax-mode notice and leaves zero parts out', () => {
    const n: NonNullable<TaxModeNotice> = { changedAt: '2026-12-01T10:00:00.000Z', enteredIncludingTax: false, services: 12, products: 40 };
    expect(taxModeNoticeText(n)).toBe('12 services and 40 products were entered excluding tax.');
    expect(taxModeNoticeText({ ...n, services: 0 })).toBe('40 products were entered excluding tax.');
    expect(taxModeNoticeText({ ...n, services: 0, products: 0 })).toBeNull();
  });
  it('BK5: the ticket decides the pickup-signature mode', () => {
    expect(pickupModeFor('REQUIRED', undefined, false)).toBe('REQUIRED');
    expect(pickupModeFor(undefined, 'OPTIONAL', false)).toBe('OPTIONAL');
    expect(pickupModeFor(undefined, undefined, false)).toBe('OFF');
    expect(pickupModeFor('OFF', 'OFF', true)).toBe('REQUIRED');
  });
  it('low-stock tile', () => {
    const v = lowStockTileValues({ currency: 'USD', trackedCount: 30, untrackedCount: 0, byStatus: { in: 20, low: 4, out: 2, negative: 1, untracked: 0 }, unknownCostCount: 0 });
    expect(v).toEqual({ value: 7, hint: '2 out of stock · 1 owed to tickets', ariaLabel: 'Low stock: 7, 2 out of stock, 1 owed to tickets' });
  });
});

describe('global search products group', () => {
  it('puts an exact barcode hit first and adds See all', () => {
    const r = {
      tickets: [],
      customers: [{ id: 'c1', displayName: 'Ana', primaryPhone: null, email: null }],
      devices: [],
      exactMatch: null,
      products: [{ id: 'p1', name: 'iPhone 13 screen', sku: 'P-1', barcode: '019', status: 'IN_STOCK', onHand: 3, archived: false, isExactMatch: true }],
    } as never;
    const items = searchItems('019', r, { canTickets: true, canCustomers: true, canProducts: true });
    expect(items[0]?.id).toBe('product:p1');
    expect(items[0]?.auxiliaryData.description).toBe('SKU P-1 · 3 in stock');
    expect(items.at(-1)?.label).toBe('See all products matching “019”');
    expect(searchItems('019', r, { canTickets: true, canCustomers: true }).some((i) => i.id.startsWith('product:'))).toBe(false);
  });
});

describe('Sprint 4 QA fixes', () => {
  const gbp = (m: number) => `£${(m / 100).toFixed(2)}`;

  it('BUG-02 part line stock text: From stock / Returned to stock / nothing when untracked', () => {
    expect(lineStockText({ state: 'CONSUMED' })).toBe('From stock');
    expect(lineStockText({ state: 'RETURNED' })).toBe('Returned to stock');
    expect(lineStockText({ state: 'NOT_TRACKED' })).toBeNull();
    expect(lineStockText(undefined)).toBeNull();
  });

  it('BUG-02 line cost only when the API sent the key (view_cost), "Cost unknown" for null', () => {
    expect(lineCostText({ productId: 'p1', unitCostMinor: 3000 }, gbp)).toBe('Cost £30.00');
    expect(lineCostText({ productId: 'p1', unitCostMinor: 0 }, gbp)).toBe('Cost £0.00');
    expect(lineCostText({ productId: 'p1', unitCostMinor: null }, gbp)).toBe('Cost unknown');
    expect(lineCostText({ productId: 'p1' }, gbp)).toBeNull();
    expect(lineCostText({ productId: null, unitCostMinor: null }, gbp)).toBeNull();
  });

  it('BUG-01 reopen text lists the returned part lines only', () => {
    const line = (description: string, quantity: number, state: 'CONSUMED' | 'RETURNED' | 'NOT_TRACKED', productId: string | null = 'p') => ({ description, quantity, productId, stock: { state } });
    expect(reopenStockText([line('iPhone 13 screen', 1, 'RETURNED'), line('Battery', 1, 'RETURNED'), line('Labour', 1, 'NOT_TRACKED', null), line('Glue', 2, 'CONSUMED')])).toBe(
      '2 parts go back out of stock: iPhone 13 screen × 1, Battery × 1.',
    );
    expect(reopenStockText([line('Battery', 3, 'RETURNED')])).toBe('1 part goes back out of stock: Battery × 3.');
    expect(reopenStockText([line('Glue', 2, 'CONSUMED')])).toBeNull();
    expect(reopenStockText([])).toBeNull();
  });

  it('BUG-04 a PO 404 reads as "not placed yet" for receive-only users', () => {
    expect(purchaseOrderNotFoundCopy(false).title).toBe("This order hasn't been placed yet.");
    expect(purchaseOrderNotFoundCopy(true).title).toBe("This purchase order doesn't exist");
  });
});
