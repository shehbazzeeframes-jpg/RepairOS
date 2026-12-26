import { describe, expect, it, vi } from 'vitest';
import { MAINTENANCE_JOBS, MAINTENANCE_SCHEDULES, processMaintenanceJob, scheduleMaintenance } from './maintenance-jobs';

describe('maintenance jobs', () => {
  it('schedules the passcode sweep and the idempotency-key purge once a day (UTC)', async () => {
    const upsertJobScheduler = vi.fn().mockResolvedValue(undefined);
    await scheduleMaintenance({ upsertJobScheduler } as never);
    expect(upsertJobScheduler.mock.calls.map((c) => [c[0], c[2].name])).toEqual([
      ['daily-passcode-sweep', MAINTENANCE_JOBS.passcodeSweep],
      ['daily-idempotency-key-purge', MAINTENANCE_JOBS.idempotencyKeyPurge],
      ['daily-webhook-event-purge', MAINTENANCE_JOBS.webhookEventPurge],
      ['daily-import-row-purge', MAINTENANCE_JOBS.importRowPurge],
      ['daily-support-email-retry', MAINTENANCE_JOBS.supportEmailRetry],
      ['daily-early-access-email-retry', MAINTENANCE_JOBS.earlyAccessEmailRetry],
      ['daily-import-sweep', MAINTENANCE_JOBS.importSweep],
    ]);
    for (const s of MAINTENANCE_SCHEDULES) expect(s.pattern).toMatch(/^\d+ \d+ \* \* \*$/); // daily
    for (const c of upsertJobScheduler.mock.calls) expect(c[1]).toMatchObject({ tz: 'UTC' });
  });

  it('runs each job through its database call and rejects unknown jobs', async () => {
    const deps = { sweepPasscodes: vi.fn().mockResolvedValue(3), purgeIdempotencyKeys: vi.fn().mockResolvedValue(7), logger: { info: vi.fn() } };
    await expect(processMaintenanceJob({ id: '1', name: MAINTENANCE_JOBS.passcodeSweep }, deps)).resolves.toEqual({ deleted: 3 });
    await expect(processMaintenanceJob({ id: '2', name: MAINTENANCE_JOBS.idempotencyKeyPurge }, deps)).resolves.toEqual({ deleted: 7 });
    expect(deps.sweepPasscodes).toHaveBeenCalledTimes(1);
    expect(deps.purgeIdempotencyKeys).toHaveBeenCalledTimes(1);
    await expect(processMaintenanceJob({ id: '3', name: 'nope' }, deps)).rejects.toThrow(/No processor/);
  });

  it('Sprint 7: purges import batch rows through app_purge_import_batch_rows (0 when not wired)', async () => {
    const purgeImportRows = vi.fn().mockResolvedValue(12);
    const logger = { info: vi.fn() };
    await expect(processMaintenanceJob({ id: '4', name: MAINTENANCE_JOBS.importRowPurge }, { sweepPasscodes: vi.fn(), purgeIdempotencyKeys: vi.fn(), purgeImportRows, logger })).resolves.toEqual({ deleted: 12 });
    await expect(processMaintenanceJob({ id: '5', name: MAINTENANCE_JOBS.importRowPurge }, { sweepPasscodes: vi.fn(), purgeIdempotencyKeys: vi.fn(), logger })).resolves.toEqual({ deleted: 0 });
  });

  it('Sprint 7: the support-email retry reports the emails sent (0 without SUPPORT_EMAIL)', async () => {
    const retrySupportEmails = vi.fn().mockResolvedValue(2);
    const logger = { info: vi.fn() };
    const base = { sweepPasscodes: vi.fn(), purgeIdempotencyKeys: vi.fn(), logger };
    await expect(processMaintenanceJob({ id: '6', name: MAINTENANCE_JOBS.supportEmailRetry }, { ...base, retrySupportEmails })).resolves.toEqual({ deleted: 2 });
    await expect(processMaintenanceJob({ id: '7', name: MAINTENANCE_JOBS.supportEmailRetry }, base)).resolves.toEqual({ deleted: 0 });
    expect(retrySupportEmails).toHaveBeenCalledTimes(1);
  });

  it('Sprint 7 review: the early-access email retry and the stuck-import sweep report what they did (0 when not wired)', async () => {
    const retryEarlyAccessEmails = vi.fn().mockResolvedValue(1);
    const sweepStaleImports = vi.fn().mockResolvedValue(3);
    const logger = { info: vi.fn() };
    const base = { sweepPasscodes: vi.fn(), purgeIdempotencyKeys: vi.fn(), logger };
    await expect(processMaintenanceJob({ id: '8', name: MAINTENANCE_JOBS.earlyAccessEmailRetry }, { ...base, retryEarlyAccessEmails })).resolves.toEqual({ deleted: 1 });
    await expect(processMaintenanceJob({ id: '9', name: MAINTENANCE_JOBS.earlyAccessEmailRetry }, base)).resolves.toEqual({ deleted: 0 });
    await expect(processMaintenanceJob({ id: '10', name: MAINTENANCE_JOBS.importSweep }, { ...base, sweepStaleImports })).resolves.toEqual({ deleted: 3 });
    await expect(processMaintenanceJob({ id: '11', name: MAINTENANCE_JOBS.importSweep }, base)).resolves.toEqual({ deleted: 0 });
    expect(retryEarlyAccessEmails).toHaveBeenCalledTimes(1);
    expect(sweepStaleImports).toHaveBeenCalledTimes(1);
  });
});
