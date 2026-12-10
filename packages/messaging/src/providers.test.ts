import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listOutbox, OutboxEmailProvider } from '@repairos/email';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeTwilioSignature,
  createMessagingProviders,
  listMessagingOutbox,
  loadMessagingConfig,
  MessagingSendError,
  MetaWhatsAppProvider,
  OutboxMessagingProvider,
  TwilioSmsProvider,
  TwilioWhatsAppProvider,
  type WebhookRequest,
} from './index';

type FetchMock = ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const mockFetch = (status: number, body: unknown): FetchMock => vi.fn(async () => json(status, body));
const call = (f: FetchMock) => f.mock.calls[0] as [string, RequestInit];

const SID = 'AC00000000000000000000000000000000';
const TOKEN = 'test-auth-token';
const HOOK = 'https://api.repairos.test/api/webhooks/twilio';

describe('TwilioSmsProvider', () => {
  const sms = (f: FetchMock, extra: object = {}) =>
    new TwilioSmsProvider({ accountSid: SID, authToken: TOKEN, from: '+15005550006', statusCallbackUrl: HOOK, fetch: f as unknown as typeof fetch, ...extra });

  it('POSTs form-encoded Messages.json with Basic auth, From, Body and StatusCallback', async () => {
    const f = mockFetch(201, { sid: 'SM123', status: 'queued', num_segments: '2' });
    const result = await sms(f).send({ channel: 'sms', to: '+14155550100', body: 'Your iPhone is ready' });
    expect(result).toEqual({ provider: 'twilio-sms', channel: 'sms', providerMessageId: 'SM123', status: 'queued', segments: 2 });
    const [url, init] = call(f);
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    expect(init.method).toBe('POST');
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString('base64')}`);
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({
      To: '+14155550100',
      From: '+15005550006',
      Body: 'Your iPhone is ready',
      StatusCallback: HOOK,
    });
  });

  it('uses MessagingServiceSid instead of From when configured', async () => {
    const f = mockFetch(201, { sid: 'SM1', status: 'accepted' });
    await sms(f, { from: undefined, messagingServiceSid: 'MG123' }).send({ channel: 'sms', to: '+447700900123', body: 'Hi' });
    const params = new URLSearchParams(call(f)[1].body as string);
    expect(params.get('MessagingServiceSid')).toBe('MG123');
    expect(params.has('From')).toBe(false);
  });

  it.each([
    [400, 21211, 'INVALID_RECIPIENT', false],
    [400, 21610, 'RECIPIENT_OPTED_OUT', false],
    [401, 20003, 'AUTH', false],
    [429, 20429, 'RATE_LIMITED', true],
    [503, undefined, 'PROVIDER_UNAVAILABLE', true],
    // Review M2: other 5xx answers are ambiguous (the message may have been accepted): never retried.
    [500, undefined, 'PROVIDER_UNAVAILABLE', false],
    [502, undefined, 'PROVIDER_UNAVAILABLE', false],
    [504, undefined, 'PROVIDER_UNAVAILABLE', false],
  ])('HTTP %i code %s → %s (retryable %s)', async (status, code, expected, retryable) => {
    const f = mockFetch(status, { code, message: 'nope', more_info: 'https://www.twilio.com/docs/errors/x', status });
    const err = (await sms(f).send({ channel: 'sms', to: '+14155550100', body: 'x' }).catch((e: unknown) => e)) as MessagingSendError;
    expect(err).toBeInstanceOf(MessagingSendError);
    expect(err.code).toBe(expected);
    expect(err.retryable).toBe(retryable);
    expect(err.details.httpStatus).toBe(status);
  });

  const fetchError = (code: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

  it.each([
    ['ECONNREFUSED', 'PROVIDER_UNAVAILABLE', true],
    ['ENOTFOUND', 'PROVIDER_UNAVAILABLE', true],
    ['UND_ERR_CONNECT_TIMEOUT', 'PROVIDER_UNAVAILABLE', true],
    ['ECONNRESET', 'INTERRUPTED', false],
    ['UND_ERR_SOCKET', 'INTERRUPTED', false],
    ['UND_ERR_HEADERS_TIMEOUT', 'INTERRUPTED', false],
  ])('review M2: network error %s → %s (retryable %s)', async (code, expected, retryable) => {
    const f = vi.fn(async () => {
      throw fetchError(code);
    });
    const err = (await sms(f as unknown as FetchMock).send({ channel: 'sms', to: '+14155550100', body: 'x' }).catch((e: unknown) => e)) as MessagingSendError;
    expect(err).toMatchObject({ code: expected, retryable });
  });

  it('review M2: our timeout firing after the request was sent is INTERRUPTED, never retried', async () => {
    const f = vi.fn(async (_url: string, init: RequestInit) => {
      await new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
      return json(201, {});
    });
    const err = (await sms(f as unknown as FetchMock, { timeoutMs: 20 }).send({ channel: 'sms', to: '+14155550100', body: 'x' }).catch((e: unknown) => e)) as MessagingSendError;
    expect(err).toMatchObject({ code: 'INTERRUPTED', retryable: false });
    // An error without a cause code is ambiguous too.
    const g = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await sms(g as unknown as FetchMock).send({ channel: 'sms', to: '+14155550100', body: 'x' }).catch((e: unknown) => e)).toMatchObject({ code: 'INTERRUPTED', retryable: false });
  });

  it('bad input never reaches Twilio', async () => {

    const g = mockFetch(201, { sid: 'SM1' });
    await expect(sms(g).send({ channel: 'sms', to: '03001234567', body: 'x' })).rejects.toMatchObject({ code: 'INVALID_RECIPIENT' });
    await expect(sms(g).send({ channel: 'sms', to: '+14155550100', body: '  ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      sms(g).send({ channel: 'sms', to: '+14155550100', template: { name: 't', language: 'en', bodyParams: [] } }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(sms(g).send({ channel: 'whatsapp', to: '+14155550100', body: 'x' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(g).not.toHaveBeenCalled();
  });

  const twilioRequest = (params: Record<string, string>, token = TOKEN): WebhookRequest => {
    const rawBody = new URLSearchParams(params).toString();
    return {
      method: 'POST',
      url: HOOK,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': computeTwilioSignature(token, HOOK, params) },
      rawBody,
    };
  };

  it('verifies and parses a delivery status callback', () => {
    const req = twilioRequest({ AccountSid: SID, MessageSid: 'SM123', MessageStatus: 'undelivered', ErrorCode: '30003', To: '+14155550100', From: '+15005550006' });
    const provider = sms(mockFetch(200, {}));
    expect(provider.verifyWebhook(req)).toBe(true);
    expect(provider.verifyWebhook(twilioRequest({ AccountSid: SID, MessageSid: 'SM1' }, 'forged'))).toBe(false);
    expect(provider.parseWebhook(req)).toEqual([
      { type: 'status', provider: 'twilio-sms', channel: 'sms', providerMessageId: 'SM123', status: 'undelivered', rawStatus: 'undelivered', errorCode: '30003', errorMessage: undefined, to: '+14155550100' },
    ]);
  });

  it('parses an inbound STOP and ignores other accounts and WhatsApp traffic', () => {
    const provider = sms(mockFetch(200, {}));
    const inbound = twilioRequest({ AccountSid: SID, MessageSid: 'SM9', SmsStatus: 'received', From: '+14155550100', To: '+15005550006', Body: ' Stop ', NumMedia: '0' });
    expect(provider.parseWebhook(inbound)).toEqual([
      { type: 'inbound', provider: 'twilio-sms', channel: 'sms', providerMessageId: 'SM9', from: '+14155550100', to: '+15005550006', body: ' Stop ', keyword: 'opt_out', mediaCount: 0, profileName: undefined },
    ]);
    expect(provider.parseWebhook(twilioRequest({ AccountSid: 'ACother', MessageSid: 'SM9', Body: 'hi', From: '+1415' }))).toEqual([]);
    expect(provider.parseWebhook(twilioRequest({ AccountSid: SID, MessageSid: 'SM9', Body: 'hi', From: 'whatsapp:+14155550100' }))).toEqual([]);
  });
});

describe('TwilioWhatsAppProvider', () => {
  const wa = (f: FetchMock) => new TwilioWhatsAppProvider({ accountSid: SID, authToken: TOKEN, from: '+14155238886', fetch: f as unknown as typeof fetch });

  it('sends free text with whatsapp: addresses', async () => {
    const f = mockFetch(201, { sid: 'SM77', status: 'queued' });
    await expect(wa(f).send({ channel: 'whatsapp', to: '+923001234567', body: 'Aap ka phone tayyar hai' })).resolves.toMatchObject({ providerMessageId: 'SM77', channel: 'whatsapp' });
    expect(Object.fromEntries(new URLSearchParams(call(f)[1].body as string))).toEqual({ To: 'whatsapp:+923001234567', From: 'whatsapp:+14155238886', Body: 'Aap ka phone tayyar hai' });
  });

  it('sends templates via ContentSid + ContentVariables, flattening new lines', async () => {
    const f = mockFetch(201, { sid: 'SM78', status: 'queued' });
    await wa(f).send({
      channel: 'whatsapp',
      to: '+923001234567',
      template: { name: 'repair_ready', language: 'en', bodyParams: ['Ali', 'T-1042', 'line1\nline2'], twilioContentSid: 'HX123' },
    });
    const params = new URLSearchParams(call(f)[1].body as string);
    expect(params.get('ContentSid')).toBe('HX123');
    expect(JSON.parse(params.get('ContentVariables') as string)).toEqual({ '1': 'Ali', '2': 'T-1042', '3': 'line1 line2' });
    expect(params.has('Body')).toBe(false);
  });

  it('refuses a template without a Content SID; maps 63016 to OUTSIDE_SESSION_WINDOW', async () => {
    const f = mockFetch(400, { code: 63016, message: 'outside window' });
    await expect(wa(f).send({ channel: 'whatsapp', to: '+923001234567', template: { name: 'x', language: 'en', bodyParams: [] } })).rejects.toMatchObject({ code: 'TEMPLATE_ERROR' });
    expect(f).not.toHaveBeenCalled();
    await expect(wa(f).send({ channel: 'whatsapp', to: '+923001234567', body: 'hi' })).rejects.toMatchObject({ code: 'OUTSIDE_SESSION_WINDOW', retryable: false });
  });

  it('parses WhatsApp inbound with profile name', () => {
    const params = { AccountSid: SID, MessageSid: 'SM5', SmsStatus: 'received', From: 'whatsapp:+923001234567', To: 'whatsapp:+14155238886', Body: 'START', ProfileName: 'Ali', NumMedia: '1' };
    const rawBody = new URLSearchParams(params).toString();
    const events = wa(mockFetch(200, {})).parseWebhook({ method: 'POST', url: HOOK, headers: {}, rawBody });
    expect(events).toEqual([
      { type: 'inbound', provider: 'twilio-whatsapp', channel: 'whatsapp', providerMessageId: 'SM5', from: '+923001234567', to: '+14155238886', body: 'START', keyword: 'opt_in', mediaCount: 1, profileName: 'Ali' },
    ]);
  });
});

describe('MetaWhatsAppProvider', () => {
  const options = { accessToken: 'EAAtest', phoneNumberId: '1234567890', appSecret: 'meta-secret', verifyToken: 'verify-me' };
  const meta = (f: FetchMock) => new MetaWhatsAppProvider({ ...options, fetch: f as unknown as typeof fetch });

  it('sends free text (24 h window) to /{version}/{phone-number-id}/messages with a bearer token', async () => {
    const f = mockFetch(200, { messaging_product: 'whatsapp', contacts: [{ input: '923001234567', wa_id: '923001234567' }], messages: [{ id: 'wamid.ABC' }] });
    const result = await meta(f).send({ channel: 'whatsapp', to: '+923001234567', body: 'Your phone is ready', reference: 'log_1' });
    expect(result).toEqual({ provider: 'meta-whatsapp', channel: 'whatsapp', providerMessageId: 'wamid.ABC', status: 'accepted' });
    const [url, init] = call(f);
    expect(url).toBe('https://graph.facebook.com/v23.0/1234567890/messages');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer EAAtest');
    expect(JSON.parse(init.body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '923001234567',
      type: 'text',
      text: { preview_url: false, body: 'Your phone is ready' },
      biz_opaque_callback_data: 'log_1',
    });
  });

  it('sends a template with header, body and URL-button parameters', async () => {
    const f = mockFetch(200, { messages: [{ id: 'wamid.T', message_status: 'accepted' }] });
    await meta(f).send({
      channel: 'whatsapp',
      to: '+923001234567',
      template: {
        name: 'repair_ready_for_pickup',
        language: 'en',
        headerParams: ['Fix & Go'],
        bodyParams: ['Ali', 'T-1042', 'Rs 4,500'],
        urlButtonParams: [{ index: 0, text: 'tok_abc' }],
      },
    });
    expect(JSON.parse(call(f)[1].body as string)).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '923001234567',
      type: 'template',
      template: {
        name: 'repair_ready_for_pickup',
        language: { code: 'en' },
        components: [
          { type: 'header', parameters: [{ type: 'text', text: 'Fix & Go' }] },
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Ali' },
              { type: 'text', text: 'T-1042' },
              { type: 'text', text: 'Rs 4,500' },
            ],
          },
          { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: 'tok_abc' }] },
        ],
      },
    });
  });

  it.each([
    [400, 131047, 'OUTSIDE_SESSION_WINDOW', false],
    [400, 132001, 'TEMPLATE_ERROR', false],
    [400, 131026, 'INVALID_RECIPIENT', false],
    [401, 190, 'AUTH', false],
    [400, 130429, 'RATE_LIMITED', true],
    [500, 131000, 'PROVIDER_UNAVAILABLE', false], // review M2: a 500 may have sent it
    [503, 131016, 'PROVIDER_UNAVAILABLE', true],
  ])('HTTP %i error %i → %s', async (status, code, expected, retryable) => {
    const f = mockFetch(status, { error: { message: 'Re-engagement message', type: 'OAuthException', code, error_data: { details: 'more than 24 hours' }, fbtrace_id: 'x' } });
    const err = (await meta(f).send({ channel: 'whatsapp', to: '+923001234567', body: 'hi' }).catch((e: unknown) => e)) as MessagingSendError;
    expect(err).toMatchObject({ code: expected, retryable, details: { httpStatus: status, providerCode: String(code) } });
    expect(err.message).toContain('more than 24 hours');
  });

  const webhook = (value: object, phoneNumberId = '1234567890'): WebhookRequest => {
    const rawBody = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA_ID', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '15550783881', phone_number_id: phoneNumberId }, ...value } }] }],
    });
    return { method: 'POST', url: 'https://api.repairos.test/api/webhooks/meta', headers: { 'x-hub-signature-256': 'sha256=' + createHmac('sha256', 'meta-secret').update(rawBody).digest('hex') }, rawBody };
  };

  it('verifies the signature and the subscription handshake', () => {
    const p = meta(mockFetch(200, {}));
    const req = webhook({ statuses: [] });
    expect(p.verifyWebhook(req)).toBe(true);
    expect(p.verifyWebhook({ ...req, rawBody: (req.rawBody as string).replace('15550783881', '15550783882') })).toBe(false);
    expect(p.verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'verify-me', 'hub.challenge': '987' })).toBe('987');
    expect(p.verifySubscription({ 'hub.mode': 'subscribe', 'hub.verify_token': 'nope', 'hub.challenge': '987' })).toBeNull();
  });

  it('parses statuses (with errors) and inbound text, button and interactive replies', () => {
    const p = meta(mockFetch(200, {}));
    const events = p.parseWebhook(
      webhook({
        contacts: [{ profile: { name: 'Ali Khan' }, wa_id: '923001234567' }],
        statuses: [
          { id: 'wamid.A', status: 'delivered', timestamp: '1765280000', recipient_id: '923001234567' },
          { id: 'wamid.B', status: 'failed', timestamp: '1765280001', recipient_id: '923001234567', errors: [{ code: 131047, title: 'Re-engagement message' }] },
        ],
        messages: [
          { from: '923001234567', id: 'wamid.IN1', timestamp: '1765280002', type: 'text', text: { body: 'STOP' } },
          { from: '923001234567', id: 'wamid.IN2', timestamp: '1765280003', type: 'button', button: { text: 'Approve', payload: 'approve' } },
          { from: '923001234567', id: 'wamid.IN3', timestamp: '1765280004', type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'b1', title: 'Call me' } } },
          { from: '923001234567', id: 'wamid.IN4', timestamp: '1765280005', type: 'image', image: { id: 'media1', caption: 'crack' } },
        ],
      }),
    );
    expect(events).toHaveLength(6);
    expect(events[0]).toEqual({ type: 'status', provider: 'meta-whatsapp', channel: 'whatsapp', providerMessageId: 'wamid.A', status: 'delivered', rawStatus: 'delivered', to: '+923001234567', occurredAt: new Date(1765280000 * 1000) });
    expect(events[1]).toMatchObject({ status: 'failed', errorCode: '131047', errorMessage: 'Re-engagement message' });
    expect(events[2]).toMatchObject({ type: 'inbound', from: '+923001234567', to: '+15550783881', body: 'STOP', keyword: 'opt_out', profileName: 'Ali Khan', mediaCount: 0 });
    expect(events[3]).toMatchObject({ body: 'Approve', keyword: null });
    expect(events[4]).toMatchObject({ body: 'Call me' });
    expect(events[5]).toMatchObject({ body: 'crack', mediaCount: 1 });
  });

  it('skips other phone numbers, other objects and malformed bodies', () => {
    const p = meta(mockFetch(200, {}));
    expect(p.parseWebhook(webhook({ statuses: [{ id: 'w', status: 'sent' }] }, '999'))).toEqual([]);
    expect(p.parseWebhook({ method: 'POST', url: 'x', headers: {}, rawBody: '{"object":"page"}' })).toEqual([]);
    expect(p.parseWebhook({ method: 'POST', url: 'x', headers: {}, rawBody: 'not json' })).toEqual([]);
  });
});

describe('OutboxMessagingProvider', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('writes files the email outbox page can list, with a channel field', async () => {
    dir = await mkdtemp(join(tmpdir(), 'msg-outbox-'));
    await new OutboxEmailProvider(dir, 'x@y.z').send({ to: 'a@b.c', subject: 'Invite', html: '<p>x</p>', text: 'x' });
    await new Promise((r) => setTimeout(r, 5));
    const sms = new OutboxMessagingProvider('sms', dir);
    const r1 = await sms.send({ channel: 'sms', to: '+14155550100', body: 'Ready <b>now</b> €' });
    expect(r1).toMatchObject({ provider: 'outbox', channel: 'sms', status: 'sent', segments: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const wa = new OutboxMessagingProvider('whatsapp', dir);
    await wa.send({ channel: 'whatsapp', to: '+923001234567', template: { name: 'repair_ready', language: 'en', bodyParams: ['Ali', 'T-7'] } });

    const stored = JSON.parse(await readFile(join(dir, `${r1.providerMessageId}.json`), 'utf8'));
    expect(stored).toMatchObject({ channel: 'sms', to: '+14155550100', subject: 'SMS to +14155550100', text: 'Ready <b>now</b> €', segments: 1 });
    expect(stored.html).toContain('Ready &lt;b&gt;now&lt;/b&gt;');

    // The existing /dev/outbox API (email package) still lists everything, newest first.
    const emailView = await listOutbox(dir);
    expect(emailView.map((i) => i.subject)).toEqual(['WhatsApp template "repair_ready" (en) to +923001234567', 'SMS to +14155550100', 'Invite']);

    const all = await listMessagingOutbox(dir);
    expect(all.map((i) => i.channel)).toEqual(['whatsapp', 'sms', 'email']);
    expect((await listMessagingOutbox(dir, { channel: 'sms' })).map((i) => i.id)).toEqual([r1.providerMessageId]);
    expect(all[0]!.text).toBe('Template: repair_ready (en)\n{{1}} = Ali\n{{2}} = T-7');
    expect(await listMessagingOutbox(join(dir, 'missing'))).toEqual([]);
  });

  it('never verifies webhooks; simulates inbound replies', () => {
    const p = new OutboxMessagingProvider('sms', '/nonexistent');
    expect(p.verifyWebhook()).toBe(false);
    expect(p.simulateInbound('+14155550100', 'stop')).toMatchObject({ type: 'inbound', keyword: 'opt_out' });
  });
});

describe('messaging config', () => {
  const prodTwilio = {
    NODE_ENV: 'production',
    MESSAGING_SMS_PROVIDER: 'twilio',
    MESSAGING_WHATSAPP_PROVIDER: 'none',
    TWILIO_ACCOUNT_SID: SID,
    TWILIO_AUTH_TOKEN: TOKEN,
    TWILIO_SMS_FROM: '+15005550006',
    TWILIO_STATUS_CALLBACK_URL: HOOK,
  };

  it('dev/test default every channel to the outbox in the email outbox folder', () => {
    const c = loadMessagingConfig({ NODE_ENV: 'development', EMAIL_OUTBOX_DIR: '/tmp/ob' });
    expect(c).toMatchObject({ sms: 'outbox', whatsapp: 'outbox', outboxDir: '/tmp/ob', twilio: null, meta: null });
    const p = createMessagingProviders(c);
    expect([p.sms?.name, p.whatsapp?.name]).toEqual(['outbox', 'outbox']);
    expect(loadMessagingConfig({ NODE_ENV: 'test' }).outboxDir).toMatch(/\.outbox$/);
    expect(loadMessagingConfig({ NODE_ENV: 'test', MESSAGING_OUTBOX_DIR: '/x', EMAIL_OUTBOX_DIR: '/y' }).outboxDir).toBe('/x');
  });

  it('production requires an explicit choice per channel and refuses the outbox', () => {
    expect(() => loadMessagingConfig({ NODE_ENV: 'production' })).toThrow(/MESSAGING_SMS_PROVIDER/);
    expect(() => loadMessagingConfig({ NODE_ENV: 'production', MESSAGING_SMS_PROVIDER: 'none' })).toThrow(/MESSAGING_WHATSAPP_PROVIDER/);
    expect(() => loadMessagingConfig({ NODE_ENV: 'production', MESSAGING_SMS_PROVIDER: 'outbox', MESSAGING_WHATSAPP_PROVIDER: 'none' })).toThrow(/only allowed in development/);
    expect(() => loadMessagingConfig({ NODE_ENV: 'staging', MESSAGING_SMS_PROVIDER: 'none', MESSAGING_WHATSAPP_PROVIDER: 'none' })).not.toThrow();
    expect(() => loadMessagingConfig({ NODE_ENV: 'production', MESSAGING_SMS_PROVIDER: 'sns', MESSAGING_WHATSAPP_PROVIDER: 'none' })).toThrow(/must be one of/);
    expect(() => loadMessagingConfig({})).toThrow(/NODE_ENV/);
  });

  it('production refuses to start without the keys of the configured providers', () => {
    expect(loadMessagingConfig(prodTwilio).twilio).toMatchObject({ accountSid: SID, smsFrom: '+15005550006' });
    expect(() => loadMessagingConfig({ ...prodTwilio, TWILIO_AUTH_TOKEN: '' })).toThrow(/TWILIO_AUTH_TOKEN/);
    expect(() => loadMessagingConfig({ ...prodTwilio, TWILIO_SMS_FROM: '' })).toThrow(/TWILIO_SMS_FROM or TWILIO_MESSAGING_SERVICE_SID/);
    expect(() => loadMessagingConfig({ ...prodTwilio, TWILIO_STATUS_CALLBACK_URL: '' })).toThrow(/TWILIO_STATUS_CALLBACK_URL/);
    expect(() => loadMessagingConfig({ ...prodTwilio, MESSAGING_WHATSAPP_PROVIDER: 'twilio' })).toThrow(/TWILIO_WHATSAPP_FROM/);
    expect(() => loadMessagingConfig({ ...prodTwilio, MESSAGING_WHATSAPP_PROVIDER: 'meta' })).toThrow(
      /META_WHATSAPP_ACCESS_TOKEN, META_WHATSAPP_PHONE_NUMBER_ID, META_WHATSAPP_APP_SECRET, META_WHATSAPP_VERIFY_TOKEN/,
    );
  });

  it('a vendor chosen in development also needs its keys', () => {
    expect(() => loadMessagingConfig({ NODE_ENV: 'development', MESSAGING_WHATSAPP_PROVIDER: 'meta' })).toThrow(/META_WHATSAPP_ACCESS_TOKEN/);
  });

  it('builds the configured adapters', () => {
    const c = loadMessagingConfig({
      ...prodTwilio,
      MESSAGING_WHATSAPP_PROVIDER: 'meta',
      META_WHATSAPP_ACCESS_TOKEN: 't',
      META_WHATSAPP_PHONE_NUMBER_ID: '1',
      META_WHATSAPP_APP_SECRET: 's',
      META_WHATSAPP_VERIFY_TOKEN: 'v',
    });
    expect(c.meta?.apiVersion).toBe('v23.0');
    const p = createMessagingProviders(c);
    expect([p.sms?.name, p.whatsapp?.name]).toEqual(['twilio-sms', 'meta-whatsapp']);
    expect(createMessagingProviders({ ...c, sms: 'none' }).sms).toBeNull();
  });
});
