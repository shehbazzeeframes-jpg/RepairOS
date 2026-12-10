import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import {
  type PublicDecisionResponse,
  type PublicStatusPage,
  PublicStatusQuery,
  type UnsubscribeInfo,
} from '@repairos/contracts';
import type { Request, Response } from 'express';
import { Public } from '../auth/auth-context';
import { clientIp } from '../common/client-ip';
import { RateLimitStore } from '../common/rate-limit-store';
import { ZodQuery } from '../common/zod';
import { CONFIG, type AppConfig } from '../config';
import { PublicService } from './public.service';
import { WebhooksService } from './webhooks.service';

const isForm = (req: Request) => (req.headers['content-type'] ?? '').toLowerCase().includes('application/x-www-form-urlencoded');

/**
 * Public (no session) routes: status page, quote decision, email unsubscribe (§6.10, QA2, OP1.5). Every response —
 * errors included — carries PUBLIC_RESPONSE_HEADERS (set by app.factory for /api/public). Tokens are redacted from
 * logs (common/log-redact.ts).
 */
@Controller('public')
export class PublicController {
  constructor(
    @Inject(PublicService) private readonly svc: PublicService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Review H1: the browser's IP forwarded by the web app's server-side loader, else `req.ip`. */
  private ipOf(req: Request): string {
    return clientIp(req, this.config.internalSsrSecret);
  }

  @Public()
  @Get('s/:token')
  page(@Param('token') token: string, @ZodQuery(PublicStatusQuery) q: PublicStatusQuery, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<PublicStatusPage> {
    return this.svc.page(token, q, this.ipOf(req), res);
  }

  /** JSON → 200; no-JS form POST → 303 to the page's quote section. */
  @Public()
  @Post('s/:token/quote/:revisionId/decision')
  @HttpCode(200)
  async decide(
    @Param('token') token: string,
    @Param('revisionId') revisionId: string,
    @Body() body: unknown,
    @Headers('origin') origin: string | undefined,
    @Headers('sec-fetch-site') secFetchSite: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<PublicDecisionResponse | undefined> {
    this.svc.assertSameOrigin(origin, secFetchSite);
    const form = isForm(req);
    const result = await this.svc.decide(token, revisionId, body, form, { ip: this.ipOf(req), userAgent: req.headers['user-agent'] ?? null }, res);
    if (form) {
      res.redirect(303, this.svc.publicPageUrl(token));
      return undefined;
    }
    return result;
  }

  @Public()
  @Get('unsubscribe/:token')
  unsubscribeInfo(@Param('token') token: string, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<UnsubscribeInfo> {
    return this.svc.unsubscribe(token, this.ipOf(req), res, false);
  }

  /** RFC 8058 one-click: body `List-Unsubscribe=One-Click` (or empty). */
  @Public()
  @Post('unsubscribe/:token')
  @HttpCode(200)
  unsubscribe(@Param('token') token: string, @Body() body: unknown, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<UnsubscribeInfo> {
    // Any POST unsubscribes (one-click clients send `List-Unsubscribe=One-Click`; the web page sends nothing).
    void body;
    return this.svc.unsubscribe(token, this.ipOf(req), res, true);
  }
}

/** Provider callbacks (SEC3). Bodies are raw (signature checks need the exact bytes) and never logged. */
@Controller('webhooks')
export class WebhooksController {
  constructor(
    @Inject(WebhooksService) private readonly svc: WebhooksService,
    @Inject(RateLimitStore) private readonly limits: RateLimitStore,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** Review L10: a modest per-IP limit before any work (providers retry on 429). */
  private async limit(req: Request, res: Response): Promise<void> {
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    await this.limits.enforce(res, 'webhook-ip', ip, this.config.webhookRateLimitPerMinute, 60);
  }

  @Public()
  @Post('twilio/:webhookKey/status')
  @HttpCode(204)
  async twilioStatus(@Param('webhookKey') key: string, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.limit(req, res);
    await this.svc.twilio(key, 'status', rawRequest(req));
  }

  @Public()
  @Post('twilio/:webhookKey/inbound')
  @HttpCode(200)
  async twilioInbound(@Param('webhookKey') key: string, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<string> {
    await this.limit(req, res);
    await this.svc.twilio(key, 'inbound', rawRequest(req));
    res.type('text/xml');
    return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  }

  @Public()
  @Post('resend')
  @HttpCode(204)
  async resend(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.limit(req, res);
    await this.svc.resend(rawRequest(req));
  }
}

function rawRequest(req: Request) {
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : typeof req.body === 'string' ? req.body : '';
  const q = req.originalUrl.indexOf('?');
  return { method: req.method, headers: req.headers, rawBody: raw, query: q >= 0 ? req.originalUrl.slice(q) : '' };
}
