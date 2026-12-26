import { Controller, Get, Headers, Inject, Post } from '@nestjs/common';
import { Public } from '../auth/auth-context';
import { secretMatches } from '../common/client-ip';
import { ApiException, notFound } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { JobsService } from './jobs.service';

/** Constant-time check of `Authorization: Bearer <CRON_SECRET>` (SEC-20: hashed compare, no length shortcut). */
export function isCronAuthorized(header: string | undefined, secret: string | null): boolean {
  if (!secret || !header?.startsWith('Bearer ')) return false;
  return secretMatches(header.slice('Bearer '.length), secret);
}

/**
 * Vercel Cron routes (apps/api/vercel.json `crons`). Vercel calls them with GET and `Authorization: Bearer
 * <CRON_SECRET>`; anything else is a 401. Without CRON_SECRET (development) they are a 404.
 *   GET /api/cron/daily  → the daily jobs (passcode sweep, idempotency/webhook purges, storage clean-up, billing,
 *                          import-row purge, support-email retry) + a catch-up notification tick
 *   GET /api/cron/notify → one notification tick (for a Pro plan's frequent safety-net cron; harmless to repeat)
 */
@Controller('cron')
export class CronController {
  constructor(
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(JobsService) private readonly jobs: JobsService,
  ) {}

  private check(auth: string | undefined): void {
    if (!this.config.cronSecret) throw notFound();
    if (!isCronAuthorized(auth, this.config.cronSecret)) throw new ApiException(401, 'UNAUTHENTICATED', 'Not authorized');
  }

  @Public()
  @Get('daily')
  async daily(@Headers('authorization') auth: string | undefined) {
    this.check(auth);
    return { ok: true, results: await this.jobs.runDaily() };
  }

  @Public()
  @Get('notify')
  async notifyGet(@Headers('authorization') auth: string | undefined) {
    this.check(auth);
    return { ok: true, ...(await this.jobs.runNotifyTick()) };
  }

  @Public()
  @Post('notify')
  async notifyPost(@Headers('authorization') auth: string | undefined) {
    return this.notifyGet(auth);
  }
}
