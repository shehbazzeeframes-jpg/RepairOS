// Vercel Queues consumer of `repairos-email` (vercel.json experimentalTriggers). 3 attempts with backoff; on the last
// one the invite is marked FAILED and the message acknowledged (JobsService.runEmail).
import { handleCallback } from '@vercel/queue';
import { getJobs } from '../../dist/serverless.js';

export const POST = handleCallback(
  async (data, meta) => {
    await (await getJobs()).runEmail(data, meta.deliveryCount);
  },
  { retry: (_err, meta) => (meta.deliveryCount >= 3 ? { acknowledge: true } : { afterSeconds: 5 * 2 ** meta.deliveryCount }) },
);
