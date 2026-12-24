/**
 * Words for ticket timeline rows (spec §7.4). `before`/`after` in `fields_changed` are raw stored
 * values (estimate as Money, due as { dueAt, dueHasTime }, checklist results, issue labels); this
 * formats them for people. Unknown shapes fall back to plain text, never a crash.
 */
import { InvoiceEmailedData, PaymentRecordedData } from '@repairos/contracts';
import {
  ACCESSORY_LABELS,
  AccessoryCode,
  CANCEL_REASON_LABELS,
  CHECKLIST_ITEMS_BY_DEVICE_TYPE,
  CHECKLIST_RESULT_LABELS,
  ChecklistResult,
  CurrencyCode,
  ATTACHMENT_DELETE_REASON_LABELS,
  PRINT_DOCUMENT_LABELS,
  SIGNATURE_CONTEXT_LABELS,
  TICKET_PRIORITY_LABELS,
  TicketPriority,
  type Money,
  type TicketTimelineItem,
} from '@repairos/contracts';
import { formatMoney } from './format';
import { formatDateTime, formatLongDate, type ShopClock } from './timezone';

export const FIELD_LABELS: Record<string, string> = {
  issues: 'issues',
  description: 'description',
  checklist: 'checklist',
  conditionNotes: 'condition notes',
  accessories: 'accessories',
  accessoriesOther: 'other accessories',
  estimate: 'estimate',
  due: 'due',
  priority: 'priority',
};

/** Item label by key; the first device type that has it wins (phones first). */
const CHECKLIST_LABEL = new Map<string, string>();
for (const item of Object.values(CHECKLIST_ITEMS_BY_DEVICE_TYPE).flat()) {
  if (!CHECKLIST_LABEL.has(item.key)) CHECKLIST_LABEL.set(item.key, item.label);
}

export function fieldLabel(field: string): string {
  if (field.startsWith('checklist.')) {
    const key = field.slice('checklist.'.length);
    return CHECKLIST_LABEL.get(key) ?? key;
  }
  return FIELD_LABELS[field] ?? field;
}

export function formatFieldValue(
  field: string,
  value: unknown,
  shop: ShopClock & { locale: string },
): string {
  if (value === null || value === undefined || value === '') return 'none';
  if (field === 'estimate' && typeof value === 'object' && value !== null) {
    const m = value as { amountMinor?: unknown; currency?: unknown };
    const currency = CurrencyCode.safeParse(m.currency);
    if (typeof m.amountMinor === 'number' && currency.success) {
      return formatMoney(m.amountMinor, { currency: currency.data, locale: shop.locale });
    }
  }
  if (field === 'due' && typeof value === 'object' && value !== null) {
    const d = value as { dueAt?: unknown; dueHasTime?: unknown };
    if (typeof d.dueAt === 'string') {
      return d.dueHasTime ? formatDateTime(d.dueAt, shop) : formatLongDate(d.dueAt, shop);
    }
  }
  if (field === 'priority') {
    const p = TicketPriority.safeParse(value);
    if (p.success) return TICKET_PRIORITY_LABELS[p.data];
  }
  if (field.startsWith('checklist.')) {
    const r = ChecklistResult.safeParse(value);
    if (r.success) return CHECKLIST_RESULT_LABELS[r.data];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return 'none';
    return value
      .map((v) => {
        const a = AccessoryCode.safeParse(v);
        return field === 'accessories' && a.success ? ACCESSORY_LABELS[a.data] : String(v);
      })
      .join(', ');
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * The contract's reserved event types use `z.literal(type)` with the whole union, so a plain
 * `switch (item.type)` does not narrow; this picks the variant for a known type.
 */
export type TimelineItemOf<K extends TicketTimelineItem['type']> = Extract<
  TicketTimelineItem,
  { type: K }
>;
export function asItem<K extends TicketTimelineItem['type']>(
  item: TicketTimelineItem,
  type: K,
): TimelineItemOf<K> | null {
  return item.type === type ? (item as TimelineItemOf<K>) : null;
}

const ITEM_FIELD_LABELS: Record<string, string> = {
  quantity: 'quantity',
  description: 'description',
  unitPriceMinor: 'price',
  discountMinor: 'discount',
  totalMinor: 'total',
  warrantyDays: 'warranty',
};

function money(m: Money, shop: { locale: string }): string {
  return formatMoney(m.amountMinor, { currency: m.currency, locale: shop.locale });
}

/** Plain sentence for every non-note, non-status item (status rows render badges). */
export function timelineSentence(
  item: TicketTimelineItem,
  shop: ShopClock & { locale: string },
): string {
  const actor = item.actor?.name ?? 'RepairOS';
  switch (item.type) {
    case 'created': {
      const it = item as TimelineItemOf<'created'>;
      return it.data.warrantyOf
        ? `Checked in by ${actor} as a warranty ticket for ${it.data.warrantyOf.numberLabel}`
        : `Checked in by ${actor}`;
    }
    case 'status_changed': {
      const it = item as TimelineItemOf<'status_changed'>;
      return `${actor} changed status from ${it.data.from.name} to ${it.data.to.name}`;
    }
    case 'assigned': {
      const it = item as TimelineItemOf<'assigned'>;
      if (it.data.to) return `${actor} assigned it to ${it.data.to.name}`;
      return it.data.from
        ? `${actor} unassigned it (was ${it.data.from.name})`
        : `${actor} unassigned it`;
    }
    case 'fields_changed': {
      const it = item as TimelineItemOf<'fields_changed'>;
      return `${actor} edited ${it.data.changes
        .map(
          (c) =>
            `${fieldLabel(c.field)}: ${formatFieldValue(c.field, c.before, shop)} → ${formatFieldValue(c.field, c.after, shop)}`,
        )
        .join('; ')}`;
    }
    case 'device_changed': {
      const it = item as TimelineItemOf<'device_changed'>;
      return `${actor} changed the device: ${it.data.from.label} → ${it.data.to.label}`;
    }
    case 'customer_changed': {
      const it = item as TimelineItemOf<'customer_changed'>;
      return `${actor} changed the customer: ${it.data.from.displayName} → ${it.data.to.displayName}`;
    }
    case 'note_added':
      return `${actor} added a note`;
    case 'note_edited':
      return `${actor} edited a note`;
    case 'cancelled': {
      const it = item as TimelineItemOf<'cancelled'>;
      return `${actor} cancelled it: ${CANCEL_REASON_LABELS[it.data.reason]}${it.data.note ? ` — ${it.data.note}` : ''}`;
    }
    case 'reopened': {
      const it = item as TimelineItemOf<'reopened'>;
      return `${actor} reopened it to ${it.data.to.name}: ${it.data.reason}`;
    }
    case 'warranty_linked': {
      const it = item as TimelineItemOf<'warranty_linked'>;
      return it.data.role === 'warranty'
        ? `Warranty ticket ${it.data.ticket.numberLabel} opened`
        : `Linked to ${it.data.ticket.numberLabel}`;
    }
    case 'passcode_deleted':
      return 'Passcode deleted on close';
    // ---- Sprint 3
    case 'item_added': {
      const it = item as TimelineItemOf<'item_added'>;
      const qty = it.data.quantity > 1 ? ` × ${it.data.quantity}` : '';
      return `${actor} added ${it.data.isCustom ? 'a custom line ' : ''}${it.data.description}${qty} (${money(it.data.total, shop)})`;
    }
    case 'item_changed': {
      const it = item as TimelineItemOf<'item_changed'>;
      const fields = it.data.changes.map((c) => ITEM_FIELD_LABELS[c.field] ?? c.field).join(', ');
      return `${actor} changed ${it.data.description}: ${fields}${it.data.reason ? ` (${it.data.reason.toLowerCase().replace(/_/g, ' ')})` : ''}`;
    }
    case 'item_removed': {
      const it = item as TimelineItemOf<'item_removed'>;
      const extra = it.data.removedIncludedCount ? ` and ${it.data.removedIncludedCount} included ${it.data.removedIncludedCount === 1 ? 'part' : 'parts'}` : '';
      return `${actor} removed ${it.data.description}${extra}`;
    }
    case 'approval_requested': {
      const it = item as TimelineItemOf<'approval_requested'>;
      const via = it.data.sentVia === 'COPIED' ? 'copied the approval link' : it.data.sentVia === 'NONE' ? 'created' : `sent by ${it.data.channel ? it.data.channel.toLowerCase().replace('whatsapp', 'WhatsApp').replace('sms', 'SMS') : it.data.sentVia.toLowerCase()}`;
      return `Quote Q${it.data.revisionNumber} (${money(it.data.total, shop)}) ${via}`;
    }
    case 'approval_decided': {
      const it = item as TimelineItemOf<'approval_decided'>;
      const who = item.actor ? actor : 'The customer';
      const how = it.data.channel === 'LINK' ? 'on the status page' : it.data.channel === 'PHONE' ? 'by phone' : 'in person';
      const verb = it.data.decision === 'APPROVED' ? 'approved' : 'declined';
      return `${who} ${item.actor ? `recorded that the customer ${verb}` : verb} Q${it.data.revisionNumber} ${how}${it.data.reason ? `: ${it.data.reason}` : ''}`;
    }
    case 'attachment_added': {
      const it = item as TimelineItemOf<'attachment_added'>;
      return `${actor} added ${it.data.count === 1 ? 'a photo' : `${it.data.count} photos`}`;
    }
    case 'attachment_deleted': {
      const it = item as TimelineItemOf<'attachment_deleted'>;
      return `${it.data.kind === 'SIGNATURE' ? 'Signature' : 'Photo'} deleted by ${actor} (${ATTACHMENT_DELETE_REASON_LABELS[it.data.reason]})`;
    }
    case 'attachment_visibility_changed': {
      const it = item as TimelineItemOf<'attachment_visibility_changed'>;
      return it.data.to === 'CUSTOMER' ? `${actor} showed a photo to the customer` : `${actor} hid a photo from the customer`;
    }
    case 'signature_captured': {
      const it = item as TimelineItemOf<'signature_captured'>;
      return `${SIGNATURE_CONTEXT_LABELS[it.data.context]} signature${it.data.signerName ? ` by ${it.data.signerName}` : ''}${it.data.termsVersionNumber ? ` (terms v${it.data.termsVersionNumber})` : ''}`;
    }
    case 'printed': {
      const it = item as TimelineItemOf<'printed'>;
      const doc = PRINT_DOCUMENT_LABELS[it.data.document].toLowerCase();
      return it.data.copy > 1 ? `${actor} reprinted the ${doc} (copy ${it.data.copy})` : `${actor} printed the ${doc}`;
    }
    case 'public_link_shared':
      return `${actor} shared the status link`;
    case 'public_link_revoked': {
      const it = item as TimelineItemOf<'public_link_revoked'>;
      return it.data.reason === 'customer_erased' ? 'Status link revoked (customer erased)' : `${actor} reset the status link`;
    }
    case 'payment_recorded': {
      // Sprint 5 (§8.8). `methods` are stripped for technicians by the API, so the tender part drops out.
      // Old (reserved) rows carry no data: say nothing rather than crash.
      const parsed = PaymentRecordedData.safeParse(item.data);
      if (!parsed.success) return 'Activity';
      const d = parsed.data;
      const amt = money({ amountMinor: d.amountMinor, currency: d.currency }, shop);
      const how = d.methods.length ? d.methods.join(' + ') : '';
      const inv = d.invoice?.numberDisplay ?? '';
      switch (d.action) {
        case 'deposit':
          return `${actor} took a deposit · ${amt}${how ? ` ${how.toLowerCase()}` : ''}`;
        case 'checkout':
          return `Paid ${amt}${inv ? ` · ${inv}` : ''}${how ? ` (${how})` : ''}`;
        case 'payment':
          return `Paid ${amt}${inv ? ` on ${inv}` : ''}${d.balanceDueMinor !== null ? ` · balance ${money({ amountMinor: d.balanceDueMinor, currency: d.currency }, shop)}` : ''}`;
        case 'refund':
          return `Refunded ${amt}${d.creditNote ? ` · ${d.creditNote.numberDisplay}` : ''}`;
        case 'void':
          return `Sale ${inv} voided${d.collectionUndone ? ' · collection undone' : ''}`;
        case 'deposit_refund':
          return `Deposit ${amt} refunded`;
        case 'collected_unpaid':
          return `${actor} marked it collected · ${d.balanceDueMinor !== null ? money({ amountMinor: d.balanceDueMinor, currency: d.currency }, shop) : amt} unpaid${inv ? ` on ${inv}` : ''}`;
      }
      return 'Payment';
    }
    case 'invoice_emailed': {
      const parsed = InvoiceEmailedData.safeParse(item.data);
      if (!parsed.success) return 'Activity';
      const d = parsed.data;
      return `Receipt ${d.numberDisplay ?? ''} emailed to ${d.toMasked}`.replace('  ', ' ');
    }
    case 'message_sent':
      return `${actor} sent a message`;
    case 'message_received':
      return 'The customer replied';
    default:
      return 'Activity';
  }
}
