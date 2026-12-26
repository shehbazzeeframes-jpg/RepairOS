import { Inject, Injectable, Logger } from '@nestjs/common';
import { createEmailProvider, type EmailMessage, type EmailProvider, type InviteEmailTracking } from '@repairos/email';
import { CONFIG, type AppConfig } from '../config';
import { JOB_TRANSPORT } from '../jobs/transport.provider';
import type { JobTransport } from '../jobs/transport';
import { RedisService } from '../files/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import { StagingOutboxStore } from './staging-outbox.store';

export { redisConnection } from '../jobs/transport';

export const EMAIL_PROVIDER = Symbol('EMAIL_PROVIDER');

/**
 * Sends email after the change that triggered it has committed.
 *  - queue mode (dev/prod): hands the email to the job transport (BullMQ `email` queue for apps/worker, or the Vercel
 *    Queues `repairos-email` topic); it is sent with 3 attempts and the invite's `emailStatus` is updated.
 *  - sync mode (tests, or EMAIL_DELIVERY=sync): sends in-process and updates `emailStatus` right away.
 * Never throws: a failure is logged (without the message body, which holds the link) and recorded as FAILED.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger('EmailService');

  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(EMAIL_PROVIDER) private readonly provider: EmailProvider,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JOB_TRANSPORT) private readonly transport: JobTransport,
  ) {}

  get mode(): 'queue' | 'sync' {
    return this.config.emailDelivery;
  }

  async dispatch(message: EmailMessage, track?: InviteEmailTracking): Promise<void> {
    if (this.config.emailDelivery === 'queue') {
      try {
        await this.transport.sendEmail({ message, ...(track ? { track } : {}) });
      } catch (err) {
        this.logger.error(`Could not queue email (${err instanceof Error ? err.message : String(err)})`);
        if (track) await this.markInvite(track, 'FAILED');
      }
      return;
    }
    try {
      await this.provider.send(message, { shopId: track?.shopId ?? null });
      if (track) await this.markInvite(track, 'SENT');
    } catch (err) {
      this.logger.error(`Email send failed (${err instanceof Error ? err.message : String(err)})`);
      if (track) await this.markInvite(track, 'FAILED');
    }
  }

  /**
   * Sends in-process now, in either mode, and reports whether the provider accepted it (never throws). For emails whose
   * row records its own send state and has its own retry (support requests: `emailedAt`, the daily
   * support-email retry), where "queued" would not be "sent".
   */
  async sendNow(message: EmailMessage, meta: { shopId?: string | null } = {}): Promise<boolean> {
    try {
      await this.provider.send(message, { shopId: meta.shopId ?? null });
      return true;
    } catch (err) {
      this.logger.error(`Email send failed (${err instanceof Error ? err.message : String(err)})`);
      return false;
    }
  }

  /** Only updates the invite if no newer send superseded this one. */
  async markInvite(track: InviteEmailTracking, status: 'SENT' | 'FAILED'): Promise<void> {
    try {
      await this.prisma
        .forShop({ shopId: track.shopId })
        .client.invitation.updateMany({ where: { id: track.invitationId, sendCount: track.sendCount }, data: { emailStatus: status } });
    } catch (err) {
      this.logger.error(`Could not update invite email status (${err instanceof Error ? err.message : String(err)})`);
    }
  }

}

export const emailProviderFactory = {
  provide: EMAIL_PROVIDER,
  inject: [CONFIG, RedisService],
  // EMAIL_PROVIDER=disabled (staging): emails are recorded in Redis for /dev/outbox instead of being sent.
  useFactory: (config: AppConfig, redis: RedisService) =>
    createEmailProvider(config.email, { recordedStore: config.email.provider === 'disabled' ? new StagingOutboxStore(redis) : null }),
};
