import {
  SUPPORT_EMAIL_MAX_ATTEMPTS,
  SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS,
  SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES,
  SUPPORT_TOPIC_LABELS,
  type SupportRequestStoredContext,
  type SupportTopic,
  supportRequestContextLines,
} from '@repairos/contracts';
import type { ClaimedSupportEmail, SupportEmailRetryDeps } from '@repairos/db';
import { type EmailMessage, type EmailProvider, supportRequestEmail } from '@repairos/email';
import type { Logger } from 'pino';

/**
 * Sprint 7 (CS1): the support-inbox email of one stored request, the same one POST /api/support/requests sends
 * (apps/api/src/beta/support-email.ts): reply-to = the requester.
 */
export function supportInboxMessage(supportEmail: string, r: Pick<ClaimedSupportEmail, 'id' | 'topic' | 'message' | 'context' | 'user'>): EmailMessage {
  const topicLabel = SUPPORT_TOPIC_LABELS[r.topic as SupportTopic] ?? r.topic;
  return {
    to: supportEmail,
    ...(r.user ? { replyTo: r.user.email } : {}),
    ...supportRequestEmail({
      requestId: r.id,
      topicLabel,
      message: r.message,
      userName: r.user?.name ?? 'A former user',
      userEmail: r.user?.email ?? 'account deleted',
      context: supportRequestContextLines(r.context as SupportRequestStoredContext),
    }),
  };
}

/**
 * Options for `retrySupportEmails` (@repairos/db) in the daily `support-email-retry` maintenance job: the contracts
 * bounds (at most SUPPORT_EMAIL_MAX_ATTEMPTS tries, requests between 15 minutes and 14 days old) and a send through the
 * worker's email provider. Logs ids only.
 */
export function supportEmailRetryDeps(supportEmail: string, provider: Pick<EmailProvider, 'send'>, logger: Pick<Logger, 'warn'>): SupportEmailRetryDeps {
  return {
    maxAttempts: SUPPORT_EMAIL_MAX_ATTEMPTS,
    minAgeMinutes: SUPPORT_EMAIL_RETRY_MIN_AGE_MINUTES,
    maxAgeDays: SUPPORT_EMAIL_RETRY_MAX_AGE_DAYS,
    send: async (r) => {
      await provider.send(supportInboxMessage(supportEmail, r), { shopId: r.shopId });
    },
    logger: { warn: (obj, msg) => logger.warn(obj, msg) },
  };
}
