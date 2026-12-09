import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import type { EmailProvider } from '@repairos/email';
import {
  createProviderRegistry,
  MESSAGE_JOB_OPTIONS,
  MESSAGES_QUEUE,
  NotificationEngine,
  type ProviderRegistry,
  SEND_MESSAGE_JOB_NAME,
  type SendMessageJob,
  sendWithFallbacks,
} from '@repairos/notifications';
import { Queue } from 'bullmq';
import { CONFIG, type AppConfig } from '../config';
import { EMAIL_PROVIDER, redisConnection } from '../email/email.service';
import { PrismaService } from '../prisma/prisma.service';

/** Injection token for a test-only fetch used by the Twilio adapters (no live provider calls in tests). */
export const MESSAGING_FETCH = Symbol('MESSAGING_FETCH');

/**
 * The notification engine (@repairos/notifications) bound to the API's app-role Prisma client and providers, plus
 * the dispatcher for messages the API queues (manual sends, retries, HELP replies, webhook fallbacks):
 * - queue (default): a `messages` job for apps/worker, added after the commit;
 * - sync (tests): sent in-process after the commit;
 * - none: left QUEUED; the worker's scheduler picks it up.
 */
@Injectable()
export class NotifyService implements OnModuleDestroy {
  readonly engine: NotificationEngine;
  readonly registry: ProviderRegistry;
  private readonly logger = new Logger('Notifications');
  private queue: Queue<SendMessageJob> | null = null;

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(EMAIL_PROVIDER) email: EmailProvider,
    @Inject(MESSAGING_FETCH) fetchFn: typeof fetch | null,
  ) {
    const providers = (this.registry = createProviderRegistry({
      messaging: config.messaging,
      email,
      keyring: config.notify.keyring,
      publicApiUrl: config.notify.publicApiUrl,
      fetch: fetchFn ?? undefined,
    }));
    this.engine = new NotificationEngine({
      prisma: prisma.base,
      config: config.notify,
      providers,
      logger: {
        info: (o, m) => this.logger.log(`${m ?? ''} ${JSON.stringify(o)}`),
        warn: (o, m) => this.logger.warn(`${m ?? ''} ${JSON.stringify(o)}`),
        error: (o, m) => this.logger.error(`${m ?? ''} ${JSON.stringify(o)}`),
      },
    });
  }

  /** Hands QUEUED messages to the sender. Call after the transaction that queued them committed (afterCommit). */
  async dispatch(shopId: string, messageIds: readonly string[]): Promise<void> {
    for (const messageId of messageIds) {
      try {
        if (this.config.messageDispatch === 'sync') await sendWithFallbacks(this.engine, shopId, messageId);
        else if (this.config.messageDispatch === 'queue') await this.getQueue().add(SEND_MESSAGE_JOB_NAME, { shopId, messageId }, MESSAGE_JOB_OPTIONS);
      } catch (err) {
        // The message stays QUEUED; the worker's scheduler sends it on its next tick.
        this.logger.error(`Could not dispatch message ${messageId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  private getQueue(): Queue<SendMessageJob> {
    this.queue ??= new Queue<SendMessageJob>(MESSAGES_QUEUE, { connection: redisConnection(this.config.redisUrl) });
    return this.queue;
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue?.close();
  }
}
