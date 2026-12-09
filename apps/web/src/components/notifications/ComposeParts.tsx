'use client';

/*
 * Pieces shared by Send quote (§3.8) and Send update (§11.1): the "Send by" radio list from the
 * API's channel pick (allowed channels, excluded ones disabled with their reason), the rendered
 * preview with its SMS counts (R10), the quiet-hours notice and the quota notices.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Card } from '@astryxdesign/core/Card';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import {
  MESSAGE_CHANNEL_LABELS,
  type ComposeContext,
  type MessageChannel,
  type TemplatePreview,
} from '@repairos/contracts';
import { SmsSegmentIndicator } from '@/components/ui/SmsSegmentIndicator';
import { useSession } from '@/lib/shop-context';
import { formatTime } from '@/lib/timezone';

export function channelLabel(channel: MessageChannel, delivery: 'AUTOMATIC' | 'MANUAL' | null): string {
  if (channel === 'WHATSAPP' && delivery === 'MANUAL') return 'WhatsApp (opens WhatsApp on this device)';
  return MESSAGE_CHANNEL_LABELS[channel];
}

export function ChannelRadios({
  compose,
  value,
  onChange,
  withCopyLink,
}: {
  compose: ComposeContext;
  value: string;
  onChange: (v: string) => void;
  withCopyLink?: boolean;
}) {
  return (
    <RadioList label="Send by" value={value} onChange={onChange}>
      {compose.channels.map((c) => (
        <RadioListItem
          key={c.channel}
          value={c.channel}
          label={channelLabel(c.channel, c.delivery)}
          description={[c.address, c.isPreferred ? 'customer’s preferred channel' : null, c.overQuota ? 'over this month’s allowance' : null]
            .filter(Boolean)
            .join(' · ')}
        />
      ))}
      {compose.excluded.map((e) => (
        <RadioListItem
          key={`x-${e.channel}`}
          value={`x-${e.channel}`}
          label={MESSAGE_CHANNEL_LABELS[e.channel]}
          description={e.reasonText}
          isDisabled
        />
      ))}
      {withCopyLink ? (
        <RadioListItem value="COPY" label="Copy link only" description="Share it yourself, by phone or in person" />
      ) : null}
    </RadioList>
  );
}

export function MessagePreview({ preview, isLoading }: { preview: TemplatePreview | null; isLoading?: boolean }) {
  return (
    <Card variant="muted" padding={4}>
      <VStack gap={2} aria-busy={isLoading || undefined}>
        <Text type="supporting" color="secondary">
          Message preview
        </Text>
        {preview?.subject ? <Text weight="medium">{preview.subject}</Text> : null}
        <Text wordBreak="break-word">{preview ? (preview.whatsappApprovedText ?? preview.text) : isLoading ? 'Preparing…' : '—'}</Text>
        {preview?.stopNoticeAppended ? (
          <Text type="supporting" color="secondary">
            “Reply STOP to opt out.” is added to a customer’s first SMS.
          </Text>
        ) : null}
      </VStack>
    </Card>
  );
}

export function SmsCountFor({ preview, compose }: { preview: TemplatePreview | null; compose: ComposeContext }) {
  if (!preview?.sms) return null;
  const s = preview.sms;
  return (
    <SmsSegmentIndicator
      characters={s.characters}
      segments={s.segments}
      encoding={s.encoding}
      unicodeCharacters={(s.unicodeCharacters ?? []).map((u) => u.char)}
      allowance={{ remaining: compose.smsQuota.remaining, total: compose.smsQuota.remaining }}
    />
  );
}

export function QuotaNotice({ compose, channel }: { compose: ComposeContext; channel: string }) {
  if (channel !== 'SMS') return null;
  const q = compose.smsQuota;
  if (q.level === 'ALLOWANCE_USED_UP')
    return (
      <Banner
        status="warning"
        title="Over this month’s SMS allowance"
        description={`Manual SMS use the extra allowance: ${q.overflowRemaining} left. They stop when it runs out.`}
      />
    );
  if (q.level === 'WARNING')
    return <Banner status="warning" title="You’ve used 80% of this month’s SMS." description={`${q.remaining} left.`} />;
  return null;
}

/** Quiet hours (§6.8): SMS and API WhatsApp wait for the morning unless staff send now (logged). */
export function QuietHoursNotice({
  compose,
  channel,
  delivery,
  sendAt,
  onSendAtChange,
}: {
  compose: ComposeContext;
  channel: string;
  delivery: 'AUTOMATIC' | 'MANUAL' | null;
  sendAt: 'now' | 'quiet_end';
  onSendAtChange: (v: 'now' | 'quiet_end') => void;
}) {
  const { shop } = useSession();
  if (!compose.quietHours.active || channel === 'EMAIL' || channel === 'COPY' || delivery === 'MANUAL') return null;
  const end = compose.quietHours.endsAt ? formatTime(compose.quietHours.endsAt, shop) : 'the morning';
  const now = formatTime(new Date().toISOString(), shop);
  return (
    <Banner
      status="warning"
      title={`It’s ${now} – quiet hours. We’ll send it at ${end}.`}
      description={
        <RadioList label="When" isLabelHidden value={sendAt} onChange={(v) => onSendAtChange(v as 'now' | 'quiet_end')}>
          <RadioListItem value="quiet_end" label={`Send at ${end}`} />
          <RadioListItem value="now" label="Send now anyway" description="Recorded as sent in quiet hours" />
        </RadioList>
      }
    />
  );
}

/**
 * Click-to-chat: open a tab synchronously (popup blockers allow it inside the click), then point it
 * at the wa.me / sms: link once the API has planned the message.
 */
export function openPendingTab(): Window | null {
  try {
    return window.open('about:blank', '_blank');
  } catch {
    return null;
  }
}

export function sendLabel(channel: string, delivery: 'AUTOMATIC' | 'MANUAL' | null, scheduled: boolean, end: string | null): string {
  if (channel === 'COPY') return 'Copy link';
  if (delivery === 'MANUAL') return channel === 'SMS' ? 'Open SMS app' : 'Open WhatsApp';
  if (scheduled && channel !== 'EMAIL') return `Schedule for ${end ?? 'the morning'}`;
  return channel === 'EMAIL' ? 'Send email' : channel === 'WHATSAPP' ? 'Send WhatsApp' : 'Send SMS';
}
