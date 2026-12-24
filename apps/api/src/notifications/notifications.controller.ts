import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Put, Res } from '@nestjs/common';
import {
  ComposeQuery,
  type ComposeContext,
  type CustomerUpdateChannel,
  hasPermission,
  LinkMessageInput,
  MessageChannel,
  MessageLogQuery,
  type MessageLogResponse,
  type MessagingAccount,
  type MessagingAccountsResponse,
  type MessagingSettings,
  type NotificationTemplate,
  type NotificationTemplateListResponse,
  type PublicLinkResponse,
  type QuoteSendPreview,
  QuoteSendPreviewQuery,
  RequestMessagingAccountInput,
  type ResetPublicLinkResponse,
  RetryMessageInput,
  SendTicketMessageInput,
  SmsUsageQuery,
  type SmsUsageResponse,
  TemplateKey,
  type TemplatePreview,
  TemplatePreviewInput,
  type TicketMessage,
  type TicketMessageListResponse,
  TicketNotificationsInput,
  type ToSendResponse,
  UpdateMessagingSettingsInput,
  UpdateNotificationTemplateInput,
} from '@repairos/contracts';
import type { Response } from 'express';
import { type Actor, CurrentActor, RequirePermission, ShopScoped } from '../auth/auth-context';
import { forbidden, notFound } from '../common/errors';
import { ZodBody, ZodQuery, ZodValidationPipe } from '../common/zod';
import { MessagingSettingsService } from './messaging-settings.service';
import { QuoteSendPreviewService } from './phase-a-bridge';
import { TicketMessagingService } from './ticket-messaging.service';
import { AllowedWhenReadOnly } from '../billing/read-only.guard';

function parseKeyChannel(key: string, channel: string): { key: string; channel: MessageChannel } {
  const k = TemplateKey.safeParse(key);
  const c = MessageChannel.safeParse(channel);
  if (!k.success || !c.success) throw notFound();
  return { key: k.data, channel: c.data };
}

/** Settings → Notifications (§6.13): settings, channels, templates, usage. Permission `notifications.manage`. */
@Controller()
export class NotificationSettingsController {
  constructor(@Inject(MessagingSettingsService) private readonly svc: MessagingSettingsService) {}

  @RequirePermission('notifications.manage')
  @Get('shop/messaging-settings')
  settings(@CurrentActor() actor: Actor): Promise<MessagingSettings> {
    return this.svc.settings(actor);
  }

  @RequirePermission('notifications.manage')
  @Patch('shop/messaging-settings')
  update(@CurrentActor() actor: Actor, @ZodBody(UpdateMessagingSettingsInput) input: UpdateMessagingSettingsInput): Promise<MessagingSettings> {
    return this.svc.updateSettings(actor, input);
  }

  @RequirePermission('notifications.manage')
  @Get('shop/messaging-accounts')
  accounts(@CurrentActor() actor: Actor): Promise<MessagingAccountsResponse> {
    return this.svc.accounts(actor);
  }

  @RequirePermission('notifications.manage')
  @Post('shop/messaging-accounts/request')
  @HttpCode(201)
  request(@CurrentActor() actor: Actor, @Body() body: unknown): Promise<MessagingAccount> {
    const input = new ZodValidationPipe(RequestMessagingAccountInput).transform(body);
    return this.svc.requestAccount(actor, input as Parameters<MessagingSettingsService['requestAccount']>[1]);
  }

  @RequirePermission('notifications.manage')
  @Get('shop/sms-usage')
  usage(@CurrentActor() actor: Actor, @ZodQuery(SmsUsageQuery) q: SmsUsageQuery): Promise<SmsUsageResponse> {
    return this.svc.smsUsage(actor, q.month);
  }

  @RequirePermission('notifications.manage')
  @Get('notification-templates')
  templates(@CurrentActor() actor: Actor): Promise<NotificationTemplateListResponse> {
    return this.svc.templates(actor);
  }

  /** Preview: `notifications.manage` (template editor) or `tickets.edit` (Send update dialog). */
  @ShopScoped()
  @Post('notification-templates/preview')
  @HttpCode(200)
  @AllowedWhenReadOnly('read')
  preview(@CurrentActor() actor: Actor, @ZodBody(TemplatePreviewInput) input: TemplatePreviewInput): Promise<TemplatePreview> {
    if (!hasPermission(actor.role, 'notifications.manage') && !hasPermission(actor.role, 'tickets.edit')) throw forbidden();
    return this.svc.preview(actor, input);
  }

  @RequirePermission('notifications.manage')
  @Put('notification-templates/:key/:channel')
  put(
    @CurrentActor() actor: Actor,
    @Param('key') key: string,
    @Param('channel') channel: string,
    @ZodBody(UpdateNotificationTemplateInput) input: UpdateNotificationTemplateInput,
  ): Promise<NotificationTemplate> {
    const p = parseKeyChannel(key, channel);
    return this.svc.putTemplate(actor, p.key, p.channel, input);
  }

  @RequirePermission('notifications.manage')
  @Post('notification-templates/:key/:channel/reset')
  @HttpCode(200)
  reset(@CurrentActor() actor: Actor, @Param('key') key: string, @Param('channel') channel: string): Promise<NotificationTemplate> {
    const p = parseKeyChannel(key, channel);
    return this.svc.resetTemplate(actor, p.key, p.channel);
  }

  /** NT3 check-in hint: "Updates will go by WhatsApp to 0300 1234567". */
  @RequirePermission('tickets.create')
  @Get('customers/:id/update-channel')
  updateChannel(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<CustomerUpdateChannel> {
    return this.svc.customerUpdateChannel(actor, id);
  }
}

/** Ticket messages, Send update, mute, public link copy/reset (§6.13, PS2). */
@Controller('tickets/:id')
export class TicketMessagesController {
  constructor(
    @Inject(TicketMessagingService) private readonly svc: TicketMessagingService,
    @Inject(QuoteSendPreviewService) private readonly preview: QuoteSendPreviewService,
  ) {}

  @RequirePermission('tickets.view')
  @Get('messages')
  list(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<TicketMessageListResponse> {
    return this.svc.list(actor, id);
  }

  @RequirePermission('tickets.edit')
  @Get('messages/compose')
  compose(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(ComposeQuery) q: ComposeQuery): Promise<ComposeContext> {
    return this.svc.compose(actor, id, q);
  }

  @RequirePermission('tickets.edit')
  @Post('messages')
  @HttpCode(201)
  send(
    @CurrentActor() actor: Actor,
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TicketMessage> {
    const input = new ZodValidationPipe(SendTicketMessageInput).transform(body) as { templateKey?: string; customBody?: string; channel?: MessageChannel; sendAt: 'now' | 'quiet_end' };
    return this.svc.send(actor, id, input, res);
  }

  /** QA1.1 Send quote dialog: lines, totals, validity, channels and the rendered "Quote ready" message. */
  @RequirePermission('tickets.edit')
  @Get('quote/send-preview')
  sendPreview(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodQuery(QuoteSendPreviewQuery) q: QuoteSendPreviewQuery): Promise<QuoteSendPreview> {
    return this.preview.preview(actor, id, q.channel);
  }

  @RequirePermission('tickets.edit')
  @Patch('notifications')
  mute(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(TicketNotificationsInput) input: TicketNotificationsInput): Promise<{ muted: boolean }> {
    return this.svc.mute(actor, id, input.muted);
  }

  @RequirePermission('tickets.view')
  @Post('public-link/copy')
  @HttpCode(200)
  copyLink(@CurrentActor() actor: Actor, @Param('id') id: string, @Res({ passthrough: true }) res: Response): Promise<PublicLinkResponse> {
    res.setHeader('Cache-Control', 'no-store');
    return this.svc.copyLink(actor, id);
  }

  @RequirePermission('customers.manage')
  @Post('public-link/reset')
  @HttpCode(200)
  resetLink(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<ResetPublicLinkResponse> {
    return this.svc.resetLink(actor, id);
  }
}

/** Message actions, dashboard "Updates to send", shop message log, unmatched inbound. */
@Controller('messages')
export class MessagesController {
  constructor(@Inject(TicketMessagingService) private readonly svc: TicketMessagingService) {}

  @RequirePermission('tickets.view')
  @Get('to-send')
  toSend(@CurrentActor() actor: Actor): Promise<ToSendResponse> {
    return this.svc.toSend(actor);
  }

  @RequirePermission('notifications.manage')
  @Get('unmatched')
  unmatched(@CurrentActor() actor: Actor, @ZodQuery(MessageLogQuery) q: MessageLogQuery): Promise<MessageLogResponse> {
    return this.svc.log(actor, q, true);
  }

  @RequirePermission('notifications.manage')
  @Get()
  log(@CurrentActor() actor: Actor, @ZodQuery(MessageLogQuery) q: MessageLogQuery): Promise<MessageLogResponse> {
    return this.svc.log(actor, q);
  }

  @RequirePermission('tickets.edit')
  @Post(':id/retry')
  @HttpCode(201)
  retry(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(RetryMessageInput) input: RetryMessageInput, @Res({ passthrough: true }) res: Response): Promise<TicketMessage> {
    return this.svc.retry(actor, id, input, res);
  }

  @RequirePermission('tickets.edit')
  @Post(':id/mark-sent')
  @HttpCode(200)
  markSent(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<TicketMessage> {
    return this.svc.markSent(actor, id);
  }

  @RequirePermission('tickets.edit')
  @Post(':id/dismiss')
  @HttpCode(200)
  dismiss(@CurrentActor() actor: Actor, @Param('id') id: string): Promise<TicketMessage> {
    return this.svc.dismiss(actor, id, hasPermission(actor.role, 'notifications.manage'));
  }

  @RequirePermission('notifications.manage')
  @Post(':id/link')
  @HttpCode(200)
  link(@CurrentActor() actor: Actor, @Param('id') id: string, @ZodBody(LinkMessageInput) input: LinkMessageInput): Promise<TicketMessage> {
    return this.svc.link(actor, id, input);
  }
}
