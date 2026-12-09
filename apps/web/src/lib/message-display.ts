/**
 * Message rows on the ticket timeline (spec sprint3 §11.2): one row per message showing its CURRENT
 * status in words (never colour alone). Pure.
 */
import {
  MESSAGE_CHANNEL_LABELS,
  MESSAGE_SKIP_REASON_LABELS,
  blockedReasonText,
  type TicketMessage,
} from '@repairos/contracts';

export type ChipTone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

export interface StatusChip {
  label: string;
  tone: ChipTone;
  icon: 'clock' | 'spinner' | 'check' | 'double-check' | 'warning' | 'error' | 'send' | 'inbox';
}

export function messageStatusChip(m: TicketMessage, time: (iso: string) => string): StatusChip {
  const at = (iso: string | null) => (iso ? ` ${time(iso)}` : '');
  switch (m.status) {
    case 'PLANNED':
      return { label: 'Sending soon', tone: 'neutral', icon: 'clock' };
    case 'SCHEDULED':
      return { label: `Scheduled${at(m.scheduledFor)}`, tone: 'neutral', icon: 'clock' };
    case 'QUEUED':
      return { label: 'Sending', tone: 'info', icon: 'spinner' };
    case 'SENT':
      return { label: `Sent${at(m.sentAt)}`, tone: 'info', icon: 'send' };
    case 'DELIVERED':
      return { label: `Delivered${at(m.deliveredAt)}`, tone: 'success', icon: 'check' };
    case 'READ':
      return { label: `Read${at(m.deliveredAt)}`, tone: 'success', icon: 'double-check' };
    case 'SENT_MANUALLY':
      return { label: `Sent from ${MESSAGE_CHANNEL_LABELS[m.channel]} (delivery unknown)`, tone: 'info', icon: 'send' };
    case 'TO_SEND':
      return { label: 'To send', tone: 'warning', icon: 'warning' };
    case 'SKIPPED':
      return { label: m.skipReason ? MESSAGE_SKIP_REASON_LABELS[m.skipReason] : 'Not sent', tone: 'neutral', icon: 'clock' };
    case 'BLOCKED':
      return {
        label: `Blocked: ${blockedReasonText(m.blockedReasons).replace(/^No way to reach the customer:?\s*/, '') || 'no way to reach the customer'}`,
        tone: 'error',
        icon: 'error',
      };
    case 'FAILED':
    case 'UNDELIVERED':
      return { label: `Failed: ${m.error?.message ?? 'not delivered'}`, tone: 'error', icon: 'error' };
    case 'RECEIVED':
      return { label: `Received${at(m.createdAt)}`, tone: 'info', icon: 'inbox' };
  }
}

/** "WhatsApp to 0300 •••4567 · Ready for pickup" / "Ali replied by SMS". */
export function messageHeadline(m: TicketMessage, customerFirstName?: string | null): string {
  const channel = MESSAGE_CHANNEL_LABELS[m.channel];
  if (m.direction === 'INBOUND') return `${customerFirstName || 'The customer'} replied by ${channel}`;
  return [`${channel} to ${m.toDisplay ?? 'the customer'}`, m.templateName].filter(Boolean).join(' · ');
}

/** "Matched by phone; also used by 1 other customer". */
export function sharedNumberText(m: TicketMessage): string | null {
  if (m.direction !== 'INBOUND' || m.sharedNumberCustomerCount === 0) return null;
  const n = m.sharedNumberCustomerCount;
  return `Matched by phone; also used by ${n} other ${n === 1 ? 'customer' : 'customers'}`;
}
