import { describe, expect, it } from 'vitest';
import { ANALYTICS_EVENT_NAMES, ANALYTICS_EVENTS, analyticsPathTemplate, rowCountBucket } from './analytics';

describe('ANALYTICS_EVENTS (PB4.3)', () => {
  it('is exactly the story list', () => {
    expect(ANALYTICS_EVENT_NAMES).toEqual([
      'ticket_created',
      'ticket_status_changed',
      'checkout_completed',
      'register_closed',
      'report_viewed',
      'report_exported',
      'import_completed',
      'invite_sent',
      'subscription_started',
      'help_article_viewed',
      'help_article_helpful',
      'support_request_sent',
      'onboarding_item_done',
    ]);
  });

  it('rejects extra properties (no PII can ride along)', () => {
    expect(ANALYTICS_EVENTS.checkout_completed.safeParse({ tenderCount: 2 }).success).toBe(true);
    expect(ANALYTICS_EVENTS.checkout_completed.safeParse({ tenderCount: 2, amount: 4999 }).success).toBe(false);
    expect(ANALYTICS_EVENTS.invite_sent.safeParse({ email: 'a@b.c' }).success).toBe(false);
    expect(ANALYTICS_EVENTS.report_viewed.safeParse({ key: 'Jane Doe' }).success).toBe(false);
  });

  it('path templates hide ids and query strings; row counts are bucketed', () => {
    expect(analyticsPathTemplate('/tickets/clx9a8b7c6d5e4f3g2h1')).toBe('/tickets/[id]');
    expect(analyticsPathTemplate('/print/tickets/clx9a8b7c6d5e4f3g2h1/intake?x=1')).toBe('/print/tickets/[id]/intake');
    expect(analyticsPathTemplate('/sales/invoices/42')).toBe('/sales/invoices/[id]');
    expect(analyticsPathTemplate('/settings/general')).toBe('/settings/general');
    expect(analyticsPathTemplate('/')).toBe('/');
    expect(rowCountBucket(12_400)).toBe('5001-20000');
    expect(rowCountBucket(50)).toBe('1-100');
  });
});
