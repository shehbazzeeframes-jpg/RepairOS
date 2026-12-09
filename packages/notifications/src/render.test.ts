import { describe, expect, it } from 'vitest';
import { defaultMessagingSettings, defaultTemplate } from './defaults';
import { hoursToday, formatMoney, formatShopDate } from './context';
import { renderText, smsCount, validateTemplateText } from './render';

describe('validateTemplateText', () => {
  it('accepts known variables with optional spaces', () => {
    expect(validateTemplateText('Hi {{customer.firstName}}, {{ ticket.number }} is ready', 'status:x')).toBeNull();
  });
  it('reports unknown variables and unbalanced braces with the position', () => {
    expect(validateTemplateText('Hi {{customer.name}}', 'status:x')).toEqual({ position: 3, reason: 'UNKNOWN_VARIABLE', variable: 'customer.name' });
    expect(validateTemplateText('Hi {{customer.firstName', 'status:x')).toEqual({ position: 3, reason: 'UNBALANCED_BRACES' });
    expect(validateTemplateText('Hi }} there', 'status:x')).toEqual({ position: 3, reason: 'UNBALANCED_BRACES' });
    expect(validateTemplateText('{{a {{shop.name}}', 'status:x')).toMatchObject({ reason: 'UNBALANCED_BRACES', position: 0 });
  });
  it('allows links.approval only in quote_ready', () => {
    expect(validateTemplateText('{{links.approval}}', 'quote_ready')).toBeNull();
    expect(validateTemplateText('{{links.approval}}', 'general_update')).toMatchObject({ reason: 'NOT_ALLOWED_HERE' });
  });
});

describe('renderText', () => {
  it('fills values, uses fallbacks and never leaks template syntax', () => {
    expect(renderText('Hi {{customer.firstName}}, your {{device.name}} is {{status.name}}.', { 'status.name': 'Ready', 'device.name': 'iPhone 13' })).toBe(
      'Hi there, your iPhone 13 is Ready.',
    );
    expect(renderText('Today: {{shop.hoursToday}}', {})).toBe('Today: closed today');
  });
  it('escapes values for email html', () => {
    expect(renderText('{{customer.firstName}}', { 'customer.firstName': '<b>Al</b>' }, 'html')).toBe('&lt;b&gt;Al&lt;/b&gt;');
  });
});

describe('smsCount (contract SmsCount from @repairos/messaging counts)', () => {
  it('maps GSM-7 / UCS-2 to GSM7 / UCS2 and counts segments', () => {
    expect(smsCount('a'.repeat(160))).toMatchObject({ encoding: 'GSM7', segments: 1, perSegment: 160, overWarning: false, overMax: false });
    expect(smsCount('a'.repeat(161))).toMatchObject({ encoding: 'GSM7', segments: 2, perSegment: 153 });
    expect(smsCount('€'.repeat(81))).toMatchObject({ encoding: 'GSM7', segments: 2 }); // extended chars count 2
    expect(smsCount('a'.repeat(70) + '’')).toMatchObject({ encoding: 'UCS2', segments: 2, perSegment: 67 });
    expect(smsCount('a'.repeat(153 * 4 + 1))).toMatchObject({ segments: 5, overWarning: true, overMax: true });
  });
  it('lists the characters forcing Unicode with a plain replacement for look-alikes', () => {
    const c = smsCount('It’s ready 😀');
    expect(c.unicodeCharacters).toEqual([
      { char: '’', index: 2, replacement: "'" },
      { char: '😀', index: 11, replacement: null },
    ]);
  });
});

describe('defaults per country', () => {
  it('PK: WhatsApp click-to-chat; US/UK: WhatsApp off', () => {
    expect(defaultMessagingSettings('PK').whatsappMode).toBe('CLICK_TO_CHAT');
    expect(defaultMessagingSettings('US').whatsappMode).toBe('OFF');
    expect(defaultMessagingSettings('GB')).toMatchObject({ whatsappMode: 'OFF', quietStart: '21:00', quietEnd: '08:00', smsOverflowAllowance: 50 });
  });
  it('seeds friendly texts per status with the variables; UK Received SMS carries the STOP line', () => {
    const received = { name: 'Received', systemRole: 'INITIAL' };
    expect(defaultTemplate('status:a', 'SMS', 'US', received).body).toBe(
      'Hi {{customer.firstName}}, {{shop.name}} has received your {{device.name}} (ticket {{ticket.number}}). Track it: {{links.status}}',
    );
    expect(defaultTemplate('status:a', 'SMS', 'GB', received).body.endsWith('Reply STOP to opt out.')).toBe(true);
    expect(defaultTemplate('status:b', 'SMS', 'GB', { name: 'Ready for pickup', systemRole: null }).body).toContain('ready for pickup');
    expect(defaultTemplate('status:c', 'WHATSAPP', 'PK', { name: 'Waiting on courier', systemRole: null })).toMatchObject({
      whatsappTemplateName: 'repair_status_update',
    });
    const email = defaultTemplate('quote_ready', 'EMAIL', 'PK');
    expect(email.subject).toContain('quote');
    expect(email.body).toContain('{{links.approval}}');
    for (const t of [received, { name: 'Unrepairable', systemRole: null }]) {
      for (const ch of ['SMS', 'WHATSAPP', 'EMAIL'] as const) expect(validateTemplateText(defaultTemplate('status:z', ch, 'GB', t).body, 'status:z')).toBeNull();
    }
  });
});

describe('formatting', () => {
  it('money per currency (PKR whole rupees) and dates per country', () => {
    expect(formatMoney(14153, 'USD', 'en-US')).toBe('$141.53');
    expect(formatMoney(480000, 'PKR', 'en-PK')).toMatch(/4,800/);
    const d = new Date('2026-12-12T15:00:00Z');
    expect(formatShopDate(d, { country: 'US', timezone: 'America/New_York' })).toBe('12/12/2026');
    expect(formatShopDate(d, { country: 'GB', timezone: 'Europe/London' })).toBe('12/12/2026');
    expect(formatShopDate(new Date('2026-12-03T10:00:00Z'), { country: 'US', timezone: 'America/New_York' })).toBe('12/03/2026');
    expect(formatShopDate(new Date('2026-12-03T10:00:00Z'), { country: 'GB', timezone: 'Europe/London' })).toBe('03/12/2026');
  });
  it("today's hours in the shop timezone", () => {
    const hours = [{ weekday: 3, isOpen: true, opensAt: '09:00', closesAt: '18:00' }];
    expect(hoursToday({ hours, timezone: 'Europe/London' }, new Date('2026-12-09T12:00:00Z'))).toBe('9:00–18:00'); // Wednesday
    expect(hoursToday({ hours, timezone: 'Europe/London' }, new Date('2026-12-10T12:00:00Z'))).toBe('closed today');
  });
});
