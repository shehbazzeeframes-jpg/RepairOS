import { expect, test } from '@playwright/test';
import { call, ok, type Json } from './support/sprint2';
import { expectLedger, uniq } from './support/sprint4';
import { checkoutBody, custom, item, k, pl, preview, sell, sellOk, shop5, ticketWith } from './support/sprint5qa';

/**
 * Sprint 5 QA: tax per market and discounts on the real stack (story §3 CO1–CO3, §11, E4, E5, E6, M1).
 * Every amount below is worked out by hand from the story's rules (per-line half-up rounding, PKR whole rupees,
 * order discount spread by largest remainder in the currency unit, tax on the discounted price) and compared with
 * what the API stores on the invoice. Σ movements = on-hand after every sale (SA1.7).
 */

const line = (inv: Json, desc: string) => (inv.lines as Json[]).find((l) => l.description === desc)!;
/** M1: gross − discount + tax = total (exclusive) / gross − discount = total (inclusive, tax shown as "includes"). */
function m1(t: Json) {
  if (t.pricesIncludeTax) expect(t.grossSubtotalMinor - t.discountTotalMinor, 'M1 inclusive').toBe(t.totalMinor);
  else expect(t.grossSubtotalMinor - t.discountTotalMinor + t.taxTotalMinor, 'M1 exclusive').toBe(t.totalMinor);
  expect((t.taxLines as Json[]).reduce((s, r) => s + (r.taxMinor as number), 0), 'Σ tax rows = tax total').toBe(t.taxTotalMinor);
}

test('TAX5-01 US: sales tax added on goods, labour untaxed (services default 0 %), ticket + retail in one sale', async () => {
  const s = await shop5('US', 'TaxUS');
  // A US shop with NY sales tax on goods; the services default stays "Sales tax" 0 % (story §11 "No tax on labour").
  await ok(s.owner.ctx, 'POST', '/api/shop/tax-rates', { name: 'NY sales tax', rateMilliPct: 8875, appliesTo: 'goods', isDefaultGoods: true });
  const caseName = uniq('US case');
  const p = await item(s.owner.ctx, 'USD', caseName, 1999, 10);
  const t = await ticketWith(s, [{ description: 'Screen repair labour', priceMinor: 8900, taxClass: 'SERVICES' }]);
  const pv = await preview(s.fd.ctx, { ticketIds: [t.id], lines: [pl(p.id, 2)] });
  expect(pv.problems).toEqual([]);
  // 2 × 19.99 = 39.98 × 8.875 % = 3.548 → 3.55; labour 89.00 at 0 %.
  expect(pv.totals).toMatchObject({ currency: 'USD', pricesIncludeTax: false, grossSubtotalMinor: 12898, taxTotalMinor: 355, totalMinor: 13253, amountToPayMinor: 13253 });
  m1(pv.totals);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id], lines: [pl(p.id, 2)] }, 'exact-cash', { collect: { ticketIds: [t.id] } });
  const inv = sale.invoice as Json;
  expect(inv.totals).toMatchObject({ grossSubtotalMinor: 12898, taxTotalMinor: 355, totalMinor: 13253 });
  expect(line(inv, caseName)).toMatchObject({ kind: 'ACCESSORY', quantity: 2, unitPriceMinor: 1999, netMinor: 3998, taxMinor: 355, totalMinor: 4353, taxRateName: 'NY sales tax', rateMilliPct: 8875 });
  expect(line(inv, 'Screen repair labour')).toMatchObject({ taxClass: 'SERVICES', rateMilliPct: 0, taxMinor: 0, totalMinor: 8900, ticketId: t.id });
  m1(inv.totals);
  expect(inv.status).toBe('PAID');
  expectLedger(p.id, 8);
});

test('TAX5-02 UK: VAT-inclusive prices, VAT extracted per line (half-up), same VAT on parts and labour', async () => {
  const s = await shop5('GB', 'TaxGB');
  const cable = await item(s.owner.ctx, 'GBP', uniq('UK cable'), 999, 5);
  const kase = await item(s.owner.ctx, 'GBP', uniq('UK case'), 2500, 5);
  const t = await ticketWith(s, [{ description: 'Screen fitting', priceMinor: 8900, taxClass: 'SERVICES' }]);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id], lines: [pl(cable.id), pl(kase.id)] });
  const inv = sale.invoice as Json;
  // Inclusive lines round the NET half-up and VAT = gross − net (the Sprint 3 engine, as quote totals in 24-quote-lines):
  // 9.99 / 1.2 = 8.325 → 8.33, VAT 1.66; 25.00 → 20.833 → 20.83, VAT 4.17; 89.00 → 74.167 → 74.17, VAT 14.83.
  expect(inv.pricesIncludeTax).toBe(true);
  expect(inv.totals).toMatchObject({ totalMinor: 12399, taxTotalMinor: 2066, grossSubtotalMinor: 12399 });
  expect(line(inv, cable.name)).toMatchObject({ taxMinor: 166, netMinor: 833, totalMinor: 999, rateMilliPct: 20000 });
  expect(line(inv, kase.name)).toMatchObject({ taxMinor: 417, netMinor: 2083, totalMinor: 2500 });
  expect(line(inv, 'Screen fitting')).toMatchObject({ taxMinor: 1483, netMinor: 7417, rateMilliPct: 20000 });
  expect(inv.totals.taxLines).toEqual([expect.objectContaining({ name: 'VAT', rateMilliPct: 20000, taxMinor: 2066 })]);
  m1(inv.totals);
  expectLedger(cable.id, 4);
  expectLedger(kase.id, 4);
});

test('TAX5-03 PK: GST 18 % on goods vs services tax 16 %, two tax rows, whole rupees per line', async () => {
  const s = await shop5('PK', 'TaxPK');
  const charger = await item(s.owner.ctx, 'PKR', uniq('PK charger'), 99900, 5);
  const t = await ticketWith(s, [{ description: 'Board repair', priceMinor: 155500, taxClass: 'SERVICES' }]);
  const sale = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id], lines: [pl(charger.id)] });
  const inv = sale.invoice as Json;
  // Rs 999 × 18 % = 179.82 → Rs 180; Rs 1,555 × 16 % = 248.80 → Rs 249 (B6 whole rupees).
  expect(line(inv, charger.name)).toMatchObject({ taxRateName: 'GST', rateMilliPct: 18000, taxMinor: 18000, totalMinor: 117900 });
  expect(line(inv, 'Board repair')).toMatchObject({ taxRateName: 'Sales tax on services', rateMilliPct: 16000, taxMinor: 24900, totalMinor: 180400 });
  expect(inv.totals).toMatchObject({ pricesIncludeTax: false, taxTotalMinor: 42900, totalMinor: 298300 });
  expect((inv.totals.taxLines as Json[]).map((r) => [r.name, r.taxMinor])).toEqual(
    expect.arrayContaining([
      ['GST', 18000],
      ['Sales tax on services', 24900],
    ]),
  );
  for (const l of inv.lines as Json[]) for (const f of ['netMinor', 'taxMinor', 'totalMinor']) expect(l[f] % 100, `${l.description} ${f} whole rupees`).toBe(0);
  m1(inv.totals);
  expectLedger(charger.id, 4);
});

test('DISC5-01 PK: 10 % order discount → whole rupees, spread by largest remainder, tax on the discounted price', async () => {
  const pk = await shop5('PK', 'DiscPK');
  const charger = await item(pk.owner.ctx, 'PKR', uniq('PK charger'), 99900, 5);
  const svc = custom('Software flash', 155500, 'SERVICES');
  const cart = { lines: [pl(charger.id), svc], orderDiscount: { percentBp: 1000, reason: { code: 'GOODWILL' } } };
  // Front desk may not discount (D3, CO3.1).
  const fd = await call(pk.fd.ctx, 'POST', '/api/sales/checkout', await checkoutBody(pk.owner.ctx, pk.sessionId, cart, 'exact-cash'), k());
  expect(fd.status, JSON.stringify(fd.body)).toBe(403);
  const sale = await sellOk(pk.manager.ctx, pk.sessionId, cart);
  const inv = sale.invoice as Json;
  // 10 % of Rs 2,554 = Rs 255.40 → Rs 255. Shares: 255 × 999/2554 = 99.75, 255 × 1555/2554 = 155.25 → floors 99 + 155,
  // the remainder rupee goes to the larger fraction (charger) → 100 / 155.
  expect(inv.totals).toMatchObject({ orderDiscountMinor: 25500, orderDiscountPercentBp: 1000, lineDiscountMinor: 0 });
  expect(line(inv, charger.name)).toMatchObject({ orderDiscountShareMinor: 10000, netMinor: 89900, taxMinor: 16200 });
  expect(line(inv, 'Software flash')).toMatchObject({ orderDiscountShareMinor: 15500, netMinor: 140000, taxMinor: 22400 });
  expect(inv.totals.totalMinor).toBe(89900 + 16200 + 140000 + 22400);
  m1(inv.totals);
  expectLedger(charger.id, 4);
});

test('DISC5-02 US: line discount + amount order discount, allocation ties and zero-price lines', async () => {
  const s = await shop5('US', 'DiscUS');
  await ok(s.owner.ctx, 'POST', '/api/shop/tax-rates', { name: 'NY sales tax', rateMilliPct: 8875, appliesTo: 'goods', isDefaultGoods: true });
  const a = await item(s.owner.ctx, 'USD', uniq('US glass'), 1000, 5);
  const b = await item(s.owner.ctx, 'USD', uniq('US case'), 1000, 5);
  const free = await item(s.owner.ctx, 'USD', uniq('US sticker'), 0, 5);
  // Line discount 10 % on b (pos.discount, reason), order discount $1.01 over 10.00 + 9.00 + 0.
  const cart = {
    lines: [pl(a.id), pl(b.id, 1, { discount: { percentBp: 1000, reason: { code: 'PRICE_MATCH' } } }), pl(free.id)],
    orderDiscount: { amountMinor: 101, reason: { code: 'BUNDLE' } },
  };
  const sale = await sellOk(s.owner.ctx, s.sessionId, cart);
  const inv = sale.invoice as Json;
  // Shares of 101 by 1000 : 900 : 0 → 53.16 / 47.84 / 0 → floors 53 + 47 = 100, remainder to the larger fraction (b) → 53 / 48 / 0.
  expect(line(inv, a.name)).toMatchObject({ lineDiscountMinor: 0, orderDiscountShareMinor: 53, discountMinor: 53, netMinor: 947 });
  expect(line(inv, b.name)).toMatchObject({ lineDiscountMinor: 100, lineDiscountPercentBp: 1000, orderDiscountShareMinor: 48, discountMinor: 148, netMinor: 852 });
  expect(line(inv, free.name)).toMatchObject({ orderDiscountShareMinor: 0, totalMinor: 0 });
  // Tax on the discounted price: 9.47 × 8.875 % = 0.840 → 0.84; 8.52 → 0.756 → 0.76.
  expect(line(inv, a.name).taxMinor).toBe(84);
  expect(line(inv, b.name).taxMinor).toBe(76);
  expect(inv.totals).toMatchObject({ lineDiscountMinor: 100, orderDiscountMinor: 101, discountTotalMinor: 201, totalMinor: 947 + 84 + 852 + 76 });
  m1(inv.totals);
  // Equal lines tie → the earlier line gets the remainder (E4): $0.01 over two $10.00 lines.
  const tie = await sellOk(s.owner.ctx, s.sessionId, { lines: [pl(a.id), pl(b.id)], orderDiscount: { amountMinor: 1, reason: { code: 'BUNDLE' } } });
  expect((tie.invoice.lines as Json[]).map((l) => l.orderDiscountShareMinor)).toEqual([1, 0]);
  expectLedger(a.id, 3);
  expectLedger(b.id, 3);
  expectLedger(free.id, 4);
});

test('DISC5-03 discount limits: more than the cart is refused, 100 % = "No charge" invoice with no tenders, FD price override 403', async () => {
  const s = await shop5('GB', 'DiscLim');
  const p = await item(s.owner.ctx, 'GBP', uniq('UK lead'), 1500, 5);
  const over = await call(s.owner.ctx, 'POST', '/api/sales/preview', { ticketIds: [], lines: [pl(p.id)], orderDiscount: { amountMinor: 1501, reason: { code: 'GOODWILL' } } });
  expect(over.status, JSON.stringify(over.body)).toBe(400);
  // Total 0 (fully discounted): completes with no tenders (§3 edge case).
  const zero = await sellOk(s.owner.ctx, s.sessionId, { lines: [pl(p.id)], orderDiscount: { percentBp: 10000, reason: { code: 'GOODWILL' } } }, []);
  expect(zero.invoice).toMatchObject({ totalMinor: 0, status: 'PAID', balanceDueMinor: 0 });
  expect(zero.invoice.payments).toEqual([]);
  // Price override / line discount / EXEMPT custom line need pos.discount (B3, L4).
  for (const l of [
    pl(p.id, 1, { priceOverride: { unitPriceMinor: 1000, reason: { code: 'PRICE_MATCH' } } }),
    pl(p.id, 1, { discount: { amountMinor: 100, reason: { code: 'GOODWILL' } } }),
    custom('Exempt thing', 500, 'EXEMPT'),
  ]) {
    const r = await call(s.fd.ctx, 'POST', '/api/sales/checkout', await checkoutBody(s.owner.ctx, s.sessionId, { lines: [l] }, 'exact-cash'), k());
    expect(r.status, `${JSON.stringify(l)} → ${JSON.stringify(r.body)}`).toBe(403);
  }
  // FD may sell a custom line priced 0 (B4 precedent, flagged Custom).
  const freebie = await sellOk(s.fd.ctx, s.sessionId, { lines: [custom('Free SIM tool', 0)] }, []);
  expect(freebie.invoice.lines[0]).toMatchObject({ isCustom: true, totalMinor: 0 });
  expectLedger(p.id, 4);
});

test('DISC5-04 discount audit: one invoice.discounted entry with reasons; TOTALS_CHANGED after a price edit keeps nothing written', async () => {
  const s = await shop5('US', 'DiscAudit');
  const p = await item(s.owner.ctx, 'USD', uniq('US mount'), 2000, 5);
  const before = await preview(s.owner.ctx, { lines: [pl(p.id)] });
  const prod = await ok(s.owner.ctx, 'GET', `/api/products/${p.id}`);
  await ok(s.owner.ctx, 'PATCH', `/api/products/${p.id}`, { version: prod.version, price: { amountMinor: 2500, currency: 'USD' } });
  const stale = await call(
    s.owner.ctx,
    'POST',
    '/api/sales/checkout',
    { sessionId: s.sessionId, ticketIds: [], lines: [pl(p.id)], expectedTotalMinor: before.expectedTotalMinor, ticketItemsVersions: {}, tenders: [{ method: 'CASH', amountMinor: 2000, tenderedMinor: 2000 }] },
    k(),
  );
  expect(stale.status, JSON.stringify(stale.body)).toBe(409);
  expect(stale.body.code).toBe('TOTALS_CHANGED');
  expect(stale.body.details?.preview?.totals?.totalMinor ?? stale.body.preview?.totals?.totalMinor).toBe(2500);
  expectLedger(p.id, 5);
  const sale = await sellOk(s.manager.ctx, s.sessionId, {
    lines: [pl(p.id, 1, { discount: { amountMinor: 500, reason: { code: 'PRICE_MATCH' } } })],
    orderDiscount: { amountMinor: 100, reason: { code: 'OTHER', note: 'Loyal client' } },
  });
  const audits = (await ok(s.owner.ctx, 'GET', `/api/audit-events?from=${new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10)}&to=${new Date(Date.now() + 864e5).toISOString().slice(0, 10)}&limit=100`)).items as Json[];
  const disc = audits.filter((a) => a.action === 'invoice.discounted');
  expect(disc, 'one invoice.discounted entry per invoice').toHaveLength(1);
  const text = JSON.stringify(disc[0]);
  expect(text).toContain(String(sale.invoice.id));
  expect(text).not.toContain('Loyal client'); // no free text in audit payloads
  expectLedger(p.id, 4);
});

test('DISC5-05 price mode mismatch: a ticket priced inclusive cannot share a sale with retail after the shop flips to exclusive', async () => {
  const s = await shop5('GB', 'Mode');
  const t = await ticketWith(s, [{ description: 'Inclusive repair', priceMinor: 6000 }]);
  await ok(s.owner.ctx, 'PATCH', '/api/shop/tax-settings', { pricesIncludeTax: false });
  const p = await item(s.owner.ctx, 'GBP', uniq('UK plug'), 1000, 5);
  const pv = await preview(s.fd.ctx, { ticketIds: [t.id], lines: [pl(p.id)] });
  expect(pv.problems.map((x: Json) => x.code)).toContain('PRICE_MODE_MISMATCH');
  const r = await sell(s.fd.ctx, s.sessionId, { ticketIds: [t.id], lines: [pl(p.id)] });
  expect(r.status).toBe(409);
  expect(r.body.code).toBe('PRICE_MODE_MISMATCH');
  // The ticket alone still checks out with its own (inclusive) mode.
  const alone = await sellOk(s.fd.ctx, s.sessionId, { ticketIds: [t.id] });
  expect(alone.invoice).toMatchObject({ pricesIncludeTax: true, totalMinor: 6000 });
  expect(alone.invoice.totals.taxTotalMinor).toBe(1000);
  expectLedger(p.id, 5);
});
