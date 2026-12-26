import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  AnnouncementId,
  RevokeSessionsInput,
  type RevokeOtherSessionsResponse,
  type SessionListResponse,
} from '@repairos/contracts';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentAuth, ShopScoped, SignedIn } from '../auth/auth-context';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';
import { clientIp } from '../common/client-ip';
import { validationFailed } from '../common/errors';
import { ZodValidationPipe } from '../common/zod';
import { CONFIG, type AppConfig } from '../config';
import { AccountService, type RequestOrigin } from './account.service';

/** The body is optional (`{}` when the session is fresh). */
const revokeBody = (body: unknown): RevokeSessionsInput => new ZodValidationPipe(RevokeSessionsInput).transform(body ?? {});

/**
 * Sprint 7 account routes (screen spec §17 asks 6, 8, 10, 11, 12). All are about the signed-in user, never a shop's
 * data, so welcome-seen (the only shop-scoped one) is allowed while the shop is read-only.
 */
@Controller('me')
export class AccountController {
  constructor(
    @Inject(AccountService) private readonly account: AccountService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private origin(req: Request): RequestOrigin {
    const ua = req.headers['user-agent'];
    return { ip: clientIp(req, this.config.internalSsrSecret), userAgent: typeof ua === 'string' ? ua : null };
  }

  @SignedIn()
  @Get('sessions')
  sessions(@CurrentAuth() auth: AuthContext): Promise<SessionListResponse> {
    return this.account.sessions(auth);
  }

  @SignedIn()
  @Post('sessions/revoke-others')
  @HttpCode(200)
  revokeOthers(
    @CurrentAuth() auth: AuthContext,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<RevokeOtherSessionsResponse> {
    return this.account.revokeOthers(auth, revokeBody(body).password, this.origin(req), res);
  }

  @SignedIn()
  @Delete('sessions/:id')
  @HttpCode(204)
  async revoke(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.account.revoke(auth, id, revokeBody(body).password, this.origin(req), res);
  }

  @SignedIn()
  @Post('2fa-prompt-dismiss')
  @HttpCode(204)
  async dismissPrompt(@CurrentAuth() auth: AuthContext): Promise<void> {
    await this.account.dismissTwoFactorPrompt(auth);
  }

  @SignedIn()
  @Post('changelog-seen')
  @HttpCode(204)
  async changelogSeen(@CurrentAuth() auth: AuthContext): Promise<void> {
    await this.account.changelogSeen(auth);
  }

  @SignedIn()
  @Post('announcements/:id/dismiss')
  @HttpCode(204)
  async dismissAnnouncement(@CurrentAuth() auth: AuthContext, @Param('id') id: string): Promise<void> {
    if (!AnnouncementId.safeParse(id).success) throw validationFailed([{ path: ['id'], message: 'Use the announcement slug' }]);
    await this.account.dismissAnnouncement(auth, id);
  }

  /** Membership-scoped (the active shop): needs an active shop. */
  @ShopScoped()
  @AllowedWhenReadOnly('auth')
  @Post('welcome-seen')
  @HttpCode(204)
  async welcomeSeen(@CurrentAuth() auth: AuthContext): Promise<void> {
    await this.account.welcomeSeen(auth);
  }
}
