import type { NotificationEngine } from '@repairos/notifications';
import { describe, expect, it, vi } from 'vitest';
import { MAINTENANCE_JOBS, MAINTENANCE_SCHEDULES, processMaintenanceJob } from './maintenance-jobs';
import { processSchedulerTick, processSendMessage, scheduleNotificationTicks, SCHEDULER_TICK_MS } from './notification-jobs';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('notification jobs', () => {
  it('registers one repeating scheduler tick (idempotent upsert)', async () => {
    const upsertJobScheduler = vi.fn();
    await scheduleNotificationTicks({ upsertJobScheduler } as never);
    expect(upsertJobScheduler).toHaveBeenCalledWith('message-scheduler-tick', { every: SCHEDULER_TICK_MS }, expect.objectContaining({ name: 'tick' }));
    expect(SCHEDULER_TICK_MS).toBeLessThanOrEqual(15_000);
  });

  it('tick: consumes the outbox, advances due messages, queues the ones ready to send; a failing row does not stop the others', async () => {
    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([
        { id: 'o1', shopId: 's1' },
        { id: 'o2', shopId: 's1' },
      ])
      .mockResolvedValueOnce([{ id: 'm9', shopId: 's2', kind: 'due' }]);
    const engine = {
      processOutboxRow: vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ toSend: ['m1'], created: ['m1'] }),
      advance: vi.fn().mockResolvedValue('send'),
    } as unknown as NotificationEngine;
    const add = vi.fn();
    const r = await processSchedulerTick({ id: 'j' }, { engine, prisma: { $queryRaw: queryRaw } as never, messages: { add } as never, logger });
    expect(r).toEqual({ outbox: 2, advanced: 1, dispatched: 2 });
    expect(add.mock.calls.map((c) => c[1])).toEqual([
      { shopId: 's1', messageId: 'm1' },
      { shopId: 's2', messageId: 'm9' },
    ]);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ what: 'outbox o1' }), expect.any(String));
  });

  it('send job: one provider attempt; fallback messages are queued', async () => {
    const engine = { sendMessage: vi.fn().mockResolvedValue(['fb1']) } as unknown as NotificationEngine;
    const add = vi.fn();
    expect(await processSendMessage({ id: 'j', data: { shopId: 's', messageId: 'm' } }, { engine, prisma: {} as never, messages: { add } as never, logger })).toEqual({ fallbacks: 1 });
    expect(add).toHaveBeenCalledWith('send-message', { shopId: 's', messageId: 'fb1' }, expect.objectContaining({ attempts: 1 }));
  });

  it('daily webhook-event purge is scheduled and calls app_purge_messaging', async () => {
    expect(MAINTENANCE_SCHEDULES.map((s) => s.name)).toContain(MAINTENANCE_JOBS.webhookEventPurge);
    const purgeMessaging = vi.fn().mockResolvedValue(7);
    const r = await processMaintenanceJob(
      { id: 'x', name: MAINTENANCE_JOBS.webhookEventPurge },
      { sweepPasscodes: vi.fn(), purgeIdempotencyKeys: vi.fn(), purgeMessaging, logger },
    );
    expect(r).toEqual({ deleted: 7 });
  });
});
