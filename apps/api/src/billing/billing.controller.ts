import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import {
  type BillingChangePreview,
  BillingCheckoutInput,
  type BillingDetails,
  BillingPlanChangeInput,
  BillingPlanPreviewQuery,
  type BillingRedirectResponse,
  BillingSeatsInput,
  BillingSeatsPreviewQuery,
  type BillingStatusResponse,
  BillingSyncInput,
  FakeBillingActionInput,
  type FakeBillingActionResult,
  type FakeCheckoutSession,
  hasPermission,
  FakeCheckoutQuery,
  SmsBundleCheckoutInput,
} from '@repairos/contracts';
import type { Request, Response } from 'express';
import {
  type Actor,
  CurrentActor,
  Public,
  RequirePermission,
  RequireVerifiedEmail,
  ShopScoped,
} from '../auth/auth-context';
import { ZodBody, ZodQuery } from '../common/zod';
import { RateLimitStore } from '../common/rate-limit-store';
import { CONFIG, type AppConfig } from '../config';
import { requireSalesKey } from '../registers/idempotency';
import { AllowedWhenReadOnly } from './read-only.guard';
import { BillingService } from './billing.service';

const KEY = 'idempotency-key';

/**
 * Sprint 6 billing (B2–B7, B9). Everything under /api/billing stays allowed while the shop is read-only (F20: the
 * owner can always pay). Owner-only routes need `billing.manage`; `GET /status` is for every member (counts only).
 */
@Controller('billing')
export class BillingController {
  constructor(@Inject(BillingService) private readonly billing: BillingService) {}

  @ShopScoped()
  @Get('status')
  status(@CurrentActor() actor: Actor): Promise<BillingStatusResponse> {
    return this.billing.status(actor, hasPermission(actor.role, 'billing.manage'));
  }

  @RequirePermission('billing.manage')
  @Get()
  details(@CurrentActor() actor: Actor): Promise<BillingDetails> {
    return this.billing.details(actor);
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @RequireVerifiedEmail()
  @Post('checkout')
  @HttpCode(200)
  checkout(
    @CurrentActor() actor: Actor,
    @ZodBody(BillingCheckoutInput) input: BillingCheckoutInput,
    @Headers(KEY) key?: string,
  ): Promise<BillingRedirectResponse> {
    return this.billing.checkout(actor, input.interval, requireSalesKey(key));
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @Post('sync')
  @HttpCode(200)
  sync(
    @CurrentActor() actor: Actor,
    @ZodBody(BillingSyncInput) input: BillingSyncInput,
  ): Promise<BillingStatusResponse> {
    return this.billing.sync(actor, input.sessionId);
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @Post('portal')
  @HttpCode(200)
  portal(@CurrentActor() actor: Actor): Promise<BillingRedirectResponse> {
    return this.billing.portal(actor);
  }

  @RequirePermission('billing.manage')
  @Get('plan/preview')
  planPreview(
    @CurrentActor() actor: Actor,
    @ZodQuery(BillingPlanPreviewQuery) _q: { interval: 'year' },
  ): Promise<BillingChangePreview> {
    return this.billing.planPreview(actor);
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @RequireVerifiedEmail()
  @Post('plan')
  @HttpCode(200)
  changePlan(
    @CurrentActor() actor: Actor,
    @ZodBody(BillingPlanChangeInput) _input: BillingPlanChangeInput,
    @Headers(KEY) key?: string,
  ): Promise<BillingDetails> {
    return this.billing.changePlan(actor, requireSalesKey(key));
  }

  @RequirePermission('billing.manage')
  @Get('seats/preview')
  seatsPreview(
    @CurrentActor() actor: Actor,
    @ZodQuery(BillingSeatsPreviewQuery) q: { extraSeats: number },
  ): Promise<BillingChangePreview> {
    return this.billing.seatsPreview(actor, q.extraSeats);
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @Put('seats')
  setSeats(
    @CurrentActor() actor: Actor,
    @ZodBody(BillingSeatsInput) input: BillingSeatsInput,
    @Headers(KEY) key?: string,
  ): Promise<BillingDetails> {
    return this.billing.setSeats(actor, input, requireSalesKey(key));
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @Post('resume')
  @HttpCode(200)
  resume(@CurrentActor() actor: Actor, @Headers(KEY) key?: string): Promise<BillingDetails> {
    // Optional key: resume is naturally idempotent (clearing cancel_at_period_end twice changes nothing).
    return this.billing.resume(actor, key?.trim() ? requireSalesKey(key) : `${Date.now()}`);
  }

  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @RequireVerifiedEmail()
  @Post('sms-bundles/checkout')
  @HttpCode(200)
  bundleCheckout(
    @CurrentActor() actor: Actor,
    @ZodBody(SmsBundleCheckoutInput) _input: SmsBundleCheckoutInput,
    @Headers(KEY) key?: string,
  ): Promise<BillingRedirectResponse> {
    return this.billing.bundleCheckout(actor, requireSalesKey(key));
  }

  /** Fake provider (404 otherwise): what the in-app test checkout page shows. */
  @RequirePermission('billing.manage')
  @Get('test/checkout')
  testCheckout(
    @CurrentActor() actor: Actor,
    @ZodQuery(FakeCheckoutQuery) q: FakeCheckoutQuery,
  ): Promise<FakeCheckoutSession> {
    return this.billing.fakeCheckout(actor, q.session);
  }

  /** Fake provider (404 otherwise): test checkout, test portal and staging test controls. */
  @RequirePermission('billing.manage')
  @AllowedWhenReadOnly('billing')
  @Post('test/:action')
  @HttpCode(200)
  testAction(
    @CurrentActor() actor: Actor,
    @Param('action') action: string,
    @ZodBody(FakeBillingActionInput) input: FakeBillingActionInput,
  ): Promise<FakeBillingActionResult> {
    return this.billing.testAction(actor, action, input);
  }
}

/**
 * B5.1: Stripe webhooks, served at /api/billing/webhooks/stripe and /api/webhooks/stripe (both keep the raw body).
 * No session; the existing per-IP webhook limit; the body is never logged.
 */
@Controller()
export class StripeWebhookController {
  constructor(
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  private async handle(req: Request, res: Response, body: unknown) {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    await this.limits.enforce(res, 'webhook-ip', ip, this.config.webhookRateLimitPerMinute, 60);
    const raw = Buffer.isBuffer(body) ? body : typeof body === 'string' ? body : Buffer.alloc(0);
    return this.billing.webhook(raw, req.header('stripe-signature') ?? undefined);
  }

  @Public()
  @Post('billing/webhooks/stripe')
  @HttpCode(200)
  stripe(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Body() body: unknown) {
    return this.handle(req, res, body);
  }

  @Public()
  @Post('webhooks/stripe')
  @HttpCode(200)
  stripeAlias(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: unknown,
  ) {
    return this.handle(req, res, body);
  }
}
