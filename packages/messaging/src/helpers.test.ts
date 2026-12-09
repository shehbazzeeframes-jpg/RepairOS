import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  computeTwilioSignature,
  countSmsSegments,
  detectOptKeyword,
  handleMetaVerification,
  isGsm7,
  isStatusProgression,
  isWithinCustomerServiceWindow,
  renderTemplate,
  templateVariables,
  toGsmFriendly,
  validateMetaSignature,
  validateTemplate,
  validateTwilioSignature,
} from './index';

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

describe('SMS segments', () => {
  it('GSM-7: 160 septets fit one SMS, 161 need two (153 per part)', () => {
    expect(countSmsSegments('')).toMatchObject({ segments: 0, encoding: 'GSM-7' });
    expect(countSmsSegments('a'.repeat(160))).toMatchObject({ encoding: 'GSM-7', segments: 1, units: 160, remainingInSegment: 0 });
    expect(countSmsSegments('a'.repeat(161))).toMatchObject({ segments: 2, perSegment: 153, remainingInSegment: 145 });
    expect(countSmsSegments('a'.repeat(306))).toMatchObject({ segments: 2, remainingInSegment: 0 });
    expect(countSmsSegments('a'.repeat(307))).toMatchObject({ segments: 3 });
    expect(countSmsSegments('a'.repeat(459))).toMatchObject({ segments: 3 });
    expect(countSmsSegments('a'.repeat(460))).toMatchObject({ segments: 4 });
  });

  it('GSM-7 basic table characters (£ é Ä Ñ ¿ § Δ newline) cost one septet', () => {
    const text = 'Your repair costs £45. Ça va? Δ ÄÖÑÜ §¿ é\n@';
    expect(isGsm7(text)).toBe(true);
    expect(countSmsSegments(text)).toMatchObject({ encoding: 'GSM-7', units: Array.from(text).length });
  });

  it('extended table characters (€ [ ] { } ^ ~ | \\ form feed) cost two septets', () => {
    for (const ch of ['€', '[', ']', '{', '}', '^', '~', '|', '\\', '\f']) {
      expect(countSmsSegments(ch)).toMatchObject({ encoding: 'GSM-7', units: 2 });
    }
    expect(countSmsSegments('€'.repeat(80))).toMatchObject({ segments: 1, units: 160 });
    expect(countSmsSegments('€'.repeat(81))).toMatchObject({ segments: 2, units: 162 });
  });

  it('an escape pair is never split across parts', () => {
    // 152 'a' + '€' (2 septets) = 154 > 153 → the € moves to part 2.
    const info = countSmsSegments('a'.repeat(152) + '€' + 'a'.repeat(10));
    expect(info.units).toBe(164);
    expect(info.segments).toBe(2);
    expect(info.remainingInSegment).toBe(153 - 12);
    // 306 septets fit two full parts, but the € cannot straddle them, so it takes three.
    expect(countSmsSegments('a'.repeat(152) + '€' + 'a'.repeat(152)).segments).toBe(3);
  });

  it('UCS-2: 70 / 67 code units; any non-GSM character switches the whole message', () => {
    expect(countSmsSegments('a'.repeat(69) + 'ç')).toMatchObject({ encoding: 'UCS-2', segments: 1, units: 70, nonGsmCharacters: ['ç'] });
    expect(countSmsSegments('a'.repeat(70) + 'ç')).toMatchObject({ encoding: 'UCS-2', segments: 2, perSegment: 67 });
    expect(countSmsSegments('x'.repeat(134)).segments).toBe(1); // still GSM-7
    expect(countSmsSegments('آپ کا فون تیار ہے'.repeat(4)).encoding).toBe('UCS-2');
    const urdu = 'ب'.repeat(134);
    expect(countSmsSegments(urdu)).toMatchObject({ segments: 2, units: 134, remainingInSegment: 0 });
    expect(countSmsSegments(urdu + 'ب').segments).toBe(3);
  });

  it('UCS-2: emoji are surrogate pairs (2 units) and are never split', () => {
    expect(countSmsSegments('😀')).toMatchObject({ encoding: 'UCS-2', units: 2, characters: 1 });
    expect(countSmsSegments('😀'.repeat(35))).toMatchObject({ segments: 1, units: 70 });
    // 66 units + emoji (2) > 67 → emoji starts part 2
    const info = countSmsSegments('ب'.repeat(66) + '😀' + 'ب'.repeat(10));
    expect(info).toMatchObject({ units: 78, segments: 2, remainingInSegment: 67 - 12 });
  });

  it('curly quotes force UCS-2 and toGsmFriendly fixes them', () => {
    const text = `It${cp(0x2019)}s ready ${cp(0x2014)} see you soon${cp(0x2026)}`;
    expect(countSmsSegments(text).encoding).toBe('UCS-2');
    expect(toGsmFriendly(text)).toBe("It's ready - see you soon...");
    expect(countSmsSegments(toGsmFriendly(text)).encoding).toBe('GSM-7');
    expect(toGsmFriendly('آپ')).toBe('آپ');
  });
});

describe('opt-out / opt-in keywords', () => {
  it.each([
    ['STOP', 'opt_out'],
    ['stop', 'opt_out'],
    ['  Stop \n', 'opt_out'],
    ['S T O P', 'opt_out'],
    ['STOP.', 'opt_out'],
    ['stop all', 'opt_out'],
    ['STOPALL', 'opt_out'],
    ['Unsubscribe', 'opt_out'],
    ['cancel', 'opt_out'],
    ['END', 'opt_out'],
    ['quit!', 'opt_out'],
    ['start', 'opt_in'],
    ['Unstop', 'opt_in'],
    ['help', 'help'],
    ['HELP?', 'help'],
  ])('%j → %s', (body, expected) => {
    expect(detectOptKeyword(body)).toBe(expected);
  });

  it('ignores zero-width and no-break spaces', () => {
    expect(detectOptKeyword(`${cp(0x200b)}STOP${cp(0xa0)}`)).toBe('opt_out');
    expect(detectOptKeyword(`ＳＴＯＰ`)).toBe('opt_out'); // full-width letters (NFKC)
  });

  it.each(['please stop texting me', "don't stop", 'stopp', 'ok thanks', '', 'STOP ME NOW', 'restart'])('%j is not a keyword', (body) => {
    expect(detectOptKeyword(body)).toBeNull();
  });
  it('null/undefined', () => {
    expect(detectOptKeyword(null)).toBeNull();
    expect(detectOptKeyword(undefined)).toBeNull();
  });
});

describe('template renderer', () => {
  const allowed = ['customerFirstName', 'ticketNumber', 'shopName', 'statusUrl'];

  it('substitutes allowed variables, with or without inner spaces; SMS escapes nothing', () => {
    const r = renderTemplate('Hi {{customerFirstName}}, ticket {{ ticketNumber }} at {{shopName}} is ready.', { customerFirstName: 'Sam <b>', ticketNumber: 1042, shopName: 'Fix & Go' }, { escape: 'none', allowed });
    expect(r).toEqual({ text: 'Hi Sam <b>, ticket 1042 at Fix & Go is ready.', missing: [], unknown: [] });
  });

  it('email mode HTML-escapes values, not the template', () => {
    const r = renderTemplate('<p>Hi {{customerFirstName}}</p>', { customerFirstName: '<script>alert(1)</script>"' }, { escape: 'html', allowed });
    expect(r.text).toBe('<p>Hi &lt;script&gt;alert(1)&lt;/script&gt;&quot;</p>');
  });

  it('reports missing variables and renders them empty', () => {
    const r = renderTemplate('Hi {{customerFirstName}}, {{ticketNumber}} {{statusUrl}}', { customerFirstName: null, ticketNumber: '' }, { escape: 'none', allowed });
    expect(r.text).toBe('Hi ,  ');
    expect(r.missing).toEqual(['customerFirstName', 'ticketNumber', 'statusUrl']);
  });

  it('never renders unknown variables, even when a value is supplied', () => {
    const values = { passcode: '1234', customerFirstName: 'Sam' } as Record<string, string>;
    const r = renderTemplate('Hi {{customerFirstName}} {{passcode}} {{constructor}} {{__proto__}} {{toString}}', values, { escape: 'none', allowed });
    expect(r.text).toBe('Hi Sam    ');
    expect(r.unknown).toEqual(['passcode', 'constructor', '__proto__', 'toString']);
    expect(r.text).not.toContain('1234');
  });

  it('does not resolve prototype properties even when allowed', () => {
    const r = renderTemplate('{{constructor}}{{toString}}', {}, { escape: 'none', allowed: ['constructor', 'toString'] });
    expect(r.text).toBe('');
    expect(r.missing).toEqual(['constructor', 'toString']);
  });

  it('drops invalid placeholders, keeps single braces and does not re-expand values', () => {
    const r = renderTemplate('[{{ 1bad }}][{{a.b}}][{{ 1 + 1 }}] {single} {{shopName}}', { shopName: '{{customerFirstName}}', customerFirstName: 'X' }, { escape: 'none', allowed });
    expect(r.text).toBe('[][][] {single} {{customerFirstName}}');
    expect(r.unknown).toEqual(['1bad', 'a.b', '1 + 1']);
  });

  it('lists and validates variables', () => {
    expect(templateVariables('{{a}} {{b}} {{a}}')).toEqual(['a', 'b']);
    expect(validateTemplate('{{shopName}} {{secret}}', allowed)).toEqual({ unknown: ['secret'] });
  });
});

describe('Twilio X-Twilio-Signature', () => {
  // Example from Twilio's "Webhooks security" documentation.
  const url = 'https://mycompany.com/myapp.php?foo=1&bar=2';
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+12349013030', Digits: '1234', From: '+12349013030', To: '+18005551212' };
  const rawBody = new URLSearchParams(params).toString();
  const documented = '0/KCTR6DLpKmkAf8muzZqo1nDgQ=';

  it('matches the documented example', () => {
    expect(computeTwilioSignature('12345', url, params)).toBe(documented);
    expect(validateTwilioSignature({ authToken: '12345', signature: documented, url, rawBody })).toBe(true);
  });

  it('rejects a wrong token, a tampered body, a different URL or a missing header', () => {
    expect(validateTwilioSignature({ authToken: 'nope', signature: documented, url, rawBody })).toBe(false);
    expect(validateTwilioSignature({ authToken: '12345', signature: documented, url, rawBody: rawBody.replace('1234', '9999') })).toBe(false);
    expect(validateTwilioSignature({ authToken: '12345', signature: documented, url: url + '&x=1', rawBody })).toBe(false);
    expect(validateTwilioSignature({ authToken: '12345', signature: undefined, url, rawBody })).toBe(false);
    expect(validateTwilioSignature({ authToken: '12345', signature: documented, url, rawBody, contentType: 'application/json' })).toBe(false);
  });

  it('accepts the URL with or without the default port', () => {
    const withPort = 'https://mycompany.com:443/myapp.php?foo=1&bar=2';
    expect(validateTwilioSignature({ authToken: '12345', signature: documented, url: withPort, rawBody })).toBe(true);
    const sigWithPort = computeTwilioSignature('12345', withPort, params);
    expect(validateTwilioSignature({ authToken: '12345', signature: sigWithPort, url, rawBody })).toBe(true);
  });

  it('sorts repeated parameters', () => {
    const body = 'B=2&A=z&A=y';
    const sig = createHmac('sha1', 'tok').update('https://x.test/hookAyAzB2').digest('base64');
    expect(validateTwilioSignature({ authToken: 'tok', signature: sig, url: 'https://x.test/hook', rawBody: body })).toBe(true);
  });

  it('JSON bodies: signs the URL only and checks bodySHA256', () => {
    const body = '{"property": "value", "boolean": true}';
    // Hash from Twilio's SDK test fixtures.
    const hashed = `${url}&bodySHA256=0a1ff7634d9ab3b95db5c9a2dfe9416e41502b283a80c7cf19632632f96e6620`;
    const sig = computeTwilioSignature('12345', hashed);
    expect(validateTwilioSignature({ authToken: '12345', signature: sig, url: hashed, rawBody: body, contentType: 'application/json' })).toBe(true);
    expect(validateTwilioSignature({ authToken: '12345', signature: sig, url: hashed, rawBody: body + ' ', contentType: 'application/json' })).toBe(false);
  });
});

describe('Meta X-Hub-Signature-256 and verify handshake', () => {
  const secret = 'app-secret';
  const body = '{"object":"whatsapp_business_account","entry":[{"id":"1","changes":[]}]}';
  const header = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

  it('validates the HMAC-SHA256 of the raw body', () => {
    expect(validateMetaSignature(secret, body, header)).toBe(true);
    expect(validateMetaSignature(secret, Buffer.from(body), header)).toBe(true);
    expect(validateMetaSignature(secret, body, header.toUpperCase().replace('SHA256=', 'sha256='))).toBe(true);
  });

  it('rejects a re-serialised body, wrong secret, wrong prefix or missing header', () => {
    expect(validateMetaSignature(secret, JSON.stringify(JSON.parse(body), null, 1), header)).toBe(false);
    expect(validateMetaSignature('other', body, header)).toBe(false);
    expect(validateMetaSignature(secret, body, header.replace('sha256=', 'sha1='))).toBe(false);
    expect(validateMetaSignature(secret, body, undefined)).toBe(false);
    expect(validateMetaSignature('', body, header)).toBe(false);
  });

  it('echoes the challenge only for mode=subscribe and the right token', () => {
    const q = (o: Record<string, string>) => new URLSearchParams(o);
    expect(handleMetaVerification(q({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '1158201444' }), 'tok')).toBe('1158201444');
    expect(handleMetaVerification({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '42' }, 'tok')).toBe('42');
    expect(handleMetaVerification(q({ 'hub.mode': 'subscribe', 'hub.verify_token': 'bad', 'hub.challenge': '1' }), 'tok')).toBeNull();
    expect(handleMetaVerification(q({ 'hub.mode': 'unsubscribe', 'hub.verify_token': 'tok', 'hub.challenge': '1' }), 'tok')).toBeNull();
    expect(handleMetaVerification(q({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok' }), 'tok')).toBeNull();
    expect(handleMetaVerification(q({ 'hub.mode': 'subscribe', 'hub.verify_token': 'tok', 'hub.challenge': '<script>' }), 'tok')).toBeNull();
    expect(handleMetaVerification(q({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' }), '')).toBeNull();
  });
});

describe('status and window helpers', () => {
  it('ignores out-of-order status callbacks', () => {
    expect(isStatusProgression('sent', 'delivered')).toBe(true);
    expect(isStatusProgression('delivered', 'sent')).toBe(false);
    expect(isStatusProgression('delivered', 'read')).toBe(true);
    expect(isStatusProgression('queued', 'failed')).toBe(true);
  });

  it('24 h customer-service window with a safety margin', () => {
    const now = new Date('2026-12-09T12:00:00Z');
    expect(isWithinCustomerServiceWindow(null, now)).toBe(false);
    expect(isWithinCustomerServiceWindow(new Date('2026-12-09T11:00:00Z'), now)).toBe(true);
    expect(isWithinCustomerServiceWindow(new Date('2026-12-08T12:10:00Z'), now)).toBe(true);
    expect(isWithinCustomerServiceWindow(new Date('2026-12-08T12:03:00Z'), now)).toBe(false);
    expect(isWithinCustomerServiceWindow(new Date('2026-12-08T11:00:00Z'), now)).toBe(false);
  });
});
