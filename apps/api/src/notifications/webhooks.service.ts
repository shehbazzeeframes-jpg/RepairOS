import { Inject, Injectable, Logger } from '@nestjs/common';
import { tenantDb } from '@repairos/db';
import { detectChannelKeyword, parseResendEvent, verifySvixRequest, type WebhookRequest } from '@repairos/messaging';
import { ApiException } from '../common/errors';
import { CONFIG, type AppConfig } from '../config';
import { PrismaService } from '../prisma/prisma.service';
import { NotifyService } from './notify.service';

function signatureInvalid(): ApiException {
  return new ApiException(403, 'WEBHOOK_SIGNATURE_INVALID', 'Invalid signature.');
}

/**
 * Provider webhooks (SEC3): signature FIRST (nothing is stored for an invalid one), then idempotency by
 * (provider, event id) through `app_record_webhook_event`, then the effect. Bodies (texts, phone numbers) are never
 * logged. The shop comes from the URL's `webhookKey` (Twilio) or from our own message id (Resend), never from input.
 */
@Injectable()
export class WebhooksService {
  private readonly logger = new Logger('Webhooks');

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(NotifyService) private readonly notify: NotifyService,
    @Inject(CONFIG) private readonly config: AppConfig,
  ) {}

  /** POST /api/webhooks/twilio/:webhookKey/(status|inbound). Unknown key → 404 with no detail. */
  async twilio(webhookKey: string, kind: 'status' | 'inbound', req: Omit<WebhookRequest, 'url'> & { query: string }): Promise<void> {
    if (!/^[A-Za-z0-9_-]{22}$/.test(webhookKey)) throw new ApiException(404, 'NOT_FOUND', 'Not found');
    const found = await this.prisma.base.$queryRaw<{ id: string; shopId: string; channel: string }[]>`SELECT * FROM app_messaging_account_by_webhook_key(${webhookKey})`;
    const ref = found[0];
    if (!ref) throw new ApiException(404, 'NOT_FOUND', 'Not found');
    const db = tenantDb(this.prisma.base, { shopId: ref.shopId });
    const account = await db.client.messagingAccount.findFirst({ where: { id: ref.id } });
    if (!account) throw new ApiException(404, 'NOT_FOUND', 'Not found');
    const channel = account.channel as 'SMS' | 'WHATSAPP';
    const provider = this.notify.registry.twilioFor(account, channel);
    // The URL Twilio signed is the one we configured (PUBLIC_WEBHOOK_BASE_URL), never the Host header.
    const url = `${this.config.notify.publicApiUrl}/api/webhooks/twilio/${webhookKey}/${kind}${req.query}`;
    const request: WebhookRequest = { ...req, url };
    if (!provider || !provider.verifyWebhook(request)) throw signatureInvalid();

    const toSend: string[] = [];
    for (const ev of provider.parseWebhook(request)) {
      // Review M4: each event is recorded and applied in ONE transaction, so a failure rolls the record back and the
      // provider's retry is processed instead of being dropped as a duplicate.
      if (ev.type === 'status') {
        const eventId = `${ev.providerMessageId}:${ev.rawStatus}`;
        const payload = JSON.stringify({ status: ev.status, errorCode: ev.errorCode ?? null, at: new Date().toISOString() });
        const r = await this.notify.engine.applyProviderStatus(ref.shopId, ev, { provider: 'TWILIO', eventId, providerMessageId: ev.providerMessageId, payload });
        toSend.push(...r.fallbacks);
      } else {
        const keyword = detectChannelKeyword(channel === 'SMS' ? 'sms' : 'whatsapp', ev.body);
        const event = { provider: 'TWILIO' as const, eventId: `in:${ev.providerMessageId}`, providerMessageId: null, payload: null };
        const r = await this.notify.engine.handleInbound(ref.shopId, ev, channel, keyword, new Date(), event);
        if (!r) continue;
        if (r.replyId) toSend.push(r.replyId);
        this.logger.log(`Inbound ${channel} ${r.matched ? 'matched to a ticket' : 'unmatched'}${keyword ? ` (keyword ${keyword})` : ''}`);
      }
    }
    if (toSend.length) await this.notify.dispatch(ref.shopId, toSend);
  }

  /** POST /api/webhooks/resend (Svix). Stale timestamps are replays (403); duplicates are ignored. */
  async resend(req: Pick<WebhookRequest, 'headers' | 'rawBody'>, now = new Date()): Promise<void> {
    const secret = this.config.notify.resendWebhookSecret;
    if (!secret) throw signatureInvalid();
    const v = verifySvixRequest(secret, req, now);
    if (!v.ok) throw signatureInvalid();
    const ev = parseResendEvent(typeof req.rawBody === 'string' ? req.rawBody : req.rawBody.toString('utf8'));
    if (!ev || ev.kind === 'other' || ev.kind === 'delayed') return;
    const found = await this.prisma.base.$queryRaw<{ id: string; shopId: string }[]>`SELECT * FROM app_message_by_provider_id('RESEND', ${ev.emailId})`;
    const ref = found[0];
    if (!ref) {
      await this.record('RESEND', v.id, null, ev.emailId, null);
      return;
    }
    await this.notify.engine.applyEmailEvent(ref.shopId, ref.id, ev.kind, ev.detail, { provider: 'RESEND', eventId: v.id, providerMessageId: ev.emailId, payload: null }, now);
  }

  private async record(provider: 'TWILIO' | 'RESEND', eventId: string, shopId: string | null, providerMessageId: string | null, payload: string | null): Promise<boolean> {
    const rows = await this.prisma.base.$queryRaw<{ app_record_webhook_event: boolean }[]>`
      SELECT app_record_webhook_event(${provider}, ${eventId}, ${shopId}, ${providerMessageId}, ${payload}::jsonb)`;
    return rows[0]?.app_record_webhook_event === true;
  }
}
