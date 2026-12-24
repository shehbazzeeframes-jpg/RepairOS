'use client';

/*
 * Settings → Notifications (spec sprint3 §11.3–§11.7): Channels, Templates, Quiet hours, SMS usage,
 * Message log, Unmatched replies. `notifications.manage` only.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Grid } from '@astryxdesign/core/Grid';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { ProgressBar } from '@astryxdesign/core/ProgressBar';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Selector } from '@astryxdesign/core/Selector';
import { Switch } from '@astryxdesign/core/Switch';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { TimeInput } from '@astryxdesign/core/TimeInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { VStack } from '@astryxdesign/core/VStack';
import {
  GLOBAL_SEARCH_PATH,
  GlobalSearchResponse,
  MESSAGE_CHANNEL_LABELS,
  MESSAGING_PATHS,
  MessageStatus,
  MessagingAccount,
  MessagingSettings,
  TicketMessage,
  UNMATCHED_INBOUND_RETENTION_DAYS,
  type MessageChannel,
  type MessageLogResponse,
  type MessagingAccountsResponse,
  type RequestMessagingAccountInput,
  type SmsUsageResponse,
  type WhatsappMode,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { messageStatusChip } from '@/lib/message-display';
import { useSession } from '@/lib/shop-context';
import {
  AnyBody,
  apiPath,
  qk3,
  useMessageLog,
  useMessagingAccounts,
  useMessagingSettings,
  useSmsUsage,
  useUnmatched,
} from '@/lib/sprint3-queries';
import { formatDayTime, formatLocalDate, formatShortDate, todayInZone } from '@/lib/timezone';
import { TemplatesTab } from './TemplatesTab';
import { WriteButton } from '@/components/billing/BillingBanner';

const TABS = ['channels', 'templates', 'quiet-hours', 'usage', 'log', 'unmatched'] as const;
type TabKey = (typeof TABS)[number];
const TAB_LABELS: Record<TabKey, string> = {
  channels: 'Channels',
  templates: 'Templates',
  'quiet-hours': 'Quiet hours',
  usage: 'SMS usage',
  log: 'Message log',
  unmatched: 'Unmatched replies',
};

export function NotificationsSettingsPage({ initialTab }: { initialTab: string | null }) {
  const [tab, setTab] = useState<TabKey>((TABS as readonly string[]).includes(initialTab ?? '') ? (initialTab as TabKey) : 'channels');
  return (
    <VStack gap={5}>
      <title>Notifications · RepairOS</title>
      <VStack gap={1}>
        <Heading level={1}>Notifications</Heading>
        <Text color="secondary">How customers hear about their repairs: channels, messages, quiet hours and usage.</Text>
      </VStack>
      <TabList
        value={tab}
        onChange={(v) => {
          setTab(v as TabKey);
          const url = new URL(window.location.href);
          url.searchParams.set('tab', v);
          window.history.replaceState(null, '', url);
        }}
        hasDivider
        aria-label="Notifications"
      >
        {TABS.map((t) => (
          <Tab key={t} value={t} label={TAB_LABELS[t]} />
        ))}
      </TabList>
      {tab === 'channels' ? <ChannelsTab /> : null}
      {tab === 'templates' ? <TemplatesTab /> : null}
      {tab === 'quiet-hours' ? <QuietHoursTab /> : null}
      {tab === 'usage' ? <UsageTab /> : null}
      {tab === 'log' ? <LogTab /> : null}
      {tab === 'unmatched' ? <UnmatchedTab /> : null}
    </VStack>
  );
}

function useSaveSettings() {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  return useMutation({
    mutationFn: (json: Record<string, unknown>) => apiFetch(MESSAGING_PATHS.settings, MessagingSettings, { method: 'PATCH', json }),
    onSuccess: (r) => {
      client.setQueryData(qk3.messagingSettings(shop.id), r);
      showToast({ body: 'Notification settings saved' });
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
}

/** "Active" / "Pending" / "Not connected yet" / "Not available in Pakistan" (spec §11.7). */
export function accountState(
  channel: 'SMS' | 'WHATSAPP',
  r: MessagingAccountsResponse,
): { label: string; variant: 'success' | 'info' | 'neutral' | 'warning'; account: MessagingAccount | null } {
  if (channel === 'SMS' && !r.smsOffered) return { label: 'Not available in Pakistan', variant: 'neutral', account: null };
  const a = r.items.find((x) => x.channel === channel) ?? null;
  if (!a || a.status === 'DISABLED') return { label: 'Not connected yet', variant: 'neutral', account: a };
  if (a.status === 'ACTIVE') return { label: 'Active', variant: 'success', account: a };
  if (a.status === 'PENDING') return { label: 'Pending', variant: 'info', account: a };
  return { label: 'Suspended', variant: 'warning', account: a };
}

function ChannelsTab() {
  const accounts = useMessagingAccounts();
  const settings = useMessagingSettings();
  const save = useSaveSettings();
  const [requesting, setRequesting] = useState<'SMS' | 'WHATSAPP' | null>(null);
  const [replyTo, setReplyTo] = useState<string | null>(null);
  if (accounts.isPending || settings.isPending) return <RowsSkeleton rows={3} label="Loading channels" />;
  if (accounts.isError || settings.isError)
    return (
      <LoadError
        error={accounts.error ?? settings.error}
        onRetry={() => {
          void accounts.refetch();
          void settings.refetch();
        }}
        title="Couldn't load the channels."
      />
    );
  const a = accounts.data;
  const s = settings.data;
  const sms = accountState('SMS', a);
  const wa = accountState('WHATSAPP', a);
  const anyLive = sms.label === 'Active' || wa.label === 'Active';
  return (
    <VStack gap={5} maxWidth={760}>
      {!anyLive ? (
        <Banner
          status="info"
          title="SMS and WhatsApp aren't connected yet"
          description="RepairOS connects them for you once messaging go-live is approved. Until then, updates go by email, and click-to-chat WhatsApp works from this device."
        />
      ) : null}
      <Switch
        label="Send automatic updates"
        description="Messages when a ticket moves to a status that notifies the customer"
        value={s.autoUpdatesEnabled}
        isDisabled={save.isPending}
        onChange={(v) => save.mutate({ version: s.version, autoUpdatesEnabled: v })}
      />
      <Grid columns={{ minWidth: 220, max: 3 }} gap={4}>
        <Card padding={4}>
          <VStack gap={3} as="section" aria-labelledby="ch-sms">
            <HStack gap={2} hAlign="between" vAlign="center">
              <Heading level={3} id="ch-sms">
                SMS
              </Heading>
              <Badge variant={sms.variant} label={sms.label} />
            </HStack>
            <Text color="secondary">{sms.account?.fromNumber ?? (a.smsOffered ? 'No number yet' : "SMS isn't available in Pakistan yet.")}</Text>
            {a.smsOffered && !sms.account ? <WriteButton label="Request an SMS number" size="sm" onClick={() => setRequesting('SMS')} /> : null}
          </VStack>
        </Card>
        <Card padding={4}>
          <VStack gap={3} as="section" aria-labelledby="ch-wa">
            <HStack gap={2} hAlign="between" vAlign="center">
              <Heading level={3} id="ch-wa">
                WhatsApp
              </Heading>
              <Badge variant={s.whatsappMode === 'CLICK_TO_CHAT' ? 'info' : wa.variant} label={s.whatsappMode === 'CLICK_TO_CHAT' ? 'Click-to-chat' : wa.label} />
            </HStack>
            <RadioList
              label="WhatsApp mode"
              value={s.whatsappMode}
              onChange={(v) => save.mutate({ version: s.version, whatsappMode: v as WhatsappMode })}
            >
              <RadioListItem value="OFF" label="Off" />
              <RadioListItem value="CLICK_TO_CHAT" label="Click-to-chat" description="Opens WhatsApp on this device with the message ready" />
              <RadioListItem value="API" label="WhatsApp API" description={wa.label === 'Active' ? 'Sent automatically' : 'Pending setup'} isDisabled={wa.label !== 'Active'} />
            </RadioList>
            {!wa.account ? <WriteButton label="Connect WhatsApp" size="sm" onClick={() => setRequesting('WHATSAPP')} /> : null}
          </VStack>
        </Card>
        <Card padding={4}>
          <VStack gap={3} as="section" aria-labelledby="ch-email">
            <HStack gap={2} hAlign="between" vAlign="center">
              <Heading level={3} id="ch-email">
                Email
              </Heading>
              <Badge variant="success" label="Active" />
            </HStack>
            <Text color="secondary">{`From ${a.email.fromName}`}</Text>
            <TextInput label="Reply-to email" isOptional value={replyTo ?? s.replyToEmail ?? ''} onChange={setReplyTo} type="email" />
            {replyTo !== null && replyTo !== (s.replyToEmail ?? '') ? (
              <WriteButton label="Save reply-to" size="sm" onClick={() => save.mutate({ version: s.version, replyToEmail: replyTo.trim() || null })} />
            ) : null}
          </VStack>
        </Card>
      </Grid>
      {requesting ? <RequestAccountDialog channel={requesting} onClose={() => setRequesting(null)} /> : null}
    </VStack>
  );
}

function RequestAccountDialog({ channel, onClose }: { channel: 'SMS' | 'WHATSAPP'; onClose: () => void }) {
  const { me, shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const [legalName, setLegalName] = useState(shop.name);
  const [contactName, setContactName] = useState(me.user.name);
  const [contactEmail, setContactEmail] = useState(me.user.email);
  const [whatsappNumber, setWhatsappNumber] = useState('');
  const [error, setError] = useState<string | null>(null);
  const req = useMutation({
    mutationFn: () => {
      const body: RequestMessagingAccountInput = {
        channel,
        businessDetails: { legalName, contactName, contactEmail, whatsappNumber: channel === 'WHATSAPP' ? whatsappNumber : null },
      };
      return apiFetch(MESSAGING_PATHS.accountRequest, MessagingAccount, { method: 'POST', json: body });
    },
    onSuccess: () => {
      showToast({ body: 'Request sent. We’ll be in touch to finish setup.' });
      void client.invalidateQueries({ queryKey: qk3.messagingAccounts(shop.id) });
      onClose();
    },
    onError: (e) => setError(errorMessage(e, { channel: MESSAGE_CHANNEL_LABELS[channel] })),
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={520}>
      <DialogHeader title={channel === 'SMS' ? 'Request an SMS number' : 'Connect WhatsApp'} onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Request setup"
        onSubmit={(e) => {
          e.preventDefault();
          req.mutate();
        }}
      >
        <VStack gap={4} padding={6}>
          <Text color="secondary">RepairOS sets this up with you. Buying numbers and registering senders is approved by the product owner first.</Text>
          {error ? <Banner status="error" title={error} /> : null}
          <TextInput label="Business legal name" value={legalName} onChange={setLegalName} />
          <TextInput label="Contact name" value={contactName} onChange={setContactName} />
          <TextInput label="Contact email" type="email" value={contactEmail} onChange={setContactEmail} />
          {channel === 'WHATSAPP' ? <TextInput label="WhatsApp number to connect" type="tel" value={whatsappNumber} onChange={setWhatsappNumber} /> : null}
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton label="Send request" variant="primary" type="submit" isLoading={req.isPending} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

function QuietHoursTab() {
  const settings = useMessagingSettings();
  const save = useSaveSettings();
  const [draft, setDraft] = useState<{ enabled: boolean; start: string; end: string } | null>(null);
  if (settings.isPending) return <RowsSkeleton rows={2} label="Loading quiet hours" />;
  if (settings.isError) return <LoadError error={settings.error} onRetry={() => void settings.refetch()} />;
  const s = settings.data;
  const d = draft ?? { enabled: s.quietHoursEnabled, start: s.quietStart, end: s.quietEnd };
  const same = d.start === d.end;
  return (
    <VStack gap={4} maxWidth={520} as="form" aria-label="Quiet hours" onSubmit={(e: React.FormEvent) => {
      e.preventDefault();
      if (!same) save.mutate({ version: s.version, quietHoursEnabled: d.enabled, quietStart: d.start, quietEnd: d.end });
    }}>
      <Switch label="Quiet hours" description="SMS and WhatsApp wait until the morning. Email isn't affected." value={d.enabled} onChange={(enabled) => setDraft({ ...d, enabled })} />
      <HStack gap={3} wrap="wrap">
        <TimeInput label="From" value={d.start as never} onChange={(v) => v && setDraft({ ...d, start: v.slice(0, 5) })} hourFormat="24h" isDisabled={!d.enabled} />
        <TimeInput
          label="Until"
          value={d.end as never}
          onChange={(v) => v && setDraft({ ...d, end: v.slice(0, 5) })}
          hourFormat="24h"
          isDisabled={!d.enabled}
          status={same ? { type: 'error', message: 'Start and end must differ' } : undefined}
        />
      </HStack>
      <HStack>
        <WriteButton label="Save quiet hours" variant="primary" type="submit" isDisabled={!draft} isLoading={save.isPending} />
      </HStack>
    </VStack>
  );
}

/** Progress variant by level (§11.4): accent < 80%, warning ≥ 80%, error at 100%. */
export function usageVariant(u: Pick<SmsUsageResponse, 'percentUsed' | 'level'>): 'accent' | 'warning' | 'error' {
  if (u.level === 'ALLOWANCE_USED_UP' || u.level === 'OVERFLOW_USED_UP') return 'error';
  return u.percentUsed >= 80 ? 'warning' : 'accent';
}

export function UsageMeter({ u }: { u: SmsUsageResponse }) {
  const { shop } = useSession();
  return (
    <VStack gap={2}>
      <ProgressBar
        label="SMS segments used"
        value={Math.min(u.used, u.allowance)}
        max={Math.max(1, u.allowance)}
        hasValueLabel
        formatValueLabel={() => `${u.used} of ${u.allowance}`}
        marks={[{ value: Math.round(u.allowance * 0.8), label: '80%' }]}
        variant={usageVariant(u)}
      />
      <Text type="supporting" color="secondary">{`Resets on ${formatShortDate(u.resetsAt, shop)}. Trial shops get 50.`}</Text>
      {u.overflowUsed > 0 ? <Text type="supporting">{`Extra manual SMS: ${u.overflowUsed} of ${u.overflowAllowance}`}</Text> : null}
    </VStack>
  );
}

export function UsageBanner({ u }: { u: SmsUsageResponse }) {
  const { shop } = useSession();
  if (u.level === 'ALLOWANCE_USED_UP' || u.level === 'OVERFLOW_USED_UP')
    return <Banner status="error" title={`SMS allowance used up. Automatic updates now go by email or WhatsApp until ${formatShortDate(u.resetsAt, shop)}.`} />;
  if (u.level === 'WARNING') return <Banner status="warning" title="You've used 80% of this month's SMS. Updates switch to email or WhatsApp when it runs out." />;
  return null;
}

function UsageTab() {
  const { shop } = useSession();
  const accounts = useMessagingAccounts();
  const month = todayInZone(shop.timezone).slice(0, 7);
  const usage = useSmsUsage(month);
  if (usage.isPending) return <RowsSkeleton rows={3} label="Loading usage" />;
  if (usage.isError) return <LoadError error={usage.error} onRetry={() => void usage.refetch()} title="Couldn't load SMS usage." />;
  if (accounts.data && !accounts.data.smsOffered)
    return <EmptyState title="SMS isn't available in Pakistan yet." description="Updates go by WhatsApp and email." />;
  const u = usage.data;
  return (
    <VStack gap={5} maxWidth={760}>
      <UsageBanner u={u} />
      <Card padding={5}>
        <VStack gap={3} as="section" aria-labelledby="usage-heading">
          <Heading level={2} id="usage-heading">
            SMS this month
          </Heading>
          <UsageMeter u={u} />
          <MetadataList label={{ position: 'start', width: 160 }}>
            <MetadataListItem label="WhatsApp messages">{String(u.whatsappCount)}</MetadataListItem>
            <MetadataListItem label="Emails">{`${u.emailCount} (not limited)`}</MetadataListItem>
          </MetadataList>
        </VStack>
      </Card>
      <Grid columns={{ minWidth: 280, max: 2 }} gap={4}>
        <Table
          aria-label="By day"
          density="compact"
          idKey="date"
          data={u.byDay}
          columns={[
            { key: 'date', header: 'Day', width: proportional(1), renderCell: (r) => <Text>{formatLocalDate(r.date, shop.locale)}</Text> },
            { key: 'segments', header: 'Segments', width: pixel(100), align: 'end', renderCell: (r) => <Text hasTabularNumbers>{r.segments}</Text> },
          ]}
        />
        <Table
          aria-label="Top tickets"
          density="compact"
          idKey="id"
          data={u.topTickets.map((t) => ({ id: t.ticket.id, label: t.ticket.numberLabel, segments: t.segments }))}
          columns={[
            { key: 'label', header: 'Ticket', width: proportional(1), renderCell: (r) => <Link href={`/tickets/${r.id}`}>{r.label}</Link> },
            { key: 'segments', header: 'Segments', width: pixel(100), align: 'end', renderCell: (r) => <Text hasTabularNumbers>{r.segments}</Text> },
          ]}
        />
      </Grid>
    </VStack>
  );
}

type LogRow = MessageLogResponse['items'][number];

function LogTab() {
  const { shop } = useSession();
  const [status, setStatus] = useState('');
  const [channel, setChannel] = useState('');
  const search = new URLSearchParams();
  if (status) search.set('status', status);
  if (channel) search.set('channel', channel);
  const log = useMessageLog(search.toString());
  const cols: TableColumn<LogRow>[] = [
    { key: 'when', header: 'When', width: pixel(150), renderCell: (m) => <Text>{formatDayTime(m.createdAt, shop)}</Text> },
    { key: 'channel', header: 'Channel', width: pixel(100), renderCell: (m) => <Text>{MESSAGE_CHANNEL_LABELS[m.channel]}</Text> },
    { key: 'to', header: 'To / from', width: pixel(150), renderCell: (m) => <Text>{(m.direction === 'INBOUND' ? m.fromDisplay : m.toDisplay) ?? '—'}</Text> },
    { key: 'ticket', header: 'Ticket', width: pixel(100), renderCell: (m) => (m.ticket ? <Link href={`/tickets/${m.ticket.id}`}>{m.ticket.numberLabel}</Link> : <Text>—</Text>) },
    { key: 'template', header: 'Message', width: proportional(160, { minWidth: 140 }), renderCell: (m) => <Text maxLines={2}>{m.templateName ?? m.body ?? ''}</Text> },
    {
      key: 'status',
      header: 'Status',
      width: proportional(180, { minWidth: 160 }),
      renderCell: (m) => {
        const chip = messageStatusChip(m, (iso) => formatDayTime(iso, shop));
        return <Badge variant={chip.tone} label={chip.label} />;
      },
    },
  ];
  return (
    <VStack gap={4}>
      <HStack gap={3} wrap="wrap">
        <Selector label="Status" value={status} onChange={(v) => setStatus(v ?? '')} options={[{ value: '', label: 'Any status' }, ...MessageStatus.options.map((s) => ({ value: s, label: s.replace(/_/g, ' ').toLowerCase() }))]} width={200} />
        <Selector
          label="Channel"
          value={channel}
          onChange={(v) => setChannel(v ?? '')}
          options={[{ value: '', label: 'Any channel' }, ...(['SMS', 'WHATSAPP', 'EMAIL'] as MessageChannel[]).map((c) => ({ value: c, label: MESSAGE_CHANNEL_LABELS[c] }))]}
          width={180}
        />
      </HStack>
      {log.isPending ? (
        <RowsSkeleton rows={5} label="Loading messages" />
      ) : log.isError ? (
        <LoadError error={log.error} onRetry={() => void log.refetch()} />
      ) : log.data.items.length === 0 ? (
        <EmptyState isCompact title="No messages" description="Messages to and from customers show here." />
      ) : (
        <Table data={log.data.items} columns={cols} idKey="id" density="compact" aria-label="Message log" />
      )}
    </VStack>
  );
}

function UnmatchedTab() {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const list = useUnmatched();
  const [linking, setLinking] = useState<LogRow | null>(null);
  const [dismissing, setDismissing] = useState<LogRow | null>(null);
  const refresh = () => void client.invalidateQueries({ queryKey: qk3.unmatched(shop.id) });
  const dismiss = useMutation({
    mutationFn: (id: string) => apiFetch(apiPath(MESSAGING_PATHS.dismiss, { id }), AnyBody, { method: 'POST' }),
    onSuccess: () => {
      showToast({ body: 'Dismissed' });
      refresh();
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
  if (list.isPending) return <RowsSkeleton rows={3} label="Loading replies" />;
  if (list.isError) return <LoadError error={list.error} onRetry={() => void list.refetch()} />;
  const cols: TableColumn<LogRow>[] = [
    { key: 'from', header: 'From', width: pixel(160), renderCell: (m) => <Text>{m.fromDisplay ?? '—'}</Text> },
    { key: 'channel', header: 'Channel', width: pixel(100), renderCell: (m) => <Text>{MESSAGE_CHANNEL_LABELS[m.channel]}</Text> },
    { key: 'received', header: 'Received', width: pixel(150), renderCell: (m) => <Text>{formatDayTime(m.createdAt, shop)}</Text> },
    { key: 'body', header: 'Message', width: proportional(240, { minWidth: 180 }), renderCell: (m) => <Text maxLines={2}>{m.body ?? ''}</Text> },
    {
      key: 'actions',
      header: '',
      width: pixel(48),
      renderCell: (m) => (
        <MoreMenu
          label={`Actions for the message from ${m.fromDisplay ?? 'unknown'}`}
          size="sm"
          alignment="end"
          items={[
            { label: 'Link to ticket…', onClick: () => setLinking(m) },
            { label: 'Dismiss', variant: 'destructive', onClick: () => setDismissing(m) },
          ]}
        />
      ),
    },
  ];
  return (
    <VStack gap={4}>
      <Text color="secondary">{`Replies from numbers we don't recognise show here for ${UNMATCHED_INBOUND_RETENTION_DAYS} days.`}</Text>
      {list.data.items.length === 0 ? (
        <EmptyState isCompact title="No unmatched messages" description={`Replies from numbers we don't recognise show here for ${UNMATCHED_INBOUND_RETENTION_DAYS} days.`} />
      ) : (
        <Table data={list.data.items} columns={cols} idKey="id" density="compact" aria-label="Unmatched messages" />
      )}
      {linking ? <LinkDialog message={linking} onClose={() => setLinking(null)} onLinked={refresh} /> : null}
      <AlertDialog
        isOpen={dismissing !== null}
        onOpenChange={(o) => !o && setDismissing(null)}
        title="Dismiss this message?"
        description="It's removed from this list. Nothing is sent to the customer."
        actionLabel="Dismiss"
        onAction={() => {
          if (dismissing) dismiss.mutate(dismissing.id);
          setDismissing(null);
        }}
      />
    </VStack>
  );
}

function LinkDialog({ message, onClose, onLinked }: { message: LogRow; onClose: () => void; onLinked: () => void }) {
  const showToast = useToast();
  const [ticket, setTicket] = useState<{ id: string; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const source = useMemo(
    () => ({
      bootstrap: () => [],
      search: async (q: string) =>
        (await apiFetch(apiPath(GLOBAL_SEARCH_PATH, {}, { q, limit: 8 }), GlobalSearchResponse)).tickets.map((t) => ({
          id: t.id,
          label: `${t.numberLabel} · ${t.customerDisplayName}`,
        })),
    }),
    [],
  );
  const link = useMutation({
    mutationFn: () => apiFetch(apiPath(MESSAGING_PATHS.link, { id: message.id }), TicketMessage, { method: 'POST', json: { ticketId: ticket!.id } }),
    onSuccess: () => {
      showToast({ body: `Linked to ${ticket!.label.split(' · ')[0]}` });
      onLinked();
      onClose();
    },
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Link to ticket" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        {error ? <Banner status="error" title={error} /> : null}
        <Text color="secondary">{message.body ?? ''}</Text>
        <Typeahead<{ id: string; label: string }>
          label="Find ticket by number or customer"
          searchSource={source}
          value={ticket}
          onChange={setTicket}
          minQueryLength={2}
          renderItem={(i) => <TypeaheadItem item={i} />}
        />
        <HStack gap={2} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Link" variant="primary" isDisabled={!ticket} isLoading={link.isPending} onClick={() => link.mutate()} />
        </HStack>
      </VStack>
    </Dialog>
  );
}
