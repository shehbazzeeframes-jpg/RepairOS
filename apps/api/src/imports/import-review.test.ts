import { IMPORT_STUCK_MINUTES, IMPORT_UNDO_STUCK_MINUTES } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { keptText } from './import-runner';
import { errorsPurgedText, isStuck } from './imports.service';

describe('Sprint 7 review: import helpers', () => {
  const now = new Date('2027-01-05T12:00:00Z');
  const ago = (min: number) => new Date(now.getTime() - min * 60_000);

  it('isStuck: active statuses only, after 10 minutes (undo: 15)', () => {
    expect(isStuck({ status: 'QUEUED', updatedAt: ago(IMPORT_STUCK_MINUTES - 1) }, now)).toBe(false);
    expect(isStuck({ status: 'QUEUED', updatedAt: ago(IMPORT_STUCK_MINUTES) }, now)).toBe(true);
    expect(isStuck({ status: 'RUNNING', updatedAt: ago(30) }, now)).toBe(true);
    expect(isStuck({ status: 'UNDOING', updatedAt: ago(IMPORT_STUCK_MINUTES) }, now)).toBe(false);
    expect(isStuck({ status: 'UNDOING', updatedAt: ago(IMPORT_UNDO_STUCK_MINUTES) }, now)).toBe(true);
    for (const status of ['COMPLETED', 'COMPLETED_WITH_ERRORS', 'FAILED', 'UNDONE']) expect(isStuck({ status, updatedAt: ago(600) }, now)).toBe(false);
  });

  it('keptText: null when everything was deleted; counts otherwise', () => {
    expect(keptText(0, 0)).toBeNull();
    expect(keptText(1, 0)).toBe('Undone, except 1 customer used while the undo ran: it was kept.');
    expect(keptText(2, 1)).toBe('Undone, except 2 customers and 1 device used while the undo ran: they were kept.');
    expect(keptText(0, 1200)).toBe('Undone, except 1,200 devices used while the undo ran: they were kept.');
  });

  it('errorsPurgedText: the purge day in the shop time zone', () => {
    expect(errorsPurgedText(new Date('2027-01-02T03:00:00Z'), 'America/New_York')).toBe(
      'Error details are no longer available: they were deleted on 1 Jan, 7 days after the import finished.',
    );
  });
});
