// Vercel Queues consumer of `repairos-import` (Sprint 7 §3.3.2): runs / resumes / undoes one import batch. Each
// delivery works for ~40 s and re-queues itself until the batch is done; rows carry per-batch keys, so a redelivery
// never writes twice. Unexpected errors mark the batch FAILED (resumable), so the message is acknowledged.
import { handleCallback } from '@vercel/queue';
import { getJobs } from '../../dist/serverless.js';

export const POST = handleCallback(
  async (job) => {
    await (await getJobs()).runImport(job);
  },
  { retry: (_err, meta) => (meta.deliveryCount >= 3 ? { acknowledge: true } : { afterSeconds: 30 }) },
);
