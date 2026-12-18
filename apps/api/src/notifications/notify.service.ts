import { Inject, Injectable, Logger } from '@nestjs/common';
import type { EmailProvider } from '@repairos/email';
import { createProviderRegistry, NotificationEngine, type ProviderRegistry, sendWithFallbacks } from '@repairos/notifications';
import { CONFIG, type AppConfig } from '../config';
import { EMAIL_PROVIDER } from '../email/email.service';
import { JOB_TRANSPORT } from '../jobs/transport.provider';
import type { JobTransport } from '../jobs/transport';
import { PrismaService } from '../prisma/prisma.service';

/** Injection token for a test-only fetch used by the Twilio adapters (no live provider calls in tests). */
export const MESSAGING_FETCH = Symbol('MESSAGING_FETCH');

/**
 * The notification engine (@repairos/notifications) bound to the API's app-role Prisma client and providers, plus
 * the dispatcher for messages the API queues (manual sends, retries, HELP replies, webhook fallbacks):
 * - queue (default): a `messages` job (BullMQ for apps/worker, or Vercel Queues), added after the commit;
 * - sync (tests): sent in-process after the commit;
 * - none: left QUEUED; the worker's scheduler picks it up.
 */
@Injectable()
export class NotifyService {
  readonly engine: NotificationEngine;
  readonly registry: ProviderRegistry;
  private readonly logger = new Logger('Notifications');

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(EMAIL_PROVIDER) email: EmailProvider,
    @Inject(MESSAGING_FETCH) fetchFn: typeof fetch | null,
    @Inject(JOB_TRANSPORT) private readonly transport: JobTransport,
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
        else if (this.config.messageDispatch === 'queue') await this.transport.sendMessage({ shopId, messageId });
      } catch (err) {
        // The message stays QUEUED; the worker's scheduler sends it on its next tick.
        this.logger.error(`Could not dispatch message ${messageId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}
