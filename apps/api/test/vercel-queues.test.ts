/**
 * deploy/staging: background work without an always-on worker (QUEUE_TRANSPORT=vercel on Vercel Queues + Cron).
 * The same JobsService runners the Vercel consumers call (apps/api/api/queues/*.js) are driven here through the
 * in-memory transport: a write kicks a notification tick, the tick plans the message and re-arms itself for the end of
 * the grace delay, the delayed tick hands the message to `messages`, and the message job sends it exactly once.
 */
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient } from '@repairos/db';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isCronAuthorized } from '../src/jobs/cron.controller';
import { JobsService } from '../src/jobs/jobs.service';
import { type InlineTransport, TOPICS, VercelQueueTransport } from '../src/jobs/transport';
import { ownerWithShop, type OwnerWithShop } from './fixtures';
import { createTestApp } from './helpers';
import { usPhone } from './s2';
import { activateAccount, afterGrace, checkIn, messagesOf, patchSettings, quiesce, smsOutboxTo } from './s3b';

const CRON_SECRET = 'cron-secret-for-tests-0123456789';

let app: NestExpressApplication;
let adminDb: PrismaClient;
let us: OwnerWithShop;
let jobs: JobsService;
let transport: InlineTransport;

beforeAll(async () => {
  app = await createTestApp({ logLevel: 'silent', queueTransport: 'inline', messageDispatch: 'queue', cronSecret: CRON_SECRET });
  adminDb = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL_TEST });
  jobs = app.get(JobsService);
  transport = jobs.transport as InlineTransport;
  us = await ownerWithShop(app, { shopName: 'Queues US', country: 'US' });
  await activateAccount(adminDb, app, us.shopId, 'SMS');
  await patchSettings(us.agent, { quietHoursEnabled: false });
  await quiesce(adminDb);
  await jobs.idle();
  transport.take();
});
afterAll(async () => {
  await adminDb?.$disconnect();
  await app?.close();
});

describe('Vercel Queues transport (serverless notifications)', () => {
  it('check-in → kick → tick plans the SMS and re-arms for the grace delay → delayed tick → messages job sends once', async () => {
    const phone = usPhone();
    const t = await checkIn(us.agent, { phone });
    await jobs.idle();

    // 1. The write left a ticket event in the outbox: the API asked for a tick right away.
    const kicked = transport.take();
    expect(kicked).toEqual([expect.objectContaining({ topic: TOPICS.notify, delaySeconds: 0, payload: { reason: 'kick' } })]);

    // 2. The tick plans the message (nothing sent inside the 60 s grace delay) and schedules the next tick for then.
    const now = new Date();
    const first = await jobs.runNotifyTick(now);
    expect(first.outbox).toBeGreaterThanOrEqual(1);
    expect((await messagesOf(adminDb, { ticketId: t.id }))[0]).toMatchObject({ status: 'PLANNED', channel: 'SMS' });
    const rearm = transport.take();
    expect(rearm).toEqual([expect.objectContaining({ topic: TOPICS.notify, payload: { reason: 'rearm' } })]);
    expect(rearm[0]!.delaySeconds).toBeGreaterThanOrEqual(55);
    expect(rearm[0]!.delaySeconds).toBeLessThanOrEqual(65);
    expect(rearm[0]!.idempotencyKey).toMatch(/^notify-tick-\d+$/);
    expect(await smsOutboxTo(phone)).toHaveLength(0);

    // 3. The delayed tick (delivered after the grace delay) hands the message to the `messages` topic.
    const later = afterGrace(now);
    await jobs.runNotifyTick(later);
    const dispatched = transport.take().filter((j) => j.topic === TOPICS.messages);
    expect(dispatched).toHaveLength(1);
    const [m] = await messagesOf(adminDb, { ticketId: t.id });

    // 4. The messages consumer sends it; a redelivery of the same queue message never sends twice.
    await jobs.runMessage(dispatched[0]!.payload as { shopId: string; messageId: string }, later);
    await jobs.runMessage(dispatched[0]!.payload as { shopId: string; messageId: string }, later);
    expect((await messagesOf(adminDb, { ticketId: t.id })).find((x) => x.id === m!.id)).toMatchObject({ status: 'SENT', to: phone });
    expect(await smsOutboxTo(phone)).toHaveLength(1);

    // 5. Nothing left: no further tick is scheduled.
    transport.take();
    expect((await jobs.runNotifyTick(later)).nextInSeconds).toBeNull();
    expect(transport.take()).toEqual([]);
  });

  it('reads (GET) never kick; re-arms of the same moment are deduplicated', async () => {
    await us.agent.get('/api/tickets').expect(200);
    await jobs.idle();
    expect(transport.take()).toEqual([]);

    const t = await checkIn(us.agent, { phone: usPhone() });
    await jobs.idle();
    transport.take();
    const now = new Date();
    await jobs.runNotifyTick(now);
    await jobs.rearm(now);
    await jobs.rearm(now);
    const rearms = transport.take().filter((j) => j.payload && (j.payload as { reason: string }).reason === 'rearm');
    expect(rearms).toHaveLength(1);
    await quiesce(adminDb);
    expect(t.id).toBeTruthy();
  });

  it('the Vercel transport publishes to the topics with delay, idempotency key and enough retention', async () => {
    const sent: { topic: string; payload: unknown; options: unknown }[] = [];
    const v = new VercelQueueTransport(async (topic, payload, options) => void sent.push({ topic, payload, options }));
    await v.sendMessage({ shopId: 's', messageId: 'm' });
    await v.kickNotifications({ reason: 'rearm' }, { delaySeconds: 61.2, idempotencyKey: 'notify-tick-1' });
    await v.kickNotifications({ reason: 'rearm' }, { delaySeconds: 3 * 24 * 3600 });
    expect(sent[0]).toEqual({ topic: 'repairos-messages', payload: { shopId: 's', messageId: 'm' }, options: { retentionSeconds: 86400 } });
    expect(sent[1]).toEqual({ topic: 'repairos-notify', payload: { reason: 'rearm' }, options: { delaySeconds: 62, idempotencyKey: 'notify-tick-1', retentionSeconds: 86400 } });
    expect((sent[2]!.options as { retentionSeconds: number }).retentionSeconds).toBe(3 * 24 * 3600 + 3600);
    // Sprint 7 §3: import runs / undos go to their own topic (api/queues/import.js, 300 s per delivery).
    await v.sendImport({ shopId: 's', batchId: 'b', op: 'run' }, { idempotencyKey: 'import-b-1' });
    expect(sent[3]).toEqual({ topic: 'repairos-import', payload: { shopId: 's', batchId: 'b', op: 'run' }, options: { idempotencyKey: 'import-b-1', retentionSeconds: 86400 } });
  });

  it('cron routes need Authorization: Bearer CRON_SECRET; the daily run does every job and a catch-up tick', async () => {
    expect(isCronAuthorized(`Bearer ${CRON_SECRET}`, CRON_SECRET)).toBe(true);
    expect(isCronAuthorized(`Bearer ${CRON_SECRET}x`, CRON_SECRET)).toBe(false);
    expect(isCronAuthorized(undefined, CRON_SECRET)).toBe(false);
    expect(isCronAuthorized(`Bearer ${CRON_SECRET}`, null)).toBe(false);
    const server = app.getHttpServer();
    await request(server).get('/api/cron/daily').expect(401);
    await request(server).get('/api/cron/daily').set('Authorization', 'Bearer wrong').expect(401);
    const res = await request(server).get('/api/cron/daily').set('Authorization', `Bearer ${CRON_SECRET}`).expect(200);
    expect(res.body).toMatchObject({
      ok: true,
      results: {
        passcodeSweep: expect.any(Number),
        idempotencyKeyPurge: expect.any(Number),
        webhookEventPurge: expect.any(Number),
        storageCleanup: expect.any(Number),
        lowStockDigest: expect.any(Number),
        stockIntegrityCheck: expect.any(Number),
        supportEmailRetry: expect.any(Number),
        notifyTick: expect.any(Number),
      },
    });
    await request(server).get('/api/cron/notify').set('Authorization', `Bearer ${CRON_SECRET}`).expect(200);
  });

  it('without CRON_SECRET the cron routes do not exist', async () => {
    const plain = await createTestApp({ logLevel: 'silent' });
    try {
      await request(plain.getHttpServer()).get('/api/cron/daily').set('Authorization', 'Bearer anything').expect(404);
    } finally {
      await plain.close();
    }
  });
});
