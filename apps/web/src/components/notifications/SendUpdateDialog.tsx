'use client';

/*
 * Send update (spec sprint3 §11.1, NT2): template or custom text, channel from the API's pick
 * (excluded ones disabled with why), rendered preview with SMS counts (R10), quiet hours, quota,
 * WhatsApp 24-hour window, click-to-chat.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Selector } from '@astryxdesign/core/Selector';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  CUSTOM_MESSAGE_MAX_CHARS,
  MESSAGING_PATHS,
  PUBLIC_PATHS,
  PublicLinkResponse,
  TemplatePreview,
  TicketMessage,
  type SendTicketMessageInput,
  type TicketDetail,
} from '@repairos/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useSession } from '@/lib/shop-context';
import { apiPath, useCompose } from '@/lib/sprint3-queries';
import { formatTime } from '@/lib/timezone';
import { useDebounced } from '@/lib/use-debounced';
import {
  ChannelRadios,
  MessagePreview,
  QuietHoursNotice,
  QuotaNotice,
  SmsCountFor,
  openPendingTab,
  sendLabel,
} from './ComposeParts';
import { WriteButton } from '@/components/billing/BillingBanner';

const CUSTOM = '__custom';

export function SendUpdateDialog({
  ticket,
  onClose,
  initialChannel,
}: {
  ticket: TicketDetail;
  onClose: () => void;
  initialChannel?: string | null;
}) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const [templateKey, setTemplateKey] = useState<string | null>(null);
  const [channel, setChannel] = useState<string | null>(initialChannel ?? null);
  const [custom, setCustom] = useState('');
  const [sendAt, setSendAt] = useState<'now' | 'quiet_end'>('quiet_end');
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const isCustom = templateKey === CUSTOM;
  const compose = useCompose(ticket.id, isCustom ? null : templateKey, channel);
  const c = compose.data;
  const key = templateKey ?? c?.templates[0]?.key ?? null;
  const effective = channel ?? c?.defaultChannel ?? null;
  const pick = c?.channels.find((x) => x.channel === effective) ?? null;
  const delivery = pick?.delivery ?? null;
  const debounced = useDebounced(custom, 300);
  const customPreview = useQuery({
    queryKey: ['shop', shop.id, 'messaging', 'preview', ticket.id, effective, debounced],
    queryFn: () =>
      apiFetch(MESSAGING_PATHS.templatePreview, TemplatePreview, {
        method: 'POST',
        json: { body: debounced, channel: effective, ticketId: ticket.id },
      }),
    enabled: isCustom && !!effective && debounced.trim().length > 0,
  });
  const preview = isCustom ? (customPreview.data ?? null) : (c?.preview ?? null);
  const first = ticket.customer.displayName.split(' ')[0];
  const windowClosed = !!c?.excluded.some((e) => e.reasonCode === 'OUTSIDE_WHATSAPP_WINDOW');
  const scheduled = !!c?.quietHours.active && sendAt === 'quiet_end' && delivery !== 'MANUAL' && effective !== 'EMAIL';
  const customError = isCustom && !custom.trim() ? 'Write a message' : undefined;

  const send = useMutation({
    mutationFn: async () => {
      const pending = delivery === 'MANUAL' ? openPendingTab() : null;
      const body: SendTicketMessageInput = {
        ...(isCustom ? { customBody: custom.trim() } : { templateKey: key! }),
        ...(effective ? { channel: effective as 'SMS' | 'WHATSAPP' | 'EMAIL' } : {}),
        sendAt,
      };
      try {
        const m = await apiFetch(apiPath(MESSAGING_PATHS.ticketMessages, { id: ticket.id }), TicketMessage, { method: 'POST', json: body });
        if (pending) {
          if (m.manualSendUrl) {
            pending.location.href = m.manualSendUrl;
            await apiFetch(apiPath(MESSAGING_PATHS.markSent, { id: m.id }), TicketMessage, { method: 'POST' }).catch(() => undefined);
          } else pending.close();
        }
        return m;
      } catch (e) {
        pending?.close();
        throw e;
      }
    },
    onSuccess: (m) => {
      void client.invalidateQueries({ queryKey: ['shop', shop.id, 'tickets'] });
      showToast({
        body:
          delivery === 'MANUAL'
            ? `Marked as sent from ${effective === 'SMS' ? 'the SMS app' : 'WhatsApp'}`
            : m.status === 'SCHEDULED' && m.scheduledFor
              ? `Update scheduled for ${formatTime(m.scheduledFor, shop)}`
              : 'Update sent',
      });
      onClose();
    },
    onError: (e) => setError(errorMessage(e, { channel: effective ?? '' })),
  });

  const copyLink = useMutation({
    mutationFn: () => apiFetch(apiPath(PUBLIC_PATHS.copyLink, { id: ticket.id }), PublicLinkResponse, { method: 'POST' }),
    onSuccess: async (r) => {
      await navigator.clipboard?.writeText(r.url).catch(() => undefined);
      showToast({ body: 'Status link copied' });
    },
  });
  const phone = ticket.customer.phones.find((p) => p.isPrimary) ?? ticket.customer.phones[0];

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={600}>
      <DialogHeader title="Send update" onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Send update"
        onSubmit={(e) => {
          e.preventDefault();
          setTried(true);
          if (customError || !effective) return;
          setError(null);
          send.mutate();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            (e.currentTarget as HTMLFormElement).requestSubmit();
          }
        }}
      >
        <VStack gap={4} padding={6}>
          {compose.isPending ? (
            <VStack gap={3} aria-busy="true" aria-label="Loading">
              <Skeleton height={40} />
              <Skeleton height={120} index={1} />
            </VStack>
          ) : compose.isError || !c ? (
            <Banner status="error" title="Couldn't prepare the update." description={errorMessage(compose.error)} />
          ) : (
            <>
              {error ? (
                <Banner status="error" title="Not sent" description={error} endContent={<Button label="Retry" size="sm" type="submit" />} />
              ) : null}
              <Selector
                label="Message"
                value={templateKey ?? key ?? ''}
                onChange={(v) => setTemplateKey(v ?? null)}
                options={[
                  ...c.templates.map((t, i) => ({ value: t.key, label: i === 0 && t.key.startsWith('status:') ? `${t.name} (current status)` : t.name })),
                  { value: CUSTOM, label: 'Custom message' },
                ]}
              />
              {isCustom ? (
                <TextArea
                  label="Your message"
                  placeholder="Write your message…"
                  rows={4}
                  maxLength={CUSTOM_MESSAGE_MAX_CHARS}
                  value={custom}
                  onChange={setCustom}
                  status={tried && customError ? { type: 'error', message: customError } : undefined}
                />
              ) : null}
              {c.channels.length === 0 ? (
                <Banner
                  status="warning"
                  title={`No way to reach ${first}: ${c.excluded.map((e) => e.reasonText.toLowerCase()).join(', ')}.`}
                  endContent={
                    <HStack gap={2}>
                      <Button label="Copy status link" size="sm" onClick={() => copyLink.mutate()} />
                      {phone ? <Button label={`Call ${phone.e164}`} size="sm" variant="ghost" href={`tel:${phone.e164}`} /> : null}
                    </HStack>
                  }
                />
              ) : (
                <>
                  <ChannelRadios compose={c} value={effective ?? ''} onChange={setChannel} />
                  {pick ? (
                    <Text type="supporting" color="secondary">
                      {pick.isPreferred
                        ? `${pick.channel === 'WHATSAPP' ? 'WhatsApp' : pick.channel === 'SMS' ? 'SMS' : 'Email'} is ${first}'s preferred channel.`
                        : c.prefersCall
                          ? `${first} prefers a call, so we use the usual order for this country.`
                          : 'The usual order for this country.'}
                    </Text>
                  ) : null}
                </>
              )}
              {isCustom && windowClosed ? (
                <Banner
                  status="info"
                  title={`${first} hasn't messaged you in the last 24 hours, so WhatsApp only allows an approved template.`}
                  description="Choose “General update” above, or send this by another channel."
                />
              ) : null}
              <MessagePreview preview={preview} isLoading={isCustom ? customPreview.isFetching : compose.isFetching} />
              {effective === 'SMS' ? <SmsCountFor preview={preview} compose={c} /> : null}
              {effective ? <QuotaNotice compose={c} channel={effective} /> : null}
              {effective ? (
                <QuietHoursNotice compose={c} channel={effective} delivery={delivery} sendAt={sendAt} onSendAtChange={setSendAt} />
              ) : null}
              {c.smsAppUrl && effective !== 'SMS' ? (
                <Button label="Open SMS app" variant="ghost" href={c.smsAppUrl} target="_blank" />
              ) : null}
              <HStack gap={2} hAlign="end">
                <Button label="Cancel" variant="secondary" onClick={onClose} />
                <WriteButton
                  label={effective ? sendLabel(effective, delivery, scheduled, c.quietHours.endsAt ? formatTime(c.quietHours.endsAt, shop) : null) : 'Send'}
                  variant="primary"
                  type="submit"
                  isDisabled={!effective || (effective === 'SMS' && !!preview?.sms?.overMax)}
                  isLoading={send.isPending}
                />
              </HStack>
            </>
          )}
        </VStack>
      </form>
    </Dialog>
  );
}
