import { describe, expect, it } from 'vitest';
import { EraseCustomerResponse } from './customers';
import { TicketDetail, TicketListItem } from './tickets';

/**
 * Sprint 3 phase B shipped its API: the messaging/public fields that were optional until then are required
 * (TicketDetail: notificationsMuted, hasUnreadReply, lastMessageFailed, hasPublicLink; TicketListItem: hasUnreadReply,
 * lastMessageFailed; EraseCustomerResponse.counts: messagesRedacted, publicLinksRevoked). Phase A's fields stay
 * optional until A ships.
 */
describe('Sprint 3 phase B fields are required', () => {
  // Parsed output always carries the B flags (booleans, `.default(false)` so older fixtures still parse); phase A's are
  // required (review item 13).
  it('TicketDetail', () => {
    const shape = TicketDetail.shape;
    for (const k of ['notificationsMuted', 'hasUnreadReply', 'lastMessageFailed', 'hasPublicLink'] as const) {
      expect(shape[k].parse(undefined), k).toBe(false);
      expect(shape[k].parse(true), k).toBe(true);
      expect(shape[k].safeParse(null).success, k).toBe(false);
    }
    for (const k of ['quote', 'photoCount', 'signatures', 'pricesIncludeTax'] as const) expect(shape[k].safeParse(undefined).success, k).toBe(false);
  });
  it('TicketListItem', () => {
    const shape = TicketListItem.shape;
    for (const k of ['hasUnreadReply', 'lastMessageFailed'] as const) expect(shape[k].parse(undefined), k).toBe(false);
    for (const k of ['quoteTotal', 'quoteDeclined'] as const) expect(shape[k].safeParse(undefined).success, k).toBe(false);
  });
  it('EraseCustomerResponse.counts', () => {
    const counts = EraseCustomerResponse.shape.counts.shape;
    expect(counts.messagesRedacted.parse(undefined)).toBe(0);
    expect(counts.publicLinksRevoked.parse(undefined)).toBe(0);
    expect(counts.signaturesDeleted.safeParse(undefined).success).toBe(false);
    const base = { id: 'c', erasedAt: '2026-12-09T10:00:00.000Z', counts: { phones: 1, devices: 1, tickets: 1, consentEvents: 0, signaturesDeleted: 0, photosDeleted: 0, photosKept: 0, quoteDecisionsRedacted: 0 } };
    expect(EraseCustomerResponse.parse(base).counts).toMatchObject({ messagesRedacted: 0, publicLinksRevoked: 0 });
    expect(EraseCustomerResponse.safeParse({ ...base, counts: { ...base.counts, messagesRedacted: 'x' } }).success).toBe(false);
  });
});
