import {
  type CountryCode,
  DEFAULT_EMAIL_SUBJECT,
  DEFAULT_QUIET_END,
  DEFAULT_QUIET_START,
  DEFAULT_SMS_OVERFLOW_SEGMENTS,
  DEFAULT_TEMPLATE_BODIES,
  defaultWhatsappMode,
  GENERIC_STATUS_TEMPLATE,
  type MessageChannel,
  type WhatsappLibraryTemplate,
} from '@repairos/contracts';

/** Messaging settings for a new shop (§6.12): PK WhatsApp click-to-chat (+ email, no SMS, B21); US/UK WhatsApp off. */
export function defaultMessagingSettings(country: CountryCode) {
  return {
    autoUpdatesEnabled: true,
    quietHoursEnabled: true,
    quietStart: DEFAULT_QUIET_START,
    quietEnd: DEFAULT_QUIET_END,
    smsOverflowAllowance: DEFAULT_SMS_OVERFLOW_SEGMENTS,
    whatsappMode: defaultWhatsappMode(country),
  };
}

export interface StatusInfo {
  id: string;
  name: string;
  systemRole: string | null;
}

type DefaultKind = keyof typeof DEFAULT_TEMPLATE_BODIES | 'generic';

/** Which seeded text a status gets: by system role, then by the seeded default names; custom statuses → generic. */
export function defaultKindForStatus(s: Pick<StatusInfo, 'name' | 'systemRole'>): DefaultKind {
  if (s.systemRole === 'INITIAL') return 'received';
  switch (s.name.trim().toLowerCase()) {
    case 'awaiting approval':
      return 'awaitingApproval';
    case 'ready for pickup':
      return 'readyForPickup';
    case 'unrepairable':
      return 'unrepairable';
    default:
      return 'generic';
  }
}

const LIBRARY_BY_KIND: Record<DefaultKind, WhatsappLibraryTemplate> = {
  received: 'repair_received',
  awaitingApproval: 'repair_status_update',
  readyForPickup: 'repair_ready_for_pickup',
  unrepairable: 'repair_unrepairable',
  quote_ready: 'repair_quote_ready',
  general_update: 'repair_general_update',
  generic: 'repair_status_update',
};

/** UK: the default Received SMS carries the opt-out line (OP1.4); US gets it appended on the first SMS (B29). */
const UK_STOP_LINE = ' Reply STOP to opt out.';
const EMAIL_SIGN_OFF = '\n\nThanks,\n{{shop.name}} · {{shop.phone}}';

export interface DefaultTemplate {
  subject: string | null;
  body: string;
  whatsappTemplateName: WhatsappLibraryTemplate | null;
}

/**
 * Seeded default text (plain, friendly, English) per template key × channel × country (§6.5.2).
 * `status` is required for `status:{id}` keys.
 */
export function defaultTemplate(key: string, channel: MessageChannel, country: CountryCode, status?: Pick<StatusInfo, 'name' | 'systemRole'>): DefaultTemplate {
  const kind: DefaultKind = key === 'quote_ready' ? 'quote_ready' : key === 'general_update' ? 'general_update' : status ? defaultKindForStatus(status) : 'generic';
  let body: string = kind === 'generic' ? GENERIC_STATUS_TEMPLATE : DEFAULT_TEMPLATE_BODIES[kind];
  if (channel === 'SMS' && country === 'GB' && kind === 'received') body += UK_STOP_LINE;
  if (channel === 'EMAIL') body += EMAIL_SIGN_OFF;
  return {
    subject: channel === 'EMAIL' ? (kind === 'quote_ready' ? '{{shop.name}}: your quote for {{device.name}} ({{ticket.number}})' : DEFAULT_EMAIL_SUBJECT) : null,
    body,
    whatsappTemplateName: channel === 'WHATSAPP' ? LIBRARY_BY_KIND[kind] : null,
  };
}

export const TEMPLATE_CHANNELS: readonly MessageChannel[] = ['SMS', 'WHATSAPP', 'EMAIL'];
export const FIXED_TEMPLATE_KEYS = ['quote_ready', 'general_update'] as const;
export const FIXED_TEMPLATE_NAMES: Record<(typeof FIXED_TEMPLATE_KEYS)[number], string> = { quote_ready: 'Quote ready', general_update: 'General update' };
