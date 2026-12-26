import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  AnnouncementId,
  RevokeSessionsInput,
  type RevokeOtherSessionsResponse,
  type SessionListResponse,
} from '@repairos/contracts';
import { type AuthContext, CurrentAuth, ShopScoped, SignedIn } from '../auth/auth-context';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';
import { validationFailed } from '../common/errors';
import { ZodValidationPipe } from '../common/zod';
import { AccountService } from './account.service';

/** The body is optional (`{}` when the session is fresh). */
const revokeBody = (body: unknown): RevokeSessionsInput => new ZodValidationPipe(RevokeSessionsInput).transform(body ?? {});

/**
 * Sprint 7 account routes (screen spec §17 asks 6, 8, 10, 11, 12). All are about the signed-in user, never a shop's
 * data, so welcome-seen (the only shop-scoped one) is allowed while the shop is read-only.
 */
@Controller('me')
export class AccountController {
  constructor(@Inject(AccountService) private readonly account: AccountService) {}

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
    @Headers('user-agent') ua?: string,
  ): Promise<RevokeOtherSessionsResponse> {
    return this.account.revokeOthers(auth, revokeBody(body).password, ua ?? null);
  }

  @SignedIn()
  @Delete('sessions/:id')
  @HttpCode(204)
  async revoke(
    @CurrentAuth() auth: AuthContext,
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('user-agent') ua?: string,
  ): Promise<void> {
    await this.account.revoke(auth, id, revokeBody(body).password, ua ?? null);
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
