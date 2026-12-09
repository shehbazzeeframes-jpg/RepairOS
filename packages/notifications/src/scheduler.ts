import type { PrismaClient } from '@repairos/db';
import type { NotificationEngine } from './engine';

/** BullMQ queues (contracts SPRINT3_QUEUES): `messages` sends one message per job; `message-scheduler` ticks. */
export const MESSAGES_QUEUE = 'messages';
export const SEND_MESSAGE_JOB_NAME = 'send-message';
export const MESSAGE_SCHEDULER_QUEUE = 'message-scheduler';
export const WEBHOOK_EVENT_PURGE_QUEUE = 'webhook-event-purge';
export interface SendMessageJob {
  shopId: string;
  messageId: string;
}
/**
 * No BullMQ retries: temporary errors are retried by the engine itself (30 s, 2 min, 10 min via `nextAttemptAt`), and a
 * duplicate job is harmless because `sendMessage` claims the row first (at most one provider call per attempt).
 */
export const MESSAGE_JOB_OPTIONS = { attempts: 1, removeOnComplete: true, removeOnFail: { age: 7 * 24 * 3600 } };

/**
 * One scheduler tick (worker queue `message-scheduler`, every 15 s):
 *  1. consume pending notification_outbox rows (ticket events → planned messages), exactly once each;
 *  2. advance messages whose time has come (grace delay over, quiet hours over, retry due, stale claims, expired
 *     click-to-chat tasks).
 * Messages ready for the provider are handed to `dispatch` (the worker enqueues a `messages` job with a per-attempt
 * job id; tests send inline). Cross-shop discovery uses SECURITY DEFINER functions that return ids + shopId only;
 * every change runs in that shop's scoped transaction.
 */
export async function runSchedulerTick(
  engine: NotificationEngine,
  prisma: PrismaClient,
  dispatch: (shopId: string, messageId: string) => Promise<void>,
  now = new Date(),
  opts: { limit?: number; onError?: (err: unknown, what: string) => void } = {},
): Promise<{ outbox: number; advanced: number; dispatched: number }> {
  const limit = opts.limit ?? 200;
  let dispatched = 0;
  const send = async (shopId: string, id: string) => {
    dispatched++;
    await dispatch(shopId, id);
  };
  const pending = await prisma.$queryRaw<{ id: string; shopId: string }[]>`SELECT * FROM app_pending_notification_outbox(${limit}::int)`;
  for (const row of pending) {
    try {
      const r = await engine.processOutboxRow(row.shopId, row.id, now);
      for (const id of r.toSend) await send(row.shopId, id);
    } catch (err) {
      opts.onError?.(err, `outbox ${row.id}`);
    }
  }
  const nowNaive = now.toISOString().replace('T', ' ').replace('Z', '');
  const due = await prisma.$queryRaw<{ id: string; shopId: string; kind: 'due' | 'send' | 'stale' | 'expire' }[]>`
    SELECT * FROM app_due_messages(${nowNaive}::timestamp, ${limit}::int)`;
  for (const m of due) {
    try {
      const r = await engine.advance(m.shopId, m.id, m.kind, now);
      if (r === 'send') await send(m.shopId, m.id);
    } catch (err) {
      opts.onError?.(err, `message ${m.id}`);
    }
  }
  return { outbox: pending.length, advanced: due.length, dispatched };
}

/** Sends a message and any fallback it produces (inline dispatcher for tests and `MESSAGE_DISPATCH=sync`). */
export async function sendWithFallbacks(engine: NotificationEngine, shopId: string, messageId: string, now = new Date()): Promise<void> {
  const queue = [messageId];
  for (let i = 0; i < 5 && queue.length; i++) {
    const id = queue.shift() as string;
    queue.push(...(await engine.sendMessage(shopId, id, now)));
  }
}
