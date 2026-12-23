import type { Logger } from '@nestjs/common';
import type { EmailMessage, EmailProvider } from '@repairos/email';
import type { InventoryJobsLogger, LowStockDigestDeps } from '@repairos/notifications';
import type { AppConfig } from '../config';
import type { JobTransport } from '../jobs/transport';

/**
 * How the API's daily cron queues a low-stock digest email (story §9 LS3): with `EMAIL_DELIVERY=queue` (dev/prod,
 * staging on Vercel) through the job transport (BullMQ `email` queue or the Vercel `repairos-email` topic, with the
 * dedupe key as job id / idempotency key); in sync mode (tests) straight to the provider. Either way the provider is
 * told the shop, so on staging (`EMAIL_PROVIDER=disabled`) the email lands in the Redis outbox and shows on
 * `/dev/outbox` to the recipient and the shop's owners/managers. Throws on failure (the digest marker stays unset).
 */
export function digestEnqueue(config: AppConfig, transport: JobTransport, provider: EmailProvider): LowStockDigestDeps['enqueue'] {
  return async (message: EmailMessage, meta) => {
    if (config.emailDelivery === 'queue') {
      await transport.sendEmail({ message, shopId: meta.shopId }, { idempotencyKey: meta.dedupeKey });
      return;
    }
    await provider.send(message, { shopId: meta.shopId });
  };
}

/** Nest Logger → the structured logger the shared jobs expect (objects are serialised; they hold ids and counts only). */
export function jobsLogger(logger: Logger): InventoryJobsLogger {
  const fmt = (obj: object, msg?: string) => `${msg ?? ''} ${JSON.stringify(obj)}`.trim();
  return {
    info: (obj, msg) => logger.log(fmt(obj, msg)),
    warn: (obj, msg) => logger.warn(fmt(obj, msg)),
    error: (obj, msg) => logger.error(fmt(obj, msg)),
  };
}
