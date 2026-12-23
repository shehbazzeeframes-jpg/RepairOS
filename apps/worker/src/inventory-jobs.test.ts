import { describe, expect, it, vi } from 'vitest';
import { INVENTORY_JOBS, INVENTORY_SCHEDULES, processInventoryJob, scheduleInventoryJobs } from './inventory-jobs';

const digest = { shops: 2, sent: 1, emails: 2, failed: 0, skipped: { not_yet: 1 } };
const integrity = { mismatches: 0, shops: 0, audited: 0 };

describe('inventory jobs', () => {
  it('schedules the hourly digest and the daily integrity check with upsertJobScheduler (UTC)', async () => {
    const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    await scheduleInventoryJobs({ upsertJobScheduler } as never);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(2);
    expect(upsertJobScheduler).toHaveBeenCalledWith('hourly-low-stock-digest', { pattern: '7 * * * *', tz: 'UTC' }, expect.objectContaining({ name: 'low-stock-digest', data: {} }));
    expect(upsertJobScheduler).toHaveBeenCalledWith('daily-stock-integrity-check', { pattern: '29 3 * * *', tz: 'UTC' }, expect.objectContaining({ name: 'stock-integrity-check' }));
    expect(new Set(INVENTORY_SCHEDULES.map((s) => s.id)).size).toBe(INVENTORY_SCHEDULES.length);
  });

  it('runs the digest with the clock and logs counts only', async () => {
    const now = new Date('2026-12-23T13:07:00Z');
    const lowStockDigest = vi.fn().mockResolvedValue(digest);
    const info = vi.fn();
    const out = await processInventoryJob({ id: '1', name: INVENTORY_JOBS.lowStockDigest }, { lowStockDigest, stockIntegrityCheck: vi.fn(), logger: { info }, now: () => now });
    expect(lowStockDigest).toHaveBeenCalledWith(now);
    expect(out).toEqual(digest);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ job: 'low-stock-digest', sent: 1, emails: 2 }), 'inventory job done');
  });

  it('runs the integrity check; unknown jobs fail', async () => {
    const stockIntegrityCheck = vi.fn().mockResolvedValue(integrity);
    const deps = { lowStockDigest: vi.fn(), stockIntegrityCheck, logger: { info: vi.fn() } };
    await expect(processInventoryJob({ id: '2', name: INVENTORY_JOBS.stockIntegrityCheck }, deps)).resolves.toEqual(integrity);
    await expect(processInventoryJob({ id: '3', name: 'nope' }, deps)).rejects.toThrow('No processor for inventory job "nope"');
  });
});
