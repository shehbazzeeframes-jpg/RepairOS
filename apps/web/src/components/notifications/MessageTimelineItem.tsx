'use client';

/* One message on the ticket timeline (spec sprint3 §11.2): channel, address, template, current status. */

import { Badge } from '@astryxdesign/core/Badge';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Text } from '@astryxdesign/core/Text';
import { Timestamp } from '@astryxdesign/core/Timestamp';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ChatBubbleLeftIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockIcon,
  EnvelopeIcon,
  ExclamationCircleIcon,
  ExclamationTriangleIcon,
  InboxArrowDownIcon,
  PaperAirplaneIcon,
} from '@heroicons/react/24/outline';
import { MESSAGING_PATHS, TicketMessage, type MessageChannel } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { messageHeadline, messageStatusChip, sharedNumberText, type StatusChip } from '@/lib/message-display';
import { useSession } from '@/lib/shop-context';
import { AnyBody, apiPath } from '@/lib/sprint3-queries';
import { formatTime } from '@/lib/timezone';
import { WriteButton } from '@/components/billing/BillingBanner';

const CHANNEL_ICON: Record<MessageChannel, typeof EnvelopeIcon> = {
  SMS: ChatBubbleLeftIcon,
  WHATSAPP: ChatBubbleLeftIcon,
  EMAIL: EnvelopeIcon,
};
const CHIP_ICON: Record<StatusChip['icon'], typeof EnvelopeIcon> = {
  clock: ClockIcon,
  spinner: ClockIcon,
  check: CheckIcon,
  'double-check': CheckCircleIcon,
  warning: ExclamationTriangleIcon,
  error: ExclamationCircleIcon,
  send: PaperAirplaneIcon,
  inbox: InboxArrowDownIcon,
};

export function useMessageActions(ticketId: string | null) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ['shop', shop.id, 'tickets'] });
    void client.invalidateQueries({ queryKey: ['shop', shop.id, 'messaging'] });
  };
  const act = useMutation({
    mutationFn: ({ id, action }: { id: string; action: 'retry' | 'markSent' | 'dismiss' }) =>
      apiFetch(apiPath(MESSAGING_PATHS[action], { id }), action === 'dismiss' ? AnyBody : TicketMessage, {
        method: 'POST',
        json: action === 'retry' ? {} : undefined,
      }),
    onSuccess: (_r, v) =>
      showToast({ body: v.action === 'retry' ? 'Sending again' : v.action === 'markSent' ? 'Marked as sent' : 'Dismissed' }),
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
    onSettled: refresh,
  });
  /** Click-to-chat: open wa.me / sms: in a new tab and record SENT_MANUALLY. */
  const openManual = (m: TicketMessage) => {
    if (!m.manualSendUrl) return;
    window.open(m.manualSendUrl, '_blank', 'noopener');
    act.mutate({ id: m.id, action: 'markSent' });
  };
  void ticketId;
  return { act, openManual };
}

export function MessageTimelineItem({
  message: m,
  customerFirstName,
  canAct,
  onSendAnotherWay,
}: {
  message: TicketMessage;
  customerFirstName?: string | null;
  canAct: boolean;
  onSendAnotherWay?: () => void;
}) {
  const { shop } = useSession();
  const { act, openManual } = useMessageActions(m.ticketId);
  const chip = messageStatusChip(m, (iso) => formatTime(iso, shop));
  const shared = sharedNumberText(m);
  const inbound = m.direction === 'INBOUND';
  return (
    <HStack gap={3} vAlign="start" role="listitem">
      <Icon icon={CHANNEL_ICON[m.channel]} size="sm" color="secondary" label={m.channel} />
      <VStack gap={1.5} width="100%">
        <Text weight="medium" wordBreak="break-word">
          {messageHeadline(m, customerFirstName)}
        </Text>
        {inbound ? (
          <Card variant="muted" padding={3}>
            <Text wordBreak="break-word">{m.body ?? ''}</Text>
            {m.hasMedia ? (
              <Text type="supporting" color="secondary">{`Customer sent a photo – view it in ${m.channel === 'WHATSAPP' ? 'WhatsApp' : 'your phone'}`}</Text>
            ) : null}
          </Card>
        ) : null}
        <HStack gap={2} vAlign="center" wrap="wrap">
          {chip.icon === 'spinner' ? <Spinner size="sm" label="Sending" /> : null}
          <Badge variant={chip.tone} icon={<Icon icon={CHIP_ICON[chip.icon]} />} label={chip.label} />
          {m.quietHoursOverride ? <Text type="supporting" color="secondary">Sent in quiet hours</Text> : null}
          <Timestamp value={m.createdAt} format="relative" />
        </HStack>
        {shared ? (
          <Text type="supporting" color="secondary">
            {shared}
          </Text>
        ) : null}
        {!inbound && m.body ? (
          <Collapsible defaultIsOpen={false} trigger={<Text type="supporting">Show message</Text>}>
            <Text type="supporting" wordBreak="break-word">
              {m.subject ? `${m.subject} — ` : ''}
              {m.body}
            </Text>
          </Collapsible>
        ) : null}
        {canAct && m.actions.length > 0 ? (
          <HStack gap={2} wrap="wrap">
            {m.actions.includes('MARK_SENT') && m.manualSendUrl ? (
              <Button
                label={m.channel === 'SMS' ? 'Open SMS app' : 'Open WhatsApp'}
                size="sm"
                variant="primary"
                onClick={() => openManual(m)}
              />
            ) : null}
            {m.actions.includes('RETRY') ? (
              <Button label="Retry" size="sm" isLoading={act.isPending} onClick={() => act.mutate({ id: m.id, action: 'retry' })} />
            ) : null}
            {m.actions.includes('SEND_ANOTHER_WAY') && onSendAnotherWay ? (
              <WriteButton label="Send another way" size="sm" variant="ghost" onClick={onSendAnotherWay} />
            ) : null}
            {m.actions.includes('DISMISS') ? (
              <Button label="Dismiss" size="sm" variant="ghost" onClick={() => act.mutate({ id: m.id, action: 'dismiss' })} />
            ) : null}
          </HStack>
        ) : null}
      </VStack>
    </HStack>
  );
}
