import { Controller, Get, Headers, HttpCode, Inject, Res } from '@nestjs/common';
import type { HealthResponse } from '@repairos/contracts';
import { CRON_HEARTBEAT_KEY, cronHealth } from '@repairos/observability';
import type { Response } from 'express';
import { Public } from '../auth/auth-context';
import { secretMatches } from '../common/client-ip';
import { RateLimitStore } from '../common/rate-limit-store';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';

/** Each dependency check gives up after this long, so the monitor's 10 s timeout is never the one that fires. */
export const HEALTH_CHECK_TIMEOUT_MS = 1500;

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T> =>
  Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())]);

/**
 * GET /api/health (story PB5.1). Public, no secrets, no shop data, never cached.
 *  - `status: "ok"` (200) when the database and Redis answer; `"degraded"` (503) otherwise, so an uptime monitor
 *    expecting `"status":"ok"` alerts.
 *  - `cron`: `ok` when the daily job recorded a run within 26 h, `stale` after that, `unknown` with no heartbeat yet
 *    (fresh Redis / first day). Reported, but does not change `status` (a missed nightly run isn't an outage).
 *  - `version` only for internal callers (review SEC-18): `X-RepairOS-Internal: <INTERNAL_SSR_SECRET>` or
 *    `Authorization: Bearer <CRON_SECRET>`.
 */
@Controller('health')
export class HealthController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private internal(internalHeader: string | undefined, authorization: string | undefined): boolean {
    if (internalHeader && secretMatches(internalHeader, this.config.internalSsrSecret)) return true;
    const secret = this.config.cronSecret;
    return !!secret && !!authorization?.startsWith('Bearer ') && secretMatches(authorization.slice('Bearer '.length), secret);
  }

  @Public()
  @Get()
  @HttpCode(200)
  async get(
    @Headers('x-repairos-internal') internalHeader: string | undefined,
    @Headers('authorization') authorization: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<HealthResponse> {
    const [db, redis] = await Promise.all([
      withTimeout(this.prisma.base.$queryRaw`SELECT 1`, HEALTH_CHECK_TIMEOUT_MS).then(
        () => 'up' as const,
        () => 'down' as const,
      ),
      withTimeout(this.limits.client.get(CRON_HEARTBEAT_KEY), HEALTH_CHECK_TIMEOUT_MS).then(
        (last) => ({ up: true, last }),
        () => ({ up: false, last: null }),
      ),
    ]);
    const status = db === 'up' && redis.up ? 'ok' : 'degraded';
    res.setHeader('Cache-Control', 'no-store');
    if (status !== 'ok') res.status(503);
    return {
      status,
      db,
      redis: redis.up ? 'up' : 'down',
      cron: redis.up ? cronHealth(redis.last) : 'unknown',
      ...(this.internal(internalHeader, authorization) ? { version: this.config.version } : {}),
    };
  }
}
