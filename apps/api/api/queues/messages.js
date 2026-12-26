// Vercel Queues consumer of `repairos-messages`: one provider attempt per message (claimed first, so a redelivery never
// sends twice). Provider errors are retried by the engine itself (nextAttemptAt + the notification tick); an unexpected
// error is retried twice, then left to the tick's stale-claim handling.
import { handleCallback } from '@vercel/queue';
import { getJobs, reportJobError } from '../../dist/serverless.js';

export const POST = handleCallback(
  async (job, meta) => {
    await (await getJobs()).runMessage(job).catch((err) => reportJobError(err, 'messages', meta.deliveryCount));
  },
  { retry: (_err, meta) => (meta.deliveryCount >= 3 ? { acknowledge: true } : { afterSeconds: 30 }) },
);
