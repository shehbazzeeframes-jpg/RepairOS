import { describe, expect, it } from 'vitest';
import { inviteEmail, LOW_STOCK_DIGEST_MAX_ROWS, lowStockDigestEmail, type LowStockDigestRow, passwordResetEmail } from './index';

const row = (i: number, over: Partial<LowStockDigestRow> = {}): LowStockDigestRow => ({
  name: `Part ${i}`,
  sku: `P-${String(i).padStart(5, '0')}`,
  onHand: 1,
  reorderPoint: 3,
  onOrder: 0,
  supplierName: 'Mobile Sentrix',
  ...over,
});

const base = {
  shopName: 'Fix & Go',
  dateText: 'Wednesday 23 December 2026',
  appUrl: 'https://app.example/',
};

describe('lowStockDigestEmail (LS3, spec §15.2)', () => {
  it('subject, preheader, both sections, two buttons, profile footer; no costs', () => {
    const email = lowStockDigestEmail({
      ...base,
      negative: [row(1, { name: 'iPhone 13 screen', sku: 'P-00042', onHand: -1, reorderPoint: null })],
      low: [row(2), row(3, { supplierName: null, onOrder: 4 })],
    });
    expect(email.subject).toBe('Fix & Go: 3 products low on stock');
    expect(email.html).toContain('1 used on tickets but not in stock · 2 low');
    expect(email.html).toContain('Used on tickets but not in stock (1)');
    expect(email.html).toContain('Low stock (2)');
    expect(email.html).toContain('<strong>iPhone 13 screen</strong> <span style="color:#5b6475;">P-00042</span>');
    expect(email.html).toContain('On hand \u22121 · no reorder point · on order 0 · Mobile Sentrix');
    expect(email.html).toContain('On hand 1 · reorder at 3 · on order 4</span>');
    expect(email.html).toContain('href="https://app.example/inventory/products?stock=low"');
    expect(email.html).toContain('href="https://app.example/inventory/products?stock=low&amp;createPos=1"');
    expect(email.html).toContain('Create purchase orders');
    expect(email.html).toContain('border:2px solid #1f4fd1'); // the secondary (outlined) button
    expect(email.html).not.toContain('Or copy this link');
    expect(email.html).toContain("You get this because you're an owner or manager at Fix &amp; Go.");
    expect(email.html).toContain('https://app.example/profile#email');
    expect(email.html).toContain('Here\'s what needs ordering at <strong>Fix &amp; Go</strong> today (Wednesday 23 December 2026).');
    expect(email.text).toContain('- iPhone 13 screen (P-00042): on hand -1, no reorder point, on order 0, Mobile Sentrix');
    expect(email.text).toContain('- Part 3 (P-00003): on hand 1, reorder at 3, on order 4');
    expect(email.text).toContain('https://app.example/inventory/products?stock=low&createPos=1');
    expect(`${email.html}${email.text}`).not.toMatch(/cost|\$|£|Rs /i);
  });

  it('one product: singular subject; empty sections are left out', () => {
    const email = lowStockDigestEmail({ ...base, negative: [], low: [row(1)] });
    expect(email.subject).toBe('Fix & Go: 1 product low on stock');
    expect(email.html).not.toContain('Used on tickets');
    expect(email.text).not.toContain('Used on tickets');
  });

  it('caps each section at 50 rows, then "and N more"', () => {
    const low = Array.from({ length: 62 }, (_, i) => row(i));
    const email = lowStockDigestEmail({ ...base, negative: [], low });
    expect(email.subject).toBe('Fix & Go: 62 products low on stock');
    expect((email.html.match(/<strong>Part /g) ?? []).length).toBe(LOW_STOCK_DIGEST_MAX_ROWS);
    expect(email.html).toContain('and 12 more');
    expect(email.text).toContain('and 12 more');
    expect(email.text).not.toContain('Part 55 (');
  });

  it('escapes product, supplier and shop names; the subject is subject-safe', () => {
    const email = lowStockDigestEmail({
      ...base,
      shopName: 'Shop <b> visit evil.com',
      negative: [],
      low: [row(1, { name: '<img src=x onerror=1>', sku: '"><script>', supplierName: '<i>Sup</i>' })],
    });
    expect(email.html).not.toContain('<img src=x');
    expect(email.html).not.toContain('<script>');
    expect(email.html).not.toContain('<i>Sup</i>');
    expect(email.html).toContain('&lt;img src=x onerror=1&gt;');
    expect(email.subject).not.toMatch(/evil\.com|[<>]/);
  });
});

describe('layout(): one-button emails keep the copy-link line', () => {
  it('invite and password reset', () => {
    const invite = inviteEmail({ inviterName: 'Ava', inviterEmail: 'a@b.c', shopName: 'S', roleLabel: 'Front desk', roleDescription: 'd', url: 'http://x/invite/t', expiresText: 'soon' });
    expect(invite.html).toContain('Or copy this link into your browser:<br><a href="http://x/invite/t"');
    expect((invite.html.match(/<a href=/g) ?? []).length).toBe(2);
    const reset = passwordResetEmail({ name: 'Sam', url: 'http://x/r?t=1&a=2', expiresIn: '1 hour' });
    expect(reset.html).toContain('href="http://x/r?t=1&amp;a=2" style="display:inline-block;background:#1f4fd1;');
  });
});
