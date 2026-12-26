import type { PrismaClient } from '@prisma/client';

/**
 * Sprint 7 code review: daily retry of early-access emails (PB1.6) that were not sent, the same way as support-inbox
 * emails (support-emails.ts). `early_access_requests` is a platform table (no shop, no RLS; the app role may select,
 * insert and update it, never delete): `emailedAt` is set only once the send worked, `emailAttempts` counts every try
 * (the first one in POST /api/public/early-access included).
 */

export interface EarlyAccessEmailRetryBounds {
  maxAttempts: number;
  minAgeMinutes: number;
  maxAgeDays: number;
  /** At most this many per run (1..500, default 100). */
  limit?: number;
}

export interface ClaimedEarlyAccessEmail {
  id: string;
  name: string;
  shopName: string;
  email: string;
  country: string;
  currentTool: string | null;
  staffCount: string;
  createdAt: Date;
  /** Attempts before this one. */
  previousAttempts: number;
}

export interface EarlyAccessEmailRetryDeps extends EarlyAccessEmailRetryBounds {
  /** Sends the support-inbox email for one request; throws on failure. */
  send: (request: ClaimedEarlyAccessEmail) => Promise<void>;
  logger?: { warn: (obj: object, msg?: string) => void };
  now?: () => Date;
}

export async function dueEarlyAccessEmails(db: PrismaClient, b: EarlyAccessEmailRetryBounds, now = new Date()) {
  return db.earlyAccessRequest.findMany({
    where: {
      emailedAt: null,
      emailAttempts: { lt: b.maxAttempts },
      createdAt: { lt: new Date(now.getTime() - Math.max(0, b.minAgeMinutes) * 60_000), gte: new Date(now.getTime() - Math.max(1, b.maxAgeDays) * 86_400_000) },
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: Math.min(Math.max(b.limit ?? 100, 1), 500),
    select: { id: true },
  });
}

/**
 * Retries every due request once: claims an attempt (`emailAttempts + 1`, only if no other run claimed it first),
 * sends, then sets `emailedAt`. A failure logs `ALERT early-access-email-failed` with the id and attempt only (never
 * the name or addresses).
 */
export async function retryEarlyAccessEmails(db: PrismaClient, deps: EarlyAccessEmailRetryDeps): Promise<{ due: number; sent: number; failed: number }> {
  const now = deps.now?.() ?? new Date();
  const due = await dueEarlyAccessEmails(db, deps, now);
  let sent = 0;
  let failed = 0;
  for (const { id } of due) {
    let claimed: ClaimedEarlyAccessEmail | null = null;
    try {
      const r = await db.earlyAccessRequest.findFirst({ where: { id, emailedAt: null, emailAttempts: { lt: deps.maxAttempts } } });
      if (!r) continue;
      const won = await db.earlyAccessRequest.updateMany({ where: { id, emailedAt: null, emailAttempts: r.emailAttempts }, data: { emailAttempts: { increment: 1 } } });
      if (won.count !== 1) continue;
      claimed = { ...r, previousAttempts: r.emailAttempts };
      await deps.send(claimed);
      await db.earlyAccessRequest.updateMany({ where: { id, emailedAt: null }, data: { emailedAt: deps.now?.() ?? new Date() } });
      sent++;
    } catch (err) {
      failed++;
      deps.logger?.warn(
        { earlyAccessRequestId: id, attempt: claimed ? claimed.previousAttempts + 1 : null, maxAttempts: deps.maxAttempts, err: err instanceof Error ? err.message : String(err) },
        'ALERT early-access-email-failed',
      );
    }
  }
  return { due: due.length, sent, failed };
}
