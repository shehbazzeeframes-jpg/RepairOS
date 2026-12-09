import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { escapeHtml } from '@repairos/email';
import { detectOptKeyword } from './keywords';
import {
  validateOutgoing,
  type InboundMessageEvent,
  type MessagingCapabilities,
  type MessagingChannel,
  type MessagingProvider,
  type MessagingWebhookEvent,
  type OutgoingMessage,
  type SendResult,
} from './provider';
import { countSmsSegments } from './segments';

/** Channel of an outbox file; files written by @repairos/email have no `channel` and are email. */
export type OutboxChannel = 'email' | MessagingChannel;

/**
 * File shape. The first six fields are exactly the email outbox item (`OutboxItem` of @repairos/email), so the
 * existing `/dev/outbox` page lists SMS/WhatsApp next to email without changes; `channel` and the rest are extra.
 */
export interface MessagingOutboxFile {
  id: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  createdAt: string;
  from: string;
  replyTo: null;
  channel: MessagingChannel;
  provider: 'outbox';
  template: OutgoingMessage['template'] | null;
  segments: number | null;
  reference: string | null;
}

export interface MessagingOutboxItem {
  id: string;
  channel: OutboxChannel;
  to: string;
  subject: string;
  text: string;
  html: string;
  createdAt: string;
}

const ID = /^[A-Za-z0-9_-]{1,80}$/;

function describe(message: OutgoingMessage): { subject: string; text: string } {
  const label = message.channel === 'sms' ? 'SMS' : 'WhatsApp';
  if (message.template) {
    const t = message.template;
    const params = t.bodyParams.map((p, i) => `{{${i + 1}}} = ${p}`);
    return {
      subject: `${label} template "${t.name}" (${t.language}) to ${message.to}`,
      text: [`Template: ${t.name} (${t.language})`, ...params].join('\n'),
    };
  }
  return { subject: `${label} to ${message.to}`, text: message.body ?? '' };
}

/**
 * Dev/test adapter: writes each SMS/WhatsApp message as `<dir>/<id>.json` in the email outbox's format and folder
 * (`<repo>/.outbox/` by default), with a `channel` field. Never contacts anyone.
 */
export class OutboxMessagingProvider implements MessagingProvider {
  readonly name = 'outbox' as const;
  readonly capabilities: MessagingCapabilities = { freeText: true, templates: true, statusCallbacks: false, inbound: false };

  constructor(
    readonly channel: MessagingChannel,
    readonly dir: string,
    private readonly from = channel === 'sms' ? 'RepairOS SMS (dev)' : 'RepairOS WhatsApp (dev)',
  ) {}

  async send(message: OutgoingMessage): Promise<SendResult> {
    validateOutgoing(message, this.channel);
    await mkdir(this.dir, { recursive: true });
    const now = new Date();
    const id = `${String(now.getTime()).padStart(15, '0')}-${this.channel}-${randomBytes(6).toString('hex')}`;
    const { subject, text } = describe(message);
    const segments = this.channel === 'sms' && message.body ? countSmsSegments(message.body).segments : null;
    const meta = segments === null ? '' : ` · ${segments} segment${segments === 1 ? '' : 's'}`;
    const file: MessagingOutboxFile = {
      id,
      to: message.to,
      subject,
      text,
      html: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head><body style="font-family:system-ui,sans-serif;margin:16px;"><p style="color:#5b6475;font-size:13px;margin:0 0 8px 0;">${escapeHtml(subject)}${meta}</p><pre style="white-space:pre-wrap;font-family:inherit;font-size:15px;background:#f4f5f7;border-radius:12px;padding:12px;margin:0;">${escapeHtml(text)}</pre></body></html>`,
      createdAt: now.toISOString(),
      from: this.from,
      replyTo: null,
      channel: this.channel,
      provider: 'outbox',
      template: message.template ?? null,
      segments,
      reference: message.reference ?? null,
    };
    await writeFile(join(this.dir, `${id}.json`), JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 });
    return { provider: this.name, channel: this.channel, providerMessageId: id, status: 'sent', segments: segments ?? undefined };
  }

  /** The outbox never receives webhooks. */
  verifyWebhook(): boolean {
    return false;
  }

  parseWebhook(): MessagingWebhookEvent[] {
    return [];
  }

  /** Dev helper: what a customer's reply would look like (e.g. to test STOP handling without a provider). */
  simulateInbound(from: string, body: string): InboundMessageEvent {
    return {
      type: 'inbound',
      provider: this.name,
      channel: this.channel,
      providerMessageId: `sim-${randomBytes(6).toString('hex')}`,
      from,
      body,
      keyword: detectOptKeyword(body),
      mediaCount: 0,
      receivedAt: new Date(),
    };
  }
}

/** All outbox items (email, SMS, WhatsApp) newest first, with their channel. A missing directory is empty. */
export async function listMessagingOutbox(dir: string, options: { limit?: number; channel?: OutboxChannel } = {}): Promise<MessagingOutboxItem[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const ids = names
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -5))
    .filter((id) => ID.test(id))
    .sort()
    .reverse();
  const items: MessagingOutboxItem[] = [];
  for (const id of ids) {
    if (items.length >= (options.limit ?? 50)) break;
    try {
      const f = JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8')) as Partial<MessagingOutboxFile>;
      const channel: OutboxChannel = f.channel ?? 'email';
      if (options.channel && options.channel !== channel) continue;
      items.push({ id, channel, to: f.to ?? '', subject: f.subject ?? '', text: f.text ?? '', html: f.html ?? '', createdAt: f.createdAt ?? '' });
    } catch {
      // unreadable file: skip
    }
  }
  return items;
}
