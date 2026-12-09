import { describe, expect, it, vi } from 'vitest';
import { processStorageJob, scheduleStorageJobs, STORAGE_JOBS, STORAGE_SCHEDULES } from './storage-jobs';

const logger = { info: vi.fn(), warn: vi.fn() };

describe('storage clean-up job (Sprint 3 A)', () => {
  it('is scheduled once a day, idempotently', async () => {
    const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    await scheduleStorageJobs({ upsertJobScheduler } as never);
    expect(upsertJobScheduler).toHaveBeenCalledTimes(STORAGE_SCHEDULES.length);
    expect(upsertJobScheduler.mock.calls[0]![0]).toBe('daily-storage-cleanup');
  });

  it('deletes every due file, finishes only the rows whose file is gone, keeps failures for the next run', async () => {
    let rows = [
      { id: 'r1', shopId: 's1', key: 'shops/s1/staged/a.jpg' },
      { id: 'r2', shopId: 's1', key: 'shops/s1/staged/a.thumb.jpg' },
      { id: 'r3', shopId: 's2', key: 'shops/s2/tickets/t/x.jpg' },
      { id: 'r4', shopId: 's2', key: 'shops/s1/tickets/t/evil.jpg' }, // not the row's shop: never touched
    ];
    const deleted: string[] = [];
    const res = await processStorageJob(
      { id: 'j', name: STORAGE_JOBS.cleanup },
      {
        due: async () => rows,
        finish: async (ids) => {
          rows = rows.filter((r) => !ids.includes(r.id));
          return ids.length;
        },
        deleteObject: async (key) => {
          if (key.includes('tickets/t/x')) throw new Error('backend down');
          deleted.push(key);
        },
        logger,
        batchSize: 2,
      },
    );
    expect(deleted).toEqual(['shops/s1/staged/a.jpg', 'shops/s1/staged/a.thumb.jpg']);
    expect(res).toEqual({ deleted: 2, failed: 2 });
    expect(rows.map((r) => r.id)).toEqual(['r3', 'r4']);
  });

  it('refuses unknown job names', async () => {
    await expect(processStorageJob({ id: 'x', name: 'nope' }, { due: vi.fn(), finish: vi.fn(), deleteObject: vi.fn(), logger })).rejects.toThrow(/No processor/);
  });
});
