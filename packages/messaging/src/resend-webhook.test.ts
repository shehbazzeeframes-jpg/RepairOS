import { describe, expect, it } from 'vitest';
import { computeSvixSignature, detectChannelKeyword, detectOptKeyword, parseResendEvent, verifySvixRequest } from './index';

const SECRET = `whsec_${Buffer.from('test-secret-for-svix-0123456789').toString('base64')}`;
const body = JSON.stringify({ type: 'email.delivered', created_at: '2026-12-09T10:00:00.000Z', data: { email_id: 're_123' } });
const now = new Date('2026-12-09T10:00:30Z');
const ts = String(Math.floor(now.getTime() / 1000));
const headers = (sig: string, t = ts) => ({ 'svix-id': 'msg_1', 'svix-timestamp': t, 'svix-signature': sig });

describe('verifySvixRequest', () => {
  it('accepts a valid signature (any of several v1 entries)', () => {
    const sig = computeSvixSignature(SECRET, 'msg_1', ts, body);
    expect(verifySvixRequest(SECRET, { headers: headers(`v1,bogus ${sig}`), rawBody: body }, now)).toEqual({ ok: true, id: 'msg_1', timestamp: Number(ts) });
  });
  it('rejects a tampered body, a wrong secret and missing headers', () => {
    const sig = computeSvixSignature(SECRET, 'msg_1', ts, body);
    expect(verifySvixRequest(SECRET, { headers: headers(sig), rawBody: `${body} ` }, now)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(verifySvixRequest(`whsec_${Buffer.from('other').toString('base64')}`, { headers: headers(sig), rawBody: body }, now)).toMatchObject({ ok: false });
    expect(verifySvixRequest(SECRET, { headers: {}, rawBody: body }, now)).toEqual({ ok: false, reason: 'missing_headers' });
  });
  it('rejects a correctly signed but old timestamp (replay, > 5 minutes)', () => {
    const old = String(Number(ts) - 301);
    const sig = computeSvixSignature(SECRET, 'msg_1', old, body);
    expect(verifySvixRequest(SECRET, { headers: headers(sig, old), rawBody: body }, now)).toEqual({ ok: false, reason: 'stale' });
  });
});

describe('parseResendEvent', () => {
  it('maps delivered / bounced / complained and ignores unknown bodies', () => {
    expect(parseResendEvent(body)).toMatchObject({ kind: 'delivered', emailId: 're_123' });
    expect(parseResendEvent(JSON.stringify({ type: 'email.bounced', data: { email_id: 'x', bounce: { type: 'Permanent' } } }))).toMatchObject({
      kind: 'bounced',
      detail: 'Email bounced (Permanent)',
    });
    expect(parseResendEvent(JSON.stringify({ type: 'email.complained', data: { email_id: 'x' } }))?.kind).toBe('complained');
    expect(parseResendEvent('not json')).toBeNull();
    expect(parseResendEvent(JSON.stringify({ type: 'email.sent', data: {} }))).toBeNull();
  });
});

describe('keywords (Sprint 3 OP1 set)', () => {
  it('SMS: OPTOUT/REVOKE opt out, YES opts in, INFO is help', () => {
    expect(detectOptKeyword('optout')).toBe('opt_out');
    expect(detectOptKeyword('Revoke')).toBe('opt_out');
    expect(detectOptKeyword('yes')).toBe('opt_in');
    expect(detectOptKeyword('info')).toBe('help');
  });
  it('WhatsApp: only STOP/UNSUBSCRIBE opt out and START/UNSTOP opt in; "yes" and HELP are plain replies', () => {
    expect(detectChannelKeyword('whatsapp', 'stop')).toBe('opt_out');
    expect(detectChannelKeyword('whatsapp', 'Unsubscribe')).toBe('opt_out');
    expect(detectChannelKeyword('whatsapp', 'cancel')).toBeNull();
    expect(detectChannelKeyword('whatsapp', 'yes')).toBeNull();
    expect(detectChannelKeyword('whatsapp', 'help')).toBeNull();
    expect(detectChannelKeyword('whatsapp', 'start')).toBe('opt_in');
    expect(detectChannelKeyword('sms', 'cancel')).toBe('opt_out');
  });
});
