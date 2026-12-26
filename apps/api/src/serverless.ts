/**
 * Serverless entry (Vercel Functions, Fluid compute): one Nest app per function instance, created on the first
 * invocation and reused by every later one (no `listen()`; Vercel hands us Node req/res). The same startup checks as
 * main.ts run once per instance: config (refuses to start on a bad production env), the EXPIRE NX Redis probe and,
 * inside createApp, the app-role check. A failed start is not cached, so the next invocation tries again.
 *
 * Used by apps/api/api/index.js (all /api/* requests) and apps/api/api/queues/*.js (Vercel Queues consumers).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { initNodeSentry, observability } from '@repairos/observability/node';
import { createApp } from './app.factory';
import { assertRedisVersion } from './common/redis-version';
import { loadConfig } from './config';
import { JobsService } from './jobs/jobs.service';

let appPromise: Promise<NestExpressApplication> | null = null;

export function getApp(): Promise<NestExpressApplication> {
  appPromise ??= (async () => {
    initNodeSentry({ service: 'api' });
    const config = loadConfig();
    await assertRedisVersion(config.redisUrl);
    return createApp(config);
  })().catch((err: unknown) => {
    appPromise = null;
    console.error(err);
    observability().captureException(err, { tags: { phase: 'startup' } });
    throw err;
  });
  return appPromise;
}

export async function getJobs(): Promise<JobsService> {
  return (await getApp()).get(JobsService);
}

/** Node.js request handler: the Express instance behind Nest. */
export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let app: NestExpressApplication;
  try {
    app = await getApp();
  } catch {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ statusCode: 503, code: 'SERVICE_UNAVAILABLE', message: 'The API could not start. Check the deployment logs.' }));
    return;
  }
  const express = app.getHttpAdapter().getInstance() as (req: IncomingMessage, res: ServerResponse) => void;
  express(req, res);
}

/** Vercel Queues consumers (api/queues/*.js): report a failed delivery (the queue retries it), then rethrow. */
export async function reportJobError(err: unknown, queue: string, deliveryCount: number): Promise<never> {
  observability().captureException(err, { tags: { queue, deliveryCount: String(deliveryCount) } });
  await observability().flush(2000);
  throw err;
}
