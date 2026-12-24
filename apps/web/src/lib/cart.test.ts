import { describe, expect, it } from 'vitest';
import { addCustom, addProduct, addTicket, emptyCart, itemCount, previewInput, removeLine, setQuantity, splitRetail } from './cart';

describe('cart', () => {
  it('adds a product twice as one line of 2', () => {
    let c = addProduct(emptyCart(), 'prd_1', 'Battery');
    c = addProduct(c, 'prd_1', 'Battery');
    expect(c.lines).toEqual([{ kind: 'PRODUCT', productId: 'prd_1', quantity: 2 }]);
    expect(itemCount(c)).toBe(2);
  });

  it('keeps labels aligned with lines', () => {
    let c = addProduct(emptyCart(), 'prd_1', 'Battery');
    c = addCustom(c, { kind: 'CUSTOM', description: 'Screen protector', quantity: 1, unitPriceMinor: 500, taxClass: 'GOODS' });
    c = removeLine(c, 0);
    expect(c.labels).toEqual(['Screen protector']);
    expect(setQuantity(c, 0, 0).lines[0]!.quantity).toBe(1);
  });

  it('refuses duplicate tickets and more than 5', () => {
    let c = emptyCart();
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      const r = addTicket(c, id);
      if (r.ok) c = r.cart;
    }
    expect(addTicket(c, 'a')).toEqual({ ok: false, reason: 'duplicate' });
    expect(addTicket(c, 'f')).toEqual({ ok: false, reason: 'full' });
  });

  it('splits retail lines aside and builds the preview body', () => {
    let c = addProduct(emptyCart(), 'prd_1', 'Battery');
    const r = addTicket(c, 't1');
    if (r.ok) c = r.cart;
    const { kept, aside } = splitRetail(c);
    expect(kept.lines).toEqual([]);
    expect(kept.ticketIds).toEqual(['t1']);
    expect(aside.lines).toHaveLength(1);
    expect(previewInput(kept)).toEqual({ ticketIds: ['t1'], lines: [], customerId: null });
  });
});
