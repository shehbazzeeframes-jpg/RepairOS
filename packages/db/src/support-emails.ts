import type { PrismaClient } from '@prisma/client';
import { tenantDb } from './tenant';
import type { RawSqlTx } from './tickets';

/**
 * Sprint 7 (CS1 follow-up): daily retry of support-inbox emails that were not sent (migration
 * `20270103090000_sprint7_support_email_retry`). A `support_requests` row records its send state itself: `emailedAt`
 * (null = not sent) and `emailAttempts` (every try, the first one in POST /api/support/requests included). Bounds and
 * the email itself come from the caller (contracts SUPPORT_EMAIL_* constants; apps/worker and the API's daily cron).
 */

export interface SupportEmailRetryBounds {
  /** Requests with this many attempts are not tried again. */
  maxAttempts: number;
  /** Requests younger than this are left alone (the request that stored them may still be sending). */
  minAgeMinutes: number;
  /** Requests older than this are left alone. */
  maxAgeDays: number;
  /** At most this many per run (1..500, default 100). */
  limit?: number;
}

/** A claimed request: the stored row, plus the requester's name and email (null when the account is gone). */
export interface ClaimedSupportEmail {
  id: string;
  shopId: string;
  userId: string;
  topic: string;
  message: string;
  context: unknown;
  createdAt: Date;
  /** Attempts before this one. */
  previousAttempts: number;
  user: { name: string; email: string } | null;
}

/** Ids of due requests in EVERY shop (app role without a shop context; SECURITY DEFINER, ids + shopId only). */
export async function dueSupportEmails(db: RawSqlTx, b: SupportEmailRetryBounds): Promise<{ id: string; shopId: string }[]> {
  return db.$queryRaw<{ id: string; shopId: string }[]>`
    SELECT "id", "shopId" FROM app_support_emails_due(${b.maxAttempts}::int, ${b.minAgeMinutes}::int, ${b.maxAgeDays}::int, ${b.limit ?? 100}::int)`;
}

export interface SupportEmailRetryDeps extends SupportEmailRetryBounds {
  /** Sends the support-inbox email for one request; throws on failure. */
  send: (request: ClaimedSupportEmail) => Promise<void>;
  logger?: { warn: (obj: object, msg?: string) => void };
  now?: () => Date;
}

/**
 * Retries every due request once: claims an attempt (`emailAttempts + 1`, only if no other run claimed it first) in
 * the request's shop, sends, then sets `emailedAt`. A failure leaves `emailedAt` null for the next run until
 * `maxAttempts` is reached. A failure logs `ALERT support-email-failed` with the id and attempt only (never the
 * message or addresses).
 */
export async function retrySupportEmails(db: PrismaClient, deps: SupportEmailRetryDeps): Promise<{ due: number; sent: number; failed: number }> {
  const due = await dueSupportEmails(db, deps);
  let sent = 0;
  let failed = 0;
  for (const { id, shopId } of due) {
    const shop = tenantDb(db, { shopId, userId: null });
    let claimed: ClaimedSupportEmail | null = null;
    try {
      claimed = await shop.tx(async (tx) => {
        const r = await tx.supportRequest.findFirst({ where: { id, emailedAt: null, emailAttempts: { lt: deps.maxAttempts } } });
        if (!r) return null;
        const won = await tx.supportRequest.updateMany({ where: { id, emailedAt: null, emailAttempts: r.emailAttempts }, data: { emailAttempts: { increment: 1 } } });
        if (won.count !== 1) return null;
        return { id: r.id, shopId: r.shopId, userId: r.userId, topic: r.topic, message: r.message, context: r.context, createdAt: r.createdAt, previousAttempts: r.emailAttempts, user: null };
      });
      if (!claimed) continue;
      claimed.user = await db.user.findUnique({ where: { id: claimed.userId }, select: { name: true, email: true } });
      await deps.send(claimed);
      await shop.client.supportRequest.updateMany({ where: { id, emailedAt: null }, data: { emailedAt: deps.now?.() ?? new Date() } });
      sent++;
    } catch (err) {
      failed++;
      deps.logger?.warn(
        { supportRequestId: id, attempt: claimed ? claimed.previousAttempts + 1 : null, maxAttempts: deps.maxAttempts, err: err instanceof Error ? err.message : String(err) },
        'ALERT support-email-failed',
      );
    }
  }
  return { due: due.length, sent, failed };
}
