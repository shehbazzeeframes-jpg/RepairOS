import { IMPORT_JOB_NAME, IMPORT_JOB_OPTIONS, IMPORT_QUEUE_NAME } from '@repairos/contracts';
import { EMAIL_JOB_OPTIONS, EMAIL_QUEUE, SEND_EMAIL_JOB, type SendEmailJobData } from '@repairos/email';
import { MESSAGE_JOB_OPTIONS, MESSAGES_QUEUE, SEND_MESSAGE_JOB_NAME, type SendMessageJob } from '@repairos/notifications';
import { Queue } from 'bullmq';

/**
 * How background work leaves the API (docs/DEPLOY.md "Background work"):
 *  - bullmq: Redis queues processed by apps/worker (local development, any host with an always-on worker). The worker's
 *    own 15 s scheduler tick drives notifications, so `kickNotifications` does nothing.
 *  - vercel: Vercel Queues (`@vercel/queue`), consumed by the API project's queue functions (apps/api/api/queues).
 *    There is no always-on process: the API kicks a notification tick after writes that queued ticket events, and each
 *    tick re-arms itself for the next due message (grace delay, quiet hours, retries); a daily Vercel Cron catches up.
 *  - inline: records the messages in memory (tests drive them by hand).
 */
export type QueueTransportKind = 'bullmq' | 'vercel' | 'inline';

/** Vercel Queues topics (project-scoped). */
export const TOPICS = {
  email: 'repairos-email',
  messages: 'repairos-messages',
  notify: 'repairos-notify',
  /** Sprint 7 §3.3: customer / ticket import batches (run, resume, undo). */
  import: 'repairos-import',
} as const;
export type Topic = (typeof TOPICS)[keyof typeof TOPICS];

/** Payload of a notification tick (nothing needed: a tick reads the database). */
export interface NotifyTickJob {
  reason: 'kick' | 'rearm' | 'cron';
}

/** One step of an import batch (the runner processes chunks until done or its time budget, then re-queues itself). */
export interface ImportJob {
  shopId: string;
  batchId: string;
  op: 'run' | 'undo';
}

/** BullMQ queue of import jobs (processed by the API process itself, ImportWorker; apps/worker's sweeper adds to it). */
export const IMPORT_QUEUE = IMPORT_QUEUE_NAME;
export const IMPORT_JOB = IMPORT_JOB_NAME;

export interface SendOpts {
  delaySeconds?: number;
  /** Deduplication key (Vercel: duplicates within min(retention, 24 h) are dropped). */
  idempotencyKey?: string;
}

export interface JobTransport {
  readonly kind: QueueTransportKind;
  /** `opts.idempotencyKey` (Sprint 4 digest): Vercel drops duplicates; BullMQ uses it as the job id. */
  sendEmail(data: SendEmailJobData, opts?: SendOpts): Promise<void>;
  sendMessage(job: SendMessageJob, opts?: SendOpts): Promise<void>;
  /** Asks for a notification tick (outbox → planned messages, due messages → `messages`). */
  kickNotifications(job: NotifyTickJob, opts?: SendOpts): Promise<void>;
  /** Sprint 7: one import step. `idempotencyKey` dedupes a repeated enqueue of the same step. */
  sendImport(job: ImportJob, opts?: SendOpts): Promise<void>;
  close(): Promise<void>;
}

/** Vercel allows delays up to 7 days, within the message's retention. */
export const MAX_DELAY_SECONDS = 6 * 24 * 3600;

export function retentionFor(delaySeconds: number | undefined): number {
  return Math.min(7 * 24 * 3600, Math.max(24 * 3600, (delaySeconds ?? 0) + 3600));
}

type SendFn = (topic: string, payload: unknown, options?: { delaySeconds?: number; idempotencyKey?: string; retentionSeconds?: number }) => Promise<unknown>;

export class VercelQueueTransport implements JobTransport {
  readonly kind = 'vercel' as const;

  /** `send` from `@vercel/queue` (credentials come from the Vercel function environment, OIDC). */
  constructor(private readonly send: SendFn) {}

  private async publish(topic: Topic, payload: unknown, opts: SendOpts = {}): Promise<void> {
    const delaySeconds = opts.delaySeconds ? Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.ceil(opts.delaySeconds))) : undefined;
    await this.send(topic, payload, {
      ...(delaySeconds ? { delaySeconds } : {}),
      ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      retentionSeconds: retentionFor(delaySeconds),
    });
  }

  sendEmail(data: SendEmailJobData, opts?: SendOpts): Promise<void> {
    return this.publish(TOPICS.email, data, opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {});
  }

  sendMessage(job: SendMessageJob, opts?: SendOpts): Promise<void> {
    return this.publish(TOPICS.messages, job, opts);
  }

  kickNotifications(job: NotifyTickJob, opts?: SendOpts): Promise<void> {
    return this.publish(TOPICS.notify, job, opts);
  }

  sendImport(job: ImportJob, opts?: SendOpts): Promise<void> {
    return this.publish(TOPICS.import, job, opts);
  }

  async close(): Promise<void> {}
}

/** Connection options for BullMQ from REDIS_URL (rediss:// keeps TLS). */
export function redisConnection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined,
    ...(u.protocol === 'rediss:' ? { tls: { servername: u.hostname } } : {}),
  };
}

export class BullmqTransport implements JobTransport {
  readonly kind = 'bullmq' as const;
  private email: Queue<SendEmailJobData> | null = null;
  private messages: Queue<SendMessageJob> | null = null;
  private imports: Queue<ImportJob> | null = null;

  constructor(
    private readonly redisUrl: string,
    private readonly onError: (message: string) => void = () => undefined,
  ) {}

  async sendEmail(data: SendEmailJobData, opts?: SendOpts): Promise<void> {
    if (!this.email) {
      this.email = new Queue<SendEmailJobData>(EMAIL_QUEUE, {
        connection: { ...redisConnection(this.redisUrl), maxRetriesPerRequest: 3, enableOfflineQueue: false },
      });
      this.email.on('error', (err) => this.onError(`email queue: ${err.message}`));
    }
    await this.email.add(SEND_EMAIL_JOB, data, opts?.idempotencyKey ? { ...EMAIL_JOB_OPTIONS, jobId: opts.idempotencyKey } : EMAIL_JOB_OPTIONS);
  }

  async sendMessage(job: SendMessageJob): Promise<void> {
    this.messages ??= new Queue<SendMessageJob>(MESSAGES_QUEUE, { connection: redisConnection(this.redisUrl) });
    await this.messages.add(SEND_MESSAGE_JOB_NAME, job, MESSAGE_JOB_OPTIONS);
  }

  /** apps/worker ticks every 15 s on its own. */
  async kickNotifications(): Promise<void> {}

  async sendImport(job: ImportJob, opts?: SendOpts): Promise<void> {
    this.imports ??= new Queue<ImportJob>(IMPORT_QUEUE, { connection: redisConnection(this.redisUrl) });
    await this.imports.add(IMPORT_JOB, job, {
      ...IMPORT_JOB_OPTIONS,
      ...(opts?.delaySeconds ? { delay: Math.ceil(opts.delaySeconds * 1000) } : {}),
      ...(opts?.idempotencyKey ? { jobId: opts.idempotencyKey } : {}),
    });
  }

  async close(): Promise<void> {
    await this.email?.close();
    await this.messages?.close();
    await this.imports?.close();
  }
}

export interface RecordedJob {
  topic: Topic;
  payload: unknown;
  delaySeconds: number;
  idempotencyKey: string | null;
}

/** Tests: keeps what would be sent; the test drains it through the same runners the Vercel consumers use. */
export class InlineTransport implements JobTransport {
  readonly kind = 'inline' as const;
  readonly sent: RecordedJob[] = [];

  private record(topic: Topic, payload: unknown, opts: SendOpts = {}) {
    if (opts.idempotencyKey && this.sent.some((j) => j.topic === topic && j.idempotencyKey === opts.idempotencyKey)) return;
    this.sent.push({ topic, payload, delaySeconds: Math.max(0, Math.ceil(opts.delaySeconds ?? 0)), idempotencyKey: opts.idempotencyKey ?? null });
  }

  async sendEmail(data: SendEmailJobData, opts?: SendOpts): Promise<void> {
    this.record(TOPICS.email, data, opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {});
  }

  async sendMessage(job: SendMessageJob, opts?: SendOpts): Promise<void> {
    this.record(TOPICS.messages, job, opts);
  }

  async kickNotifications(job: NotifyTickJob, opts?: SendOpts): Promise<void> {
    this.record(TOPICS.notify, job, opts);
  }

  async sendImport(job: ImportJob, opts?: SendOpts): Promise<void> {
    this.record(TOPICS.import, job, opts);
  }

  /** Removes and returns everything recorded so far. */
  take(): RecordedJob[] {
    return this.sent.splice(0, this.sent.length);
  }

  async close(): Promise<void> {}
}
