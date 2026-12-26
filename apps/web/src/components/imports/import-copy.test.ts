import type { ImportBatchDetail, ImportBatchSummary } from '@repairos/contracts';
import { describe, expect, it } from 'vitest';
import { kindNoun, undoDescription } from './ImportParts';
import { resultText } from './ImportsHistory';

/* BUG-S7QA-04: counts of one read in the singular across the import screens. */

const undo = (deletes: { customers: number; devices: number; tickets: number }) =>
  ({ allowed: true, until: null, deletes }) as unknown as ImportBatchDetail['undo'];

describe('import copy (BUG-S7QA-04)', () => {
  it('undo dialog: "the 1 customer and 1 device"', () => {
    const b = { kind: 'customers', undo: undo({ customers: 1, devices: 1, tickets: 0 }), ticketNumbers: null } as unknown as ImportBatchDetail;
    expect(undoDescription(b, 'en-US')).toContain('deletes the 1 customer and 1 device this import created.');
    const many = { ...b, undo: undo({ customers: 2, devices: 3, tickets: 0 }) } as ImportBatchDetail;
    expect(undoDescription(many, 'en-US')).toContain('deletes the 2 customers and 3 devices this import created.');
  });

  it('undo dialog for tickets: "the 1 ticket … and the 1 customer"', () => {
    const b = { kind: 'tickets', undo: undo({ customers: 1, devices: 0, tickets: 1 }), ticketNumbers: null } as unknown as ImportBatchDetail;
    expect(undoDescription(b, 'en-GB')).toContain('deletes the 1 ticket and the 1 customer this import created.');
  });

  it('history: "1 imported · 1 error"', () => {
    const b = { kind: 'customers', createdCount: 1, updatedCount: 0, errorCount: 1, ticketNumbers: null } as unknown as ImportBatchSummary;
    expect(resultText(b, 'en-US')).toBe('1 imported · 1 error');
    expect(resultText({ ...b, errorCount: 2 }, 'en-US')).toBe('1 imported · 2 errors');
    expect(resultText({ ...b, kind: 'tickets' } as ImportBatchSummary, 'en-US')).toBe('1 ticket');
  });

  it('kind nouns', () => {
    expect(kindNoun({ kind: 'customers' }, 1)).toBe('customer');
    expect(kindNoun({ kind: 'tickets' }, 1)).toBe('open repair');
    expect(kindNoun({ kind: 'tickets' })).toBe('open repairs');
  });
});
