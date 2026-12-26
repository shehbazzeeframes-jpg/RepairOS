import { SUPPORT_TOPIC_LABELS, type SupportRequestStoredContext, type SupportTopic, supportRequestContextLines } from '@repairos/contracts';
import { earlyAccessEmail, type EmailMessage, supportRequestEmail } from '@repairos/email';

/**
 * CS1.3: the support-inbox email of one stored request (reply-to = the requester). Built from the stored row, so the
 * first send (BetaService) and the daily retry (JobsService / apps/worker `support-email-retry`) send the same email.
 */
export function supportInboxMessage(
  supportEmail: string,
  r: { id: string; topic: string; message: string; context: unknown },
  user: { name: string; email: string } | null,
): EmailMessage {
  const context = r.context as SupportRequestStoredContext;
  const topicLabel = SUPPORT_TOPIC_LABELS[r.topic as SupportTopic] ?? r.topic;
  return {
    to: supportEmail,
    ...(user ? { replyTo: user.email } : {}),
    ...supportRequestEmail({
      requestId: r.id,
      topicLabel,
      message: r.message,
      userName: user?.name ?? 'A former user',
      userEmail: user?.email ?? 'account deleted',
      context: supportRequestContextLines(context),
    }),
  };
}

/**
 * PB1.6: the support-inbox email of one stored early-access request (reply-to = the requester). Built from the stored
 * row, so the first send (BetaService) and the daily retry (JobsService / apps/worker) send the same email.
 */
export function earlyAccessInboxMessage(
  supportEmail: string,
  r: { name: string; shopName: string; email: string; country: string; currentTool: string | null; staffCount: string },
): EmailMessage {
  return { to: supportEmail, replyTo: r.email, ...earlyAccessEmail(r) };
}
