// Vercel Queues consumer of `repairos-notify`: one notification tick (outbox → planned messages, due messages →
// `repairos-messages`), which schedules the next tick itself. Idempotent; a failed tick is retried after 60 s.
import { handleCallback } from '@vercel/queue';
import { getJobs, reportJobError } from '../../dist/serverless.js';

export const POST = handleCallback(
  async (_data, meta) => {
    await (await getJobs()).runNotifyTick().catch((err) => reportJobError(err, 'notify', meta.deliveryCount));
  },
  { retry: (_err, meta) => (meta.deliveryCount >= 5 ? { acknowledge: true } : { afterSeconds: 60 }) },
);
