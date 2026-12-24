'use client';

/*
 * Settings → Notifications → Templates (spec sprint3 §11.3): template list beside an editor with a
 * channel tab per template, Insert variable, live preview from the API (rendered with the sample
 * ticket, SMS counts R10, validation errors), save / reset.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Layout, LayoutContent, LayoutPanel } from '@astryxdesign/core/Layout';
import { List, ListItem } from '@astryxdesign/core/List';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Typeahead, TypeaheadItem } from '@astryxdesign/core/Typeahead';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  GLOBAL_SEARCH_PATH,
  GlobalSearchResponse,
  MESSAGE_CHANNEL_LABELS,
  MESSAGING_PATHS,
  NotificationTemplate,
  TEMPLATE_BODY_MAX,
  TEMPLATE_VARIABLE_INFO,
  TemplatePreview,
  variablesAllowedIn,
  type MessageChannel,
  type NotificationTemplateListResponse,
} from '@repairos/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { RowsSkeleton, LoadError } from '@/components/PageStates';
import { MessagePreview } from '@/components/notifications/ComposeParts';
import { SmsSegmentIndicator } from '@/components/ui/SmsSegmentIndicator';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { useSession } from '@/lib/shop-context';
import { apiPath, qk3, useTemplates } from '@/lib/sprint3-queries';
import { useDebounced } from '@/lib/use-debounced';
import { WriteButton } from '@/components/billing/BillingBanner';

const CHANNELS: MessageChannel[] = ['SMS', 'WHATSAPP', 'EMAIL'];
const WA_STATE: Record<string, { label: string; variant: 'success' | 'info' | 'error' | 'warning' }> = {
  APPROVED: { label: 'Approved', variant: 'success' },
  PENDING: { label: 'Pending', variant: 'info' },
  REJECTED: { label: 'Rejected', variant: 'error' },
  PAUSED: { label: 'Paused', variant: 'warning' },
};

/** Smart quotes → straight, dashes → hyphen… using the API's replacement for each character (TM1.5). */
export function replacePlain(text: string, chars: readonly { char: string; replacement: string | null }[]): string {
  let out = text;
  for (const c of chars) if (c.replacement !== null) out = out.split(c.char).join(c.replacement);
  return out;
}

/** Template keys in order, each with its channels and whether any channel was edited. */
export function templateGroups(list: NotificationTemplateListResponse | undefined) {
  const groups = new Map<string, { key: string; name: string; statusId: string | null; byChannel: Partial<Record<MessageChannel, NotificationTemplate>> }>();
  for (const t of list?.items ?? []) {
    const g = groups.get(t.key) ?? { key: t.key, name: t.name, statusId: t.statusId, byChannel: {} };
    g.byChannel[t.channel] = t;
    groups.set(t.key, g);
  }
  return [...groups.values()];
}

export function TemplatesTab() {
  const templates = useTemplates();
  const isNarrow = useMediaQuery('(max-width: 1024px)');
  const [selected, setSelected] = useState<string | null>(null);
  const groups = templateGroups(templates.data);
  const current = groups.find((g) => g.key === selected) ?? (isNarrow ? null : groups[0]);
  if (templates.isPending) return <RowsSkeleton rows={6} label="Loading templates" />;
  if (templates.isError) return <LoadError error={templates.error} onRetry={() => void templates.refetch()} title="Couldn't load the templates." />;
  const list = (
    <List hasDividers aria-label="Templates">
      {groups.map((g) => (
        <ListItem
          key={g.key}
          label={g.name}
          isSelected={current?.key === g.key}
          onClick={() => setSelected(g.key)}
          description={CHANNELS.filter((c) => g.byChannel[c])
            .map((c) => `${MESSAGE_CHANNEL_LABELS[c]}${g.byChannel[c]?.isDefault === false ? ' · edited' : ''}`)
            .join(' · ')}
        />
      ))}
    </List>
  );
  if (isNarrow)
    return current ? (
      <VStack gap={3}>
        <HStack>
          <Button label="All templates" variant="ghost" size="sm" onClick={() => setSelected(null)} />
        </HStack>
        <TemplateEditor key={current.key} group={current} />
      </VStack>
    ) : (
      list
    );
  return (
    <Layout
      height="auto"
      start={
        <LayoutPanel width={280} label="Templates" isScrollable={false}>
          <VStack paddingInlineEnd={4}>{list}</VStack>
        </LayoutPanel>
      }
      content={
        <LayoutContent isScrollable={false} label="Template editor">
          <VStack paddingInlineStart={6}>{current ? <TemplateEditor key={current.key} group={current} /> : null}</VStack>
        </LayoutContent>
      }
    />
  );
}

function TemplateEditor({ group }: { group: ReturnType<typeof templateGroups>[number] }) {
  const channels = CHANNELS.filter((c) => group.byChannel[c]);
  const [channel, setChannel] = useState<MessageChannel>(channels[0] ?? 'SMS');
  const t = group.byChannel[channel];
  return (
    <VStack gap={4}>
      <Heading level={2}>{group.name}</Heading>
      <TabList value={channel} onChange={(v) => setChannel(v as MessageChannel)} hasDivider aria-label="Channel">
        {channels.map((c) => (
          <Tab key={c} value={c} label={MESSAGE_CHANNEL_LABELS[c]} />
        ))}
      </TabList>
      {t ? <ChannelEditor key={`${t.key}:${t.channel}:${t.updatedAt}`} t={t} /> : null}
    </VStack>
  );
}

interface TicketOption {
  id: string;
  label: string;
  auxiliaryData: { customer: string; device: string };
}

/** Tickets for "Preview with ticket" (global search, tickets only). */
export function ticketOptions(r: GlobalSearchResponse): TicketOption[] {
  return r.tickets.map((t) => ({ id: t.id, label: t.numberLabel, auxiliaryData: { customer: t.customerDisplayName, device: t.deviceLabel } }));
}

/**
 * "Preview with ticket" (spec §10 template editor): search by number or customer; the preview then renders with that
 * ticket instead of the sample (`TemplatePreviewInput.ticketId`). Clearing returns to the sample ticket.
 */
function PreviewTicketPicker({ value, onChange }: { value: TicketOption | null; onChange: (t: TicketOption | null) => void }) {
  const source = useMemo(
    () => ({
      bootstrap: async (): Promise<TicketOption[]> => [],
      search: async (q: string): Promise<TicketOption[]> => {
        try {
          return ticketOptions(await apiFetch(`${GLOBAL_SEARCH_PATH}?q=${encodeURIComponent(q.trim())}`, GlobalSearchResponse));
        } catch {
          return [];
        }
      },
    }),
    [],
  );
  return (
    <Typeahead<TicketOption>
      label="Preview with ticket"
      description={value ? undefined : 'Showing the sample ticket'}
      placeholder="Ticket number or customer"
      startIcon="search"
      searchSource={source}
      value={value}
      minQueryLength={2}
      debounceMs={200}
      maxMenuItems={8}
      width={320}
      emptySearchText="No tickets match"
      onChange={(item) => onChange(item ?? null)}
      renderItem={(item) => <TypeaheadItem item={item} description={`${item.auxiliaryData.customer} · ${item.auxiliaryData.device}`} />}
    />
  );
}

function ChannelEditor({ t }: { t: NotificationTemplate }) {
  const { shop } = useSession();
  const client = useQueryClient();
  const showToast = useToast();
  const [body, setBody] = useState(t.body);
  const [subject, setSubject] = useState(t.subject ?? '');
  const [confirmReset, setConfirmReset] = useState(false);
  const [previewTicket, setPreviewTicket] = useState<TicketOption | null>(null);
  const wrap = useRef<HTMLElement>(null);
  const debounced = useDebounced(`${subject}\u0000${body}`, 300);
  const [dSubject, dBody] = debounced.split('\u0000') as [string, string];
  const preview = useQuery({
    queryKey: ['shop', shop.id, 'messaging', 'template-preview', t.key, t.channel, debounced, previewTicket?.id ?? null],
    queryFn: () =>
      apiFetch(MESSAGING_PATHS.templatePreview, TemplatePreview, {
        method: 'POST',
        json: {
          key: t.key,
          body: dBody,
          ...(t.channel === 'EMAIL' ? { subject: dSubject } : {}),
          channel: t.channel,
          ...(previewTicket ? { ticketId: previewTicket.id } : {}),
        },
      }),
    enabled: dBody.trim().length > 0,
    retry: false,
  });
  const sms = preview.data?.sms;
  const tooLong = t.channel === 'SMS' && !!sms && (sms.overMax ?? sms.segments > 4);
  const dirty = body !== t.body || (t.channel === 'EMAIL' && subject !== (t.subject ?? ''));
  const save = useMutation({
    mutationFn: () =>
      apiFetch(apiPath(MESSAGING_PATHS.template, { key: t.key, channel: t.channel }), NotificationTemplate, {
        method: 'PUT',
        json: { body: body.trim(), subject: t.channel === 'EMAIL' ? subject.trim() : null, whatsappTemplateName: t.whatsappTemplate?.name ?? null },
      }),
    onSuccess: () => {
      showToast({ body: 'Template saved' });
      void client.invalidateQueries({ queryKey: qk3.templates(shop.id) });
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
  const reset = useMutation({
    mutationFn: () => apiFetch(apiPath(MESSAGING_PATHS.templateReset, { key: t.key, channel: t.channel }), NotificationTemplate, { method: 'POST' }),
    onSuccess: () => {
      showToast({ body: 'Template reset to the default' });
      void client.invalidateQueries({ queryKey: qk3.templates(shop.id) });
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
  const insert = (v: string) => {
    const ta = wrap.current?.querySelector('textarea');
    const token = `{{${v}}}`;
    const at = ta?.selectionStart ?? body.length;
    const end = ta?.selectionEnd ?? at;
    setBody(body.slice(0, at) + token + body.slice(end));
    requestAnimationFrame(() => {
      ta?.focus();
      ta?.setSelectionRange(at + token.length, at + token.length);
    });
  };
  const max = TEMPLATE_BODY_MAX[t.channel];
  return (
    <VStack gap={4}>
      {t.channel === 'EMAIL' ? <TextInput label="Subject" value={subject} onChange={setSubject} /> : null}
      <VStack gap={2} ref={wrap}>
        <TextArea label="Message" rows={6} maxLength={max} value={body} onChange={setBody} status={preview.isError ? { type: 'error', message: errorMessage(preview.error) } : undefined} />
        <HStack>
          <DropdownMenu
            button={{ label: 'Insert variable', variant: 'secondary', size: 'sm' }}
            items={variablesAllowedIn(t.key).map((v) => ({ label: TEMPLATE_VARIABLE_INFO[v].label, description: `{{${v}}}`, onClick: () => insert(v) }))}
          />
        </HStack>
      </VStack>
      <PreviewTicketPicker value={previewTicket} onChange={setPreviewTicket} />
      <MessagePreview preview={preview.data ?? null} isLoading={preview.isFetching} />
      {sms ? (
        <VStack gap={2}>
          <SmsSegmentIndicator characters={sms.characters} segments={sms.segments} encoding={sms.encoding} unicodeCharacters={(sms.unicodeCharacters ?? []).map((u) => u.char)} />
          {sms.encoding === 'UCS2' && sms.unicodeCharacters?.some((u) => u.replacement !== null) ? (
            <HStack>
              <Button label="Replace with plain characters" variant="ghost" size="sm" onClick={() => setBody(replacePlain(body, sms.unicodeCharacters ?? []))} />
            </HStack>
          ) : null}
          {preview.data?.stopNoticeAppended ? (
            <Text type="supporting" color="secondary">
              “Reply STOP to opt out.” is added to a customer’s first SMS.
            </Text>
          ) : null}
        </VStack>
      ) : null}
      {t.channel === 'WHATSAPP' && t.whatsappTemplate ? (
        <VStack gap={2} as="section" aria-label="Outside the 24-hour window">
          <HStack gap={2} vAlign="center">
            <Text weight="medium">{`Outside the 24-hour window: ${t.whatsappTemplate.name}`}</Text>
            {t.whatsappTemplate.state ? <Badge variant={WA_STATE[t.whatsappTemplate.state]!.variant} label={WA_STATE[t.whatsappTemplate.state]!.label} /> : null}
          </HStack>
          <Text color="secondary">{t.whatsappTemplate.bodyText}</Text>
          <Text type="supporting" color="secondary">
            If it isn’t approved, messages go by the next channel.
          </Text>
        </VStack>
      ) : null}
      {tooLong ? <Banner status="error" title={`Too long: ${sms!.segments} parts. Keep SMS to 4 parts or fewer.`} /> : null}
      <HStack gap={2} hAlign="end">
        <WriteButton label="Reset to default" variant="ghost" isDisabled={t.isDefault} onClick={() => setConfirmReset(true)} />
        <WriteButton label="Save template" variant="primary" isDisabled={!dirty || tooLong || preview.isError || !body.trim()} isLoading={save.isPending} onClick={() => save.mutate()} />
      </HStack>
      <AlertDialog
        isOpen={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset this template?"
        description="Your changes to this channel's message are replaced by the default text."
        actionLabel="Reset"
        onAction={() => {
          setConfirmReset(false);
          reset.mutate();
        }}
      />
    </VStack>
  );
}
