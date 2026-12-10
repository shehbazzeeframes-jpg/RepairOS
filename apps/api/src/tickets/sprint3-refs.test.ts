import { describe, expect, it, vi } from 'vitest';
import { type EventRow, sprint3Refs } from './ticket-query.service';

const at = (s: number) => new Date(Date.UTC(2026, 11, 10, 10, 0, s));
const photo = (id: string, ticketId: string, user: string, s: number) => ({ id, ticketId, uploadedByUserId: user, kind: 'PHOTO', createdAt: at(s) });

describe('sprint3Refs (review L8: no per-event query)', () => {
  it('resolves the photo batches of a page of events with one query, grouped per event', async () => {
    const all = [
      photo('a1', 't1', 'u1', 0),
      photo('a2', 't1', 'u1', 10),
      photo('a3', 't1', 'u2', 12), // another uploader
      photo('a4', 't1', 'u1', 70), // the next batch of u1
      photo('b1', 't2', 'u1', 5),
    ];
    const findMany = vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) => (where.id ? all.filter((p) => where.id!.in.includes(p.id)) : all));
    const tx = { attachment: { findMany }, quoteRevision: { findMany: vi.fn(async () => []) } };
    const ev = (id: string, first: string, s: number): EventRow => ({ id, type: 'attachment_added', data: { firstAttachmentId: first }, noteId: null, actorUserId: null, createdAt: at(s) });
    const rows = [ev('e1', 'a1', 0), ev('e2', 'a3', 12), ev('e3', 'a4', 70), ev('e4', 'b1', 5)];
    const r = await sprint3Refs(tx as never, rows);
    expect(findMany).toHaveBeenCalledTimes(2); // the first photos + ONE batch query (was one per event)
    expect(Object.fromEntries([...r.batches].map(([k, v]) => [k, v.map((p) => p.id)]))).toEqual({ e1: ['a1', 'a2'], e2: ['a3'], e3: ['a4'], e4: ['b1'] });
  });
});
