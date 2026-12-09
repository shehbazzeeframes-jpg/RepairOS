import type { PrismaClient } from '@repairos/db';
import {
  MESSAGE_JOB_OPTIONS,
  type NotificationEngine,
  runSchedulerTick,
  SEND_MESSAGE_JOB_NAME,
  type SendMessageJob,
} from '@repairos/notifications';
import type { Job, Queue } from 'bullmq';
import type { Logger } from 'pino';

/** Scheduler tick every 15 s (grace delay is 60 s, so a message is late by at most one tick). */
export const SCHEDULER_TICK_MS = 15_000;
export const SCHEDULER_JOB = 'tick';

export async function scheduleNotificationTicks(queue: Pick<Queue, 'upsertJobScheduler'>, everyMs = SCHEDULER_TICK_MS): Promise<void> {
  await queue.upsertJobScheduler('message-scheduler-tick', { every: everyMs }, { name: SCHEDULER_JOB, data: {}, opts: { removeOnComplete: 20, removeOnFail: 50 } });
}

export interface NotificationJobDeps {
  engine: NotificationEngine;
  prisma: PrismaClient;
  messages: Pick<Queue<SendMessageJob>, 'add'>;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
}

/**
 * `message-scheduler` tick: the transactional-outbox consumer (ticket events → planned messages) plus due-message
 * advancement; messages ready for the provider become `messages` jobs. Never logs message bodies or addresses.
 */
export async function processSchedulerTick(_job: Pick<Job, 'id'>, deps: NotificationJobDeps, now = new Date()) {
  const r = await runSchedulerTick(
    deps.engine,
    deps.prisma,
    async (shopId, messageId) => {
      await deps.messages.add(SEND_MESSAGE_JOB_NAME, { shopId, messageId }, MESSAGE_JOB_OPTIONS);
    },
    now,
    { onError: (err, what) => deps.logger.error({ what, err: err instanceof Error ? err.message : String(err) }, 'notification tick step failed') },
  );
  if (r.outbox || r.advanced) deps.logger.info(r, 'notification tick');
  return r;
}

/** `messages` job: one provider attempt (claimed first, so a duplicate job never sends twice); fallbacks are queued. */
export async function processSendMessage(job: Pick<Job<SendMessageJob>, 'id' | 'data'>, deps: NotificationJobDeps, now = new Date()) {
  const fallbacks = await deps.engine.sendMessage(job.data.shopId, job.data.messageId, now);
  for (const id of fallbacks) await deps.messages.add(SEND_MESSAGE_JOB_NAME, { shopId: job.data.shopId, messageId: id }, MESSAGE_JOB_OPTIONS);
  return { fallbacks: fallbacks.length };
}
