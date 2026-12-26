import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  EARLY_ACCESS_PER_HOUR,
  EarlyAccessRequestInput,
  OnboardingSkipInput,
  type OnboardingDefaultsResponse,
  PILOT_CODE_CHECKS_PER_HOUR,
  PilotCodeCheckInput,
  type PilotCodeCheckResponse,
  type SignupConfigResponse,
  SUPPORT_REQUESTS_PER_HOUR,
  SupportRequestInput,
  type SupportRequestCreated,
} from '@repairos/contracts';
import type { Request, Response } from 'express';
import { type Actor, type AuthContext, CurrentActor, CurrentAuth, Public, RequirePermission, ShopScoped, SignedIn } from '../auth/auth-context';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';
import { clientIp } from '../common/client-ip';
import { RateLimitStore } from '../common/rate-limit-store';
import { ZodBody, ZodValidationPipe } from '../common/zod';
import { CONFIG, type AppConfig } from '../config';
import { BetaService } from './beta.service';

const HOUR = 3600;
const TRY_IN_AN_HOUR = 'Too many tries. Try again in an hour.';

/** Sprint 7 beta operations (screen spec §17 asks 3, 4, 5, 13, 20). */
@Controller()
export class BetaController {
  constructor(
    @Inject(BetaService) private readonly beta: BetaService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private ip(req: Request): string {
    return clientIp(req, this.config.internalSsrSecret);
  }

  /** GET /api/public/signup-config (public, cacheable 60 s). */
  @Public()
  @Get('public/signup-config')
  signupConfig(@Res({ passthrough: true }) res: Response): SignupConfigResponse {
    res.setHeader('Cache-Control', 'public, max-age=60');
    return this.beta.signupConfig();
  }

  /** POST /api/pilot-codes/check (public, 10 per IP per hour, shared with sign-ups that carry a code). */
  @Public()
  @Post('pilot-codes/check')
  @HttpCode(200)
  async checkPilotCode(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown): Promise<PilotCodeCheckResponse> {
    await this.limits.enforce(res, 'pilot-code-ip', this.ip(req), PILOT_CODE_CHECKS_PER_HOUR, HOUR, TRY_IN_AN_HOUR);
    const parsed = PilotCodeCheckInput.safeParse(body ?? {});
    if (!parsed.success) return this.beta.checkPilotCode('');
    return this.beta.checkPilotCode(parsed.data.code);
  }

  /** POST /api/early-access (public, 3 per IP per hour) → 204, also when the honeypot is filled (stored nowhere). */
  @Public()
  @Post('early-access')
  @HttpCode(204)
  async earlyAccess(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown): Promise<void> {
    await this.limits.enforce(res, 'early-access-ip', this.ip(req), EARLY_ACCESS_PER_HOUR, HOUR, TRY_IN_AN_HOUR);
    const raw = (body ?? {}) as Record<string, unknown>;
    if (typeof raw.website === 'string' && raw.website.trim() !== '') return;
    const input = new ZodValidationPipe(EarlyAccessRequestInput).transform(raw);
    await this.beta.earlyAccess(input);
  }

  /** GET /api/onboarding/defaults (signed in): the pilot code's locked country. */
  @SignedIn()
  @Get('onboarding/defaults')
  onboardingDefaults(@CurrentAuth() auth: AuthContext): Promise<OnboardingDefaultsResponse> {
    return this.beta.onboardingDefaults(auth.user.id);
  }

  /** POST /api/support/requests: any member, also while read-only; 5 per user per hour. */
  @ShopScoped()
  @AllowedWhenReadOnly('support')
  @Post('support/requests')
  @HttpCode(201)
  async supportRequest(
    @CurrentActor() actor: Actor,
    @Res({ passthrough: true }) res: Response,
    @ZodBody(SupportRequestInput) input: SupportRequestInput,
  ): Promise<SupportRequestCreated> {
    await this.limits.enforce(res, 'support-user', actor.userId, SUPPORT_REQUESTS_PER_HOUR, HOUR, TRY_IN_AN_HOUR);
    return this.beta.supportRequest(actor, input);
  }

  @RequirePermission('billing.manage')
  @Post('onboarding/skips')
  @HttpCode(204)
  async skip(@CurrentActor() actor: Actor, @ZodBody(OnboardingSkipInput) input: OnboardingSkipInput): Promise<void> {
    await this.beta.skip(actor, input.itemKey);
  }

  @RequirePermission('billing.manage')
  @Delete('onboarding/skips/:itemKey')
  @HttpCode(204)
  async unskip(@CurrentActor() actor: Actor, @Param('itemKey') itemKey: string): Promise<void> {
    await this.beta.unskip(actor, itemKey);
  }

  @RequirePermission('billing.manage')
  @Post('onboarding/tour-opened')
  @HttpCode(204)
  async tourOpened(@CurrentActor() actor: Actor): Promise<void> {
    await this.beta.tourOpened(actor);
  }
}
