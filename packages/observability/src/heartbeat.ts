/**
 * Daily-job heartbeat for `GET /api/health` (story PB5.1: `cron: ok|stale`). The daily cron (Vercel) or the worker's
 * daily maintenance job (BullMQ) writes the time it finished; health reads it. Redis only: losing it means "unknown"
 * until the next run, never data loss.
 */
export const CRON_HEARTBEAT_KEY = 'ops:cron:daily:lastRunAt';
/** Stale after 26 hours (daily schedule + slack for Hobby's "within the hour"). */
export const CRON_STALE_MS = 26 * 60 * 60 * 1000;
/** Kept for 8 days so a week-long outage still shows when it last ran. */
export const CRON_HEARTBEAT_TTL_SECONDS = 8 * 24 * 60 * 60;

export type CronHealth = 'ok' | 'stale' | 'unknown';

export function cronHealth(lastRunIso: string | null | undefined, now: Date = new Date()): CronHealth {
  if (!lastRunIso) return 'unknown';
  const at = Date.parse(lastRunIso);
  if (!Number.isFinite(at)) return 'unknown';
  return now.getTime() - at > CRON_STALE_MS ? 'stale' : 'ok';
}

/** `SET key value EX ttl` in whatever Redis client the caller has (ioredis, BullMQ's client…). */
export type HeartbeatSetter = (key: string, value: string, ttlSeconds: number) => Promise<unknown>;

/** Never throws: a heartbeat must not fail the job it reports on. */
export async function recordCronRun(set: HeartbeatSetter, now: Date = new Date()): Promise<boolean> {
  try {
    await set(CRON_HEARTBEAT_KEY, now.toISOString(), CRON_HEARTBEAT_TTL_SECONDS);
    return true;
  } catch {
    return false;
  }
}
