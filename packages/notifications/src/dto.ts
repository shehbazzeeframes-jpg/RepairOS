import {
  type ChannelExclusionReason,
  type CountryCode,
  FAILED_MESSAGE_STATUSES,
  formatPhone,
  maskAddress,
  type MessageChannel,
  type MessageDirection,
  type MessageSkipReason,
  type MessageStatus,
  type MessageTrigger,
  smsAppUrl,
  type TicketMessage,
  type UserRef,
  whatsappClickToChatUrl,
} from '@repairos/contracts';
import type { ScopedTx } from '@repairos/db';
import { FIXED_TEMPLATE_NAMES } from './defaults';

export const ERASED = '[erased]';

export interface MessageDtoRow {
  id: string;
  ticketId: string | null;
  customerId: string | null;
  direction: string;
  channel: string;
  trigger: string | null;
  delivery: string;
  templateKey: string | null;
  customBody: string | null;
  to: string | null;
  from: string | null;
  body: string | null;
  subject: string | null;
  segments: number | null;
  encoding: string | null;
  status: string;
  skipReason: string | null;
  blockedReasons: unknown;
  scheduledFor: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
  fallbackOfMessageId: string | null;
  quietHoursOverride: boolean;
  overQuota: boolean;
  hasMedia: boolean;
  sharedNumberCount: number;
  sentByUserId: string | null;
  createdAt: Date;
  sentAt: Date | null;
  deliveredAt: Date | null;
  failedAt: Date | null;
}

export interface DtoContext {
  country: CountryCode;
  /** Status id → name, for template names ("Ready for pickup"). */
  statusNames: Map<string, string>;
  users: Map<string, UserRef>;
  /** Viewer may act (tickets.edit). */
  canAct: boolean;
  /** O/M views of unmatched messages see the sender unmasked. */
  unmaskFrom?: boolean;
}

function display(addr: string | null, country: CountryCode, unmasked = false): string | null {
  if (!addr) return null;
  if (addr === ERASED) return ERASED;
  const pretty = addr.includes('@') ? addr : formatPhone(addr, country);
  return unmasked ? pretty : maskAddress(pretty);
}

export function templateName(row: Pick<MessageDtoRow, 'templateKey' | 'customBody' | 'trigger' | 'direction'>, statusNames: Map<string, string>): string | null {
  if (row.direction === 'INBOUND') return null;
  if (row.trigger === 'KEYWORD_REPLY') return 'Help reply';
  if (row.customBody && row.trigger === 'MANUAL') return 'Custom message';
  if (!row.templateKey) return null;
  if (row.templateKey.startsWith('status:')) return statusNames.get(row.templateKey.slice(7)) ?? 'Status update';
  return FIXED_TEMPLATE_NAMES[row.templateKey as keyof typeof FIXED_TEMPLATE_NAMES] ?? null;
}

export function toTicketMessage(row: MessageDtoRow, ctx: DtoContext): TicketMessage {
  const status = row.status as MessageStatus;
  const erased = row.body === ERASED;
  const manualUrl =
    status === 'TO_SEND' && row.to && row.body && !erased
      ? row.channel === 'WHATSAPP'
        ? whatsappClickToChatUrl(row.to, row.body)
        : row.channel === 'SMS'
          ? smsAppUrl(row.to, row.body)
          : null
      : null;
  const actions: TicketMessage['actions'] = [];
  if (ctx.canAct && row.direction === 'OUTBOUND' && !erased) {
    if (FAILED_MESSAGE_STATUSES.includes(status)) actions.push('RETRY', 'SEND_ANOTHER_WAY');
    if (status === 'TO_SEND') actions.push('MARK_SENT', 'DISMISS');
  }
  const blocked = Array.isArray(row.blockedReasons) ? (row.blockedReasons as { channel: MessageChannel; reason: ChannelExclusionReason }[]) : [];
  return {
    id: row.id,
    ticketId: row.ticketId,
    customerId: row.customerId,
    direction: row.direction as MessageDirection,
    channel: row.channel as MessageChannel,
    trigger: (row.trigger as MessageTrigger | null) ?? null,
    templateKey: row.templateKey,
    templateName: templateName(row, ctx.statusNames),
    toDisplay: display(row.to, ctx.country),
    fromDisplay: display(row.from, ctx.country, ctx.unmaskFrom),
    body: row.body,
    subject: row.subject,
    segments: row.segments,
    encoding: (row.encoding as 'GSM7' | 'UCS2' | null) ?? null,
    status,
    skipReason: (row.skipReason as MessageSkipReason | null) ?? null,
    blockedReasons: status === 'BLOCKED' ? blocked : [],
    scheduledFor: row.scheduledFor?.toISOString() ?? null,
    error: row.errorMessage ? { code: row.errorCode, message: row.errorMessage } : null,
    fallbackOfMessageId: row.fallbackOfMessageId,
    quietHoursOverride: row.quietHoursOverride,
    overQuota: row.overQuota,
    manualSendUrl: manualUrl,
    hasMedia: row.hasMedia,
    sharedNumberCustomerCount: row.sharedNumberCount,
    sentBy: row.sentByUserId ? (ctx.users.get(row.sentByUserId) ?? null) : null,
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
    deliveredAt: row.deliveredAt?.toISOString() ?? null,
    failedAt: row.failedAt?.toISOString() ?? null,
    actions,
  };
}

/** Status names of the shop (for template names). */
export async function statusNames(tx: ScopedTx): Promise<Map<string, string>> {
  const rows = await tx.ticketStatus.findMany({ select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}
