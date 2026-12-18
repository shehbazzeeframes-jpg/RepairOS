// Vercel Queues consumer of `repairos-notify`: one notification tick (outbox → planned messages, due messages →
// `repairos-messages`), which schedules the next tick itself. Idempotent; a failed tick is retried after 60 s.
import { handleCallback } from '@vercel/queue';
import { getJobs } from '../../dist/serverless.js';

export const POST = handleCallback(
  async () => {
    await (await getJobs()).runNotifyTick();
  },
  { retry: (_err, meta) => (meta.deliveryCount >= 5 ? { acknowledge: true } : { afterSeconds: 60 }) },
);
