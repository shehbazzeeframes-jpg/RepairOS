/** Sprint 3 phase B test helpers: messaging accounts, scheduler ticks, signed webhooks, an in-memory quote port. */
import { randomBytes } from 'node:crypto';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { CreateTicketInput, PublicStatusPage, QuoteTotals, TicketDetail } from '@repairos/contracts';
import { type PrismaClient, type ScopedTx } from '@repairos/db';
import { computeSvixSignature, computeTwilioSignature, listMessagingOutbox } from '@repairos/messaging';
import { encryptAuthToken, runSchedulerTick, sendWithFallbacks } from '@repairos/notifications';
import { NotifyService } from '../src/notifications/notify.service';
import { type LinkDecisionInput, PublicTicketPort, type PublicRevision } from '../src/notifications/public-ticket.port';
import { type Agent, TEST_OUTBOX_DIR } from './helpers';
import { imei, usPhone } from './s2';

export const PUBLIC_API = 'https://api.repairos.test';
export const RESEND_SECRET = `whsec_${Buffer.from('repairos-test-resend-webhook-secret').toString('base64')}`;

export function engineOf(app: NestExpressApplication) {
  return app.get(NotifyService).engine;
}

/** One scheduler tick at `now` with inline sending (what the worker does with its queues). */
export async function tick(app: NestExpressApplication, now = new Date()) {
  const engine = engineOf(app);
  const prisma = app.get(NotifyService)['prisma'].base as PrismaClient;
  return runSchedulerTick(engine, prisma, (shopId, id) => sendWithFallbacks(engine, shopId, id, now), now);
}

/**
 * The test database is shared by all files and the scheduler works across shops: mark what earlier files left behind
 * (pending outbox rows, due messages) as done, so this file's ticks only see its own work.
 */
export async function quiesce(adminDb: PrismaClient): Promise<void> {
  await adminDb.notificationOutbox.updateMany({ where: { processedAt: null }, data: { processedAt: new Date() } });
  await adminDb.message.updateMany({ where: { status: { in: ['PLANNED', 'SCHEDULED', 'QUEUED', 'TO_SEND'] } }, data: { status: 'SKIPPED', skipReason: 'DISMISSED', sendStartedAt: null } });
}

/** After the 60 s grace delay. */
export const afterGrace = (from = new Date()) => new Date(from.getTime() + 61_000);

export interface SmsAccount {
  id: string;
  webhookKey: string;
  authToken: string;
  accountSid: string;
}

/** An ACTIVE Twilio subaccount (assisted setup done by RepairOS staff), written as the table owner. */
export async function activateAccount(adminDb: PrismaClient, app: NestExpressApplication, shopId: string, channel: 'SMS' | 'WHATSAPP' = 'SMS', fromNumber = '+18885550100'): Promise<SmsAccount> {
  const keyring = app.get(NotifyService)['config'].notify.keyring;
  const id = `acc_${randomBytes(6).toString('hex')}`;
  const authToken = randomBytes(16).toString('hex');
  const accountSid = `AC${randomBytes(16).toString('hex')}`;
  const webhookKey = randomBytes(16).toString('base64url');
  await adminDb.messagingAccount.create({
    data: { id, shopId, channel, status: 'ACTIVE', subaccountSid: accountSid, fromNumber, webhookKey, ...encryptAuthToken(keyring, shopId, id, authToken) },
  });
  return { id, webhookKey, authToken, accountSid };
}

/** Settings PATCH helper (reads the version first). */
export async function patchSettings(agent: Agent, body: Record<string, unknown>, expected = 200): Promise<{ body: unknown; status: number }> {
  const s = (await agent.get('/api/shop/messaging-settings').expect(200)).body as { version: number };
  return agent.patch('/api/shop/messaging-settings').send({ version: s.version, ...body }).expect(expected);
}

export async function checkIn(agent: Agent, customer: Partial<NonNullable<CreateTicketInput['newCustomer']>> & { phone?: string | null } = {}): Promise<TicketDetail> {
  const { phone, ...rest } = customer;
  const res = await agent.post('/api/tickets').send({
    newCustomer: { firstName: 'Ana', lastName: 'Lopez', ...(phone === null ? {} : { phones: [{ number: phone ?? usPhone() }] }), ...rest },
    newDevice: { type: 'PHONE', brand: 'Apple', model: 'iPhone 13', imei: imei(Math.floor(Math.random() * 1e9)) },
    issues: [{ code: 'SCREEN_CRACKED' }],
  });
  if (res.status !== 201) throw new Error(`check-in failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as TicketDetail;
}

/** Messages of a shop (table owner read). */
export function messagesOf(adminDb: PrismaClient, where: Record<string, unknown>) {
  return adminDb.message.findMany({ where, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
}

export async function smsOutboxTo(to: string) {
  return (await listMessagingOutbox(TEST_OUTBOX_DIR, { limit: 5000, channel: 'sms' })).filter((i) => i.to === to);
}
export async function whatsappOutboxTo(to: string) {
  return (await listMessagingOutbox(TEST_OUTBOX_DIR, { limit: 5000, channel: 'whatsapp' })).filter((i) => i.to === to);
}
export async function emailOutboxTo(to: string) {
  // Sprint 7: skip the sign-up verification email (AS4).
  return (await listMessagingOutbox(TEST_OUTBOX_DIR, { limit: 5000, channel: 'email' })).filter((i) => i.to === to && !('subject' in i && i.subject === 'Verify your email for RepairOS'));
}

/** A form-encoded Twilio webhook body + its X-Twilio-Signature for our configured URL. */
export function twilioRequest(account: SmsAccount, kind: 'status' | 'inbound', params: Record<string, string>, token = account.authToken) {
  const url = `${PUBLIC_API}/api/webhooks/twilio/${account.webhookKey}/${kind}`;
  const body = new URLSearchParams(params).toString();
  return { path: `/api/webhooks/twilio/${account.webhookKey}/${kind}`, body, signature: computeTwilioSignature(token, url, params) };
}

export function inboundParams(account: SmsAccount, from: string, body: string, sid = `SM${randomBytes(16).toString('hex')}`) {
  return { AccountSid: account.accountSid, MessageSid: sid, SmsSid: sid, From: from, To: '+18885550100', Body: body, NumMedia: '0', SmsStatus: 'received' };
}

export function statusParams(account: SmsAccount, sid: string, status: string, extra: Record<string, string> = {}) {
  return { AccountSid: account.accountSid, MessageSid: sid, MessageStatus: status, To: '+12125550000', ...extra };
}

export function svixHeaders(body: string, now = new Date(), id = `msg_${randomBytes(8).toString('hex')}`) {
  const ts = String(Math.floor(now.getTime() / 1000));
  return { 'svix-id': id, 'svix-timestamp': ts, 'svix-signature': computeSvixSignature(RESEND_SECRET, id, ts, body), 'content-type': 'application/json' };
}

const TOTALS: QuoteTotals = { grossSubtotalMinor: 12000, subtotalMinor: 12000, discountTotalMinor: 0, taxLines: [], taxTotalMinor: 0, totalMinor: 12000 } as unknown as QuoteTotals;

/**
 * In-memory stand-in for phase A's quote tables ("seeded data"): revisions per ticket, decisions recorded once.
 * Mirrors the port contract the real implementation must honour.
 */
export class InMemoryQuotePort extends PublicTicketPort {
  revisions = new Map<string, PublicRevision[]>();
  decisions: LinkDecisionInput[] = [];
  photos = new Map<string, PublicStatusPage['photos']>();

  addRevision(ticketId: string, over: Partial<PublicRevision> = {}): PublicRevision {
    const list = this.revisions.get(ticketId) ?? [];
    for (const r of list) if (r.state === 'PENDING') r.state = 'SUPERSEDED';
    const rev: PublicRevision = {
      id: `rev_${randomBytes(6).toString('hex')}`,
      number: list.length + 1,
      state: 'PENDING',
      expiresAt: new Date(Date.now() + 14 * 86_400_000),
      lines: [{ description: 'Screen replacement', quantity: 1, unitPriceMinor: 12000, discountMinor: 0, discountPercentBp: null, totalMinor: 12000, warrantyDays: 90, chargeMode: null }],
      totals: TOTALS,
      terms: { number: 1, body: 'Sample terms' },
      decision: null,
      ...over,
    };
    list.push(rev);
    this.revisions.set(ticketId, list);
    return rev;
  }
  async lockForDecision(tx: ScopedTx, ticketId: string) {
    return tx.ticket.findFirstOrThrow({ where: { id: ticketId }, select: { statusCategory: true } });
  }
  async latestRevision(_tx: ScopedTx, ticketId: string) {
    const list = this.revisions.get(ticketId) ?? [];
    return list[list.length - 1] ?? null;
  }
  async revisionBelongsTo(_tx: ScopedTx, ticketId: string, revisionId: string) {
    return (this.revisions.get(ticketId) ?? []).some((r) => r.id === revisionId);
  }
  async decideByLink(_tx: ScopedTx, input: LinkDecisionInput) {
    const rev = (this.revisions.get(input.ticketId) ?? []).find((r) => r.id === input.revisionId)!;
    rev.state = input.decision;
    rev.decision = { decision: input.decision, decidedAt: input.now };
    this.decisions.push(input);
  }
  async customerPhotos(_tx: ScopedTx, ticketId: string) {
    return this.photos.get(ticketId) ?? [];
  }
  async shopLogo() {
    return null;
  }
}
