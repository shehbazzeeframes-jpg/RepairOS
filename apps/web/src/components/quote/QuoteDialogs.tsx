'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { InputGroup, InputGroupText } from '@astryxdesign/core/InputGroup';
import { List, ListItem } from '@astryxdesign/core/List';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import {
  DEFAULT_QUOTE_VALIDITY_DAYS,
  MESSAGING_PATHS,
  QUOTE_PATHS,
  RecordDecisionResponse,
  SendQuoteResponse,
  TicketItemsResponse,
  TicketMessage,
  TicketMessageListResponse,
  parseMajorAmount,
  type AddTicketItemInput,
  type PriceChangeReason,
  type QuoteRevision,
  type RecordQuoteDecisionInput,
  type SendQuoteInput,
  type TaxClass,
  type TicketDetail,
  type TicketItem,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import {
  ChannelRadios,
  MessagePreview,
  QuietHoursNotice,
  QuotaNotice,
  SmsCountFor,
  openPendingTab,
  sendLabel,
} from '@/components/notifications/ComposeParts';
import { SignaturePad, type SignaturePadHandle } from '@/components/ui/SignaturePad';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { uploadStagedSignature } from '@/lib/photo-transport';
import {
  CURRENCY_SYMBOL,
  PRICE_CHANGE_REASONS,
  customLineTaxChoices,
  decisionTarget,
  draftFromItem,
  planLineUpdate,
  priceModeLabel,
  revisionSummary,
  type LineDraft,
} from '@/lib/quote';
import { useSession } from '@/lib/shop-context';
import { apiPath, useCurrentTerms, useQuoteRevisions, useQuoteSendPreview } from '@/lib/sprint3-queries';
import { formatDayTime, formatShortDate } from '@/lib/timezone';
import { LinesTable, TotalsBlock } from './QuoteParts';
import { useMoney } from './QuotePanel';
import { WriteButton } from '@/components/billing/BillingBanner';

const err = (m?: string) => (m ? { type: 'error' as const, message: m } : undefined);

function Footer({ children }: { children: React.ReactNode }) {
  return (
    <HStack gap={2} hAlign="end" wrap="wrap">
      {children}
    </HStack>
  );
}

// ---------- Edit line ----------

export function EditLineDialog({
  ticketId,
  items,
  item,
  onClose,
  onSaved,
  onStale,
}: {
  ticketId: string;
  items: TicketItemsResponse;
  item: TicketItem;
  onClose: () => void;
  onSaved: (r: TicketItemsResponse) => void;
  onStale: () => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const currency = items.currency;
  const [draft, setDraft] = useState<LineDraft>(() => draftFromItem(item, currency));
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const set = (p: Partial<LineDraft>) => setDraft((d) => ({ ...d, ...p }));
  const canDiscount = items.canDiscount;
  const isCustom = item.kind === 'CUSTOM';
  const plan = planLineUpdate(item, draft, { currency, pricesIncludeTax: items.pricesIncludeTax, canDiscount });
  const errors = showErrors ? plan.errors : { discount: plan.errors.discount };
  const symbol = CURRENCY_SYMBOL[currency];
  const mode = priceModeLabel(items.pricesIncludeTax, shop.country);
  const save = useMutation({
    mutationFn: () =>
      apiFetch(apiPath(QUOTE_PATHS.item, { id: ticketId, itemId: item.id }), TicketItemsResponse, {
        method: 'PATCH',
        json: { ...plan.body, itemsVersion: items.itemsVersion },
      }),
    onSuccess: onSaved,
    onError: (e) => {
      if (hasErrorCode(e, 'STALE_RECORD')) {
        onStale();
        setServerError('The quote changed. Reloaded. Check the item and save again.');
      } else if (hasErrorCode(e, 'FORBIDDEN')) setServerError('Only owners and managers can change prices');
      else setServerError(errorMessage(e));
    },
  });
  const submit = () => {
    setShowErrors(true);
    if (Object.keys(plan.errors).length) return;
    if (!plan.body) return onClose();
    save.mutate();
  };
  const showReason = canDiscount && (plan.discountChanged || (plan.priceChanged && !isCustom) || !!draft.reason);
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={520}>
      <DialogHeader title="Edit item" onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Edit item"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <VStack gap={4} padding={6}>
          {serverError ? <Banner status="error" title={serverError} /> : null}
          <TextInput
            label="Description"
            value={draft.description}
            onChange={(description) => set({ description })}
            status={err(errors.description)}
          />
          {isCustom ? (
            <NumberInput
              label="Warranty days"
              isOptional
              isIntegerOnly
              min={0}
              max={730}
              value={draft.warrantyDays ?? undefined}
              onChange={(v) => set({ warrantyDays: v ?? null })}
              description={draft.warrantyDays ? 'Printed on the receipt with its end date' : 'No warranty'}
            />
          ) : null}
          {!canDiscount && !isCustom ? (
            <Banner
              status="info"
              title="Only owners and managers can change prices"
              description={`List price ${money(item.listUnitPriceMinor ?? item.unitPriceMinor)}. Ask a manager, or add a custom line.`}
            />
          ) : (
            <InputGroup
              label="Unit price"
              description={
                item.listUnitPriceMinor !== null ? `List price ${money(item.listUnitPriceMinor)} · ${mode}` : mode
              }
              status={err(errors.price)}
            >
              <InputGroupText>{symbol}</InputGroupText>
              <TextInput
                label="Unit price"
                isLabelHidden
                inputMode="decimal"
                value={draft.price}
                onChange={(price) => set({ price })}
              />
            </InputGroup>
          )}
          {canDiscount ? (
            <HStack gap={3} vAlign="end" wrap="wrap">
              <SegmentedControl
                label="Discount as"
                size="sm"
                value={draft.discountMode}
                onChange={(v) => set({ discountMode: v as 'amount' | 'percent' })}
              >
                <SegmentedControlItem value="amount" label={symbol} />
                <SegmentedControlItem value="percent" label="%" />
              </SegmentedControl>
              <TextInput
                label="Discount"
                inputMode="decimal"
                placeholder="0"
                value={draft.discount}
                onChange={(discount) => set({ discount })}
                status={err(errors.discount)}
              />
            </HStack>
          ) : null}
          {showReason ? (
            <Selector
              label="Reason"
              description="Required when the price or discount changes. Recorded in the audit log."
              value={draft.reason}
              onChange={(v) => set({ reason: (v ?? '') as PriceChangeReason | '' })}
              options={PRICE_CHANGE_REASONS}
              status={err(errors.reason)}
            />
          ) : null}
          {showReason && draft.reason === 'OTHER' ? (
            <TextInput label="Why?" value={draft.note} onChange={(note) => set({ note })} status={err(errors.note)} />
          ) : null}
          {plan.previewTotalMinor !== null && (plan.priceChanged || plan.discountChanged) ? (
            <Text aria-live="polite" weight="medium">{`New line total ${money(plan.previewTotalMinor)}`}</Text>
          ) : null}
          <Footer>
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton label="Save item" variant="primary" type="submit" isLoading={save.isPending} />
          </Footer>
        </VStack>
      </form>
    </Dialog>
  );
}

// ---------- Remove a service with its parts ----------

export function RemoveServiceDialog({
  item,
  parts,
  isPending,
  onClose,
  onRemove,
}: {
  item: TicketItem;
  parts: TicketItem[];
  isPending: boolean;
  onClose: () => void;
  onRemove: (withIncluded: boolean) => void;
}) {
  const [withParts, setWithParts] = useState(true);
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title={`Remove ${item.description}?`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <CheckboxInput
          label={`Also remove the ${parts.length === 1 ? 'part' : `${parts.length} parts`} added with it`}
          description={parts.map((p) => p.description).join(' · ')}
          value={withParts}
          onChange={setWithParts}
        />
        <Footer>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton label="Remove" variant="destructive" isLoading={isPending} onClick={() => onRemove(withParts)} />
        </Footer>
      </VStack>
    </Dialog>
  );
}

// ---------- Custom line ----------

export function CustomLineDialog({
  ticketId,
  items,
  onClose,
  onAdded,
  onStale,
}: {
  ticketId: string;
  items: TicketItemsResponse;
  onClose: () => void;
  onAdded: (r: TicketItemsResponse, name: string) => void;
  onStale: () => void;
}) {
  const { shop } = useSession();
  const [description, setDescription] = useState('');
  const [price, setPrice] = useState('');
  const [taxClass, setTaxClass] = useState<TaxClass>('SERVICES');
  const [warrantyDays, setWarrantyDays] = useState<number | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const minor = parseMajorAmount(price, items.currency);
  const errors = {
    description: !description.trim() ? 'Enter a description' : undefined,
    price: minor === null ? 'Enter a price' : undefined,
  };
  const add = useMutation({
    mutationFn: () => {
      const body: AddTicketItemInput = {
        itemsVersion: items.itemsVersion,
        item: {
          kind: 'CUSTOM',
          description: description.trim(),
          unitPrice: { amountMinor: minor!, currency: items.currency },
          taxClass,
          ...(warrantyDays ? { warrantyDays } : {}),
        },
        quantity: 1,
      };
      return apiFetch(apiPath(QUOTE_PATHS.items, { id: ticketId }), TicketItemsResponse, { method: 'POST', json: body });
    },
    onSuccess: (r) => onAdded(r, description.trim()),
    onError: (e) => {
      if (hasErrorCode(e, 'STALE_RECORD')) onStale();
      setServerError(hasErrorCode(e, 'STALE_RECORD') ? 'The quote changed. Reloaded. Add the line again.' : errorMessage(e));
    },
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Custom line" onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Custom line"
        onSubmit={(e) => {
          e.preventDefault();
          setShowErrors(true);
          if (!errors.description && !errors.price) add.mutate();
        }}
      >
        <VStack gap={4} padding={6}>
          {serverError ? <Banner status="error" title={serverError} /> : null}
          <Text color="secondary">For work that isn’t in your price list. It’s marked “Custom” on the quote.</Text>
          <TextInput
            label="Description"
            value={description}
            onChange={setDescription}
            status={showErrors ? err(errors.description) : undefined}
          />
          <InputGroup label="Price" description={priceModeLabel(items.pricesIncludeTax, shop.country)} status={showErrors ? err(errors.price) : undefined}>
            <InputGroupText>{CURRENCY_SYMBOL[items.currency]}</InputGroupText>
            <TextInput label="Price" isLabelHidden inputMode="decimal" value={price} onChange={setPrice} />
          </InputGroup>
          <VStack gap={1}>
            <SegmentedControl label="Tax" size="sm" value={taxClass} onChange={(v) => setTaxClass(v as TaxClass)}>
              {customLineTaxChoices(items.canDiscount).map((c) => (
                <SegmentedControlItem key={c.value} value={c.value} label={c.label} />
              ))}
            </SegmentedControl>
            {items.canDiscount ? null : (
              <Text type="supporting" color="secondary">
                Ask a manager to add a tax-exempt line.
              </Text>
            )}
          </VStack>
          <NumberInput
            label="Warranty days"
            isOptional
            isIntegerOnly
            min={0}
            max={730}
            value={warrantyDays ?? undefined}
            onChange={(v) => setWarrantyDays(v ?? null)}
            description={warrantyDays ? 'Printed on the receipt with its end date' : 'No warranty'}
          />
          <Footer>
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton label="Add line" variant="primary" type="submit" isLoading={add.isPending} />
          </Footer>
        </VStack>
      </form>
    </Dialog>
  );
}

// ---------- Send quote ----------

export function SendQuoteDialog({
  ticket,
  items,
  onClose,
  onSent,
  onTurnEstimate,
}: {
  ticket: TicketDetail;
  items: TicketItemsResponse;
  onClose: () => void;
  onSent: (r: SendQuoteResponse) => void;
  onTurnEstimate: () => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const showToast = useToast();
  const [channel, setChannel] = useState<string | null>(null);
  const apiChannel = channel && channel !== 'COPY' ? channel : null;
  const preview = useQuoteSendPreview(ticket.id, apiChannel);
  const [sendAt, setSendAt] = useState<'now' | 'quiet_end'>('quiet_end');
  const [error, setError] = useState<string | null>(null);
  const p = preview.data;
  const compose = p?.compose;
  const effective = channel ?? compose?.defaultChannel ?? 'COPY';
  const pick = compose?.channels.find((c) => c.channel === effective) ?? null;
  const delivery = pick?.delivery ?? null;
  const nextLabel = `Q${(items.quote.latestRevision?.number ?? 0) + 1}`;
  const scheduled = !!compose?.quietHours.active && sendAt === 'quiet_end' && delivery !== 'MANUAL';

  const send = useMutation({
    mutationFn: async () => {
      const pending = delivery === 'MANUAL' ? openPendingTab() : null;
      const body: SendQuoteInput =
        effective === 'COPY'
          ? { itemsVersion: p!.itemsVersion, copyOnly: true }
          : { itemsVersion: p!.itemsVersion, channel: effective as 'SMS' | 'WHATSAPP' | 'EMAIL', sendAt };
      try {
        const r = await apiFetch(apiPath(QUOTE_PATHS.send, { id: ticket.id }), SendQuoteResponse, { method: 'POST', json: body });
        if (pending && r.messageId) {
          const list = await apiFetch(apiPath(MESSAGING_PATHS.ticketMessages, { id: ticket.id }), TicketMessageListResponse);
          const url = list.items.find((m) => m.id === r.messageId)?.manualSendUrl;
          if (url) {
            pending.location.href = url;
            await apiFetch(apiPath(MESSAGING_PATHS.markSent, { id: r.messageId }), TicketMessage, { method: 'POST' }).catch(() => undefined);
          } else pending.close();
        }
        return r;
      } catch (e) {
        pending?.close();
        throw e;
      }
    },
    onSuccess: async (r) => {
      if (effective === 'COPY') {
        await navigator.clipboard?.writeText(r.approvalUrl).catch(() => undefined);
        showToast({ body: `Quote ${r.revision.label} created. Link copied.` });
      } else if (delivery === 'MANUAL') showToast({ body: 'Marked as sent from WhatsApp' });
      else showToast({ body: scheduled ? `Quote ${r.revision.label} will be sent at the end of quiet hours` : `Quote ${r.revision.label} sent` });
      onSent(r);
    },
    onError: (e) => setError(hasErrorCode(e, 'STALE_RECORD') ? 'The quote changed while this was open. Check it and send again.' : errorMessage(e, { channel: effective })),
  });

  const validDays = DEFAULT_QUOTE_VALIDITY_DAYS;
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={600}>
      <DialogHeader title={`Send quote ${nextLabel}`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        {preview.isPending ? (
          <VStack gap={3} aria-busy="true" aria-label="Loading">
            <Skeleton height={24} />
            <Skeleton height={120} index={1} />
          </VStack>
        ) : preview.isError || !p || !compose ? (
          <Banner status="error" title="Couldn't prepare the quote." description={errorMessage(preview.error)} />
        ) : p.blockedBy === 'QUOTE_EMPTY' && p.source === 'estimate' ? (
          <VStack gap={3}>
            <Text weight="medium">Customers approve an itemised quote</Text>
            <Text color="secondary">Turn the estimate into a line first; you can send it straight after.</Text>
            <Footer>
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button label="Turn estimate into a line and continue" variant="primary" onClick={onTurnEstimate} />
            </Footer>
          </VStack>
        ) : (
          <>
            {error ? <Banner status="error" title={error} /> : null}
            <HStack gap={4} hAlign="between" wrap="wrap">
              <Text>{`${p.lines.length} ${p.lines.length === 1 ? 'item' : 'items'} · Total ${money(p.totals.totalMinor)}`}</Text>
              <Text color="secondary">{`Valid until ${formatShortDate(p.validUntil, shop)}`}</Text>
            </HStack>
            <ChannelRadios compose={compose} value={effective} onChange={setChannel} withCopyLink />
            {effective !== 'COPY' ? <MessagePreview preview={compose.preview} isLoading={preview.isFetching} /> : null}
            {effective === 'SMS' ? <SmsCountFor preview={compose.preview} compose={compose} /> : null}
            <QuotaNotice compose={compose} channel={effective} />
            <QuietHoursNotice compose={compose} channel={effective} delivery={delivery} sendAt={sendAt} onSendAtChange={setSendAt} />
            <Text type="supporting" color="secondary">
              {`Changing items later marks this quote out of date. Quotes are valid for ${validDays} days unless your settings say otherwise.`}
            </Text>
            <Footer>
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button
                label={sendLabel(effective, delivery, scheduled, compose.quietHours.endsAt ? formatDayTime(compose.quietHours.endsAt, shop) : null)}
                variant="primary"
                isDisabled={!p.canSend}
                isLoading={send.isPending}
                onClick={() => {
                  setError(null);
                  send.mutate();
                }}
              />
            </Footer>
          </>
        )}
      </VStack>
    </Dialog>
  );
}

// ---------- Record approval ----------

export function RecordApprovalDialog({
  ticket,
  items,
  onClose,
  onRecorded,
}: {
  ticket: TicketDetail;
  items: TicketItemsResponse;
  onClose: () => void;
  onRecorded: (r: RecordDecisionResponse) => void;
}) {
  const money = useMoney();
  const terms = useCurrentTerms();
  const [decision, setDecision] = useState<'APPROVED' | 'DECLINED'>('APPROVED');
  const [channel, setChannel] = useState<'PHONE' | 'IN_PERSON'>('PHONE');
  const [note, setNote] = useState('');
  const [signer, setSigner] = useState(ticket.customer.erased ? '' : ticket.customer.displayName);
  const [signed, setSigned] = useState(false);
  const [showErrors, setShowErrors] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pad = useRef<SignaturePadHandle>(null);
  const target = decisionTarget(items.quote);
  const total = money(items.totals.totalMinor);
  const noteError = note.trim().length < 3 ? 'Add a short note' : undefined;
  const record = useMutation({
    mutationFn: async () => {
      let signature: RecordQuoteDecisionInput['signature'];
      if (channel === 'IN_PERSON' && signed && decision === 'APPROVED') {
        const png = await pad.current?.toPng();
        if (png) signature = { stagedId: (await uploadStagedSignature(png)).stagedId, signerName: signer.trim() || ticket.customer.displayName };
      }
      const body: RecordQuoteDecisionInput = { ...target, decision, channel, note: note.trim(), ...(signature ? { signature } : {}) };
      return apiFetch(apiPath(QUOTE_PATHS.decision, { id: ticket.id }), RecordDecisionResponse, { method: 'POST', json: body });
    },
    onSuccess: onRecorded,
    onError: (e) => setError(errorMessage(e)),
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Record the customer’s answer" onOpenChange={(o) => !o && onClose()} />
      <form
        noValidate
        aria-label="Record the customer’s answer"
        onSubmit={(e) => {
          e.preventDefault();
          setShowErrors(true);
          if (!noteError) record.mutate();
        }}
      >
        <VStack gap={4} padding={6}>
          {error ? <Banner status="error" title={error} /> : null}
          {'itemsVersion' in target ? (
            <Text color="secondary">{`This records ${decision === 'APPROVED' ? 'approval' : 'a decline'} of the current items, ${total}.`}</Text>
          ) : null}
          <SegmentedControl label="Decision" value={decision} onChange={(v) => setDecision(v as 'APPROVED' | 'DECLINED')}>
            <SegmentedControlItem value="APPROVED" label={`Approved ${total}`} />
            <SegmentedControlItem value="DECLINED" label="Declined" />
          </SegmentedControl>
          <SegmentedControl label="How" size="sm" value={channel} onChange={(v) => setChannel(v as 'PHONE' | 'IN_PERSON')}>
            <SegmentedControlItem value="PHONE" label="By phone" />
            <SegmentedControlItem value="IN_PERSON" label="In person" />
          </SegmentedControl>
          <TextArea
            label="Note"
            description="Who you spoke to and what they said"
            value={note}
            maxLength={200}
            onChange={setNote}
            status={showErrors ? err(noteError) : undefined}
          />
          {channel === 'IN_PERSON' && decision === 'APPROVED' ? (
            <>
              <TextInput label="Signer name" value={signer} onChange={setSigner} />
              <SignaturePad
                label="Customer signature (optional)"
                description={`Customer signs to approve.${terms.data ? ` Linked to repair terms version ${terms.data.number}.` : ''}`}
                height={160}
                handleRef={pad}
                onChange={(s) => setSigned(!s.isEmpty && s.isLongEnough)}
              />
            </>
          ) : null}
          <Footer>
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <WriteButton label="Record" variant="primary" type="submit" isLoading={record.isPending} />
          </Footer>
        </VStack>
      </form>
    </Dialog>
  );
}

// ---------- Revisions ----------

export function RevisionsDialog({ ticketId, onClose }: { ticketId: string; onClose: () => void }) {
  const { me, shop } = useSession();
  const money = useMoney();
  const q = useQuoteRevisions(ticketId);
  const [selected, setSelected] = useState<string | null>(null);
  const list = q.data?.items ?? [];
  const current: QuoteRevision | undefined = list.find((r) => r.id === selected) ?? list[0];
  const canSeeIp = me.permissions.includes('customers.export_delete');
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} width={720}>
      <DialogHeader title="Quote revisions" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        {q.isPending ? (
          <Skeleton height={120} />
        ) : q.isError ? (
          <Banner status="error" title="Couldn't load the revisions." description={errorMessage(q.error)} />
        ) : list.length === 0 ? (
          <EmptyState isCompact title="No revisions yet" description="A revision is made each time a quote is sent or a decision recorded." />
        ) : (
          <>
            <List hasDividers aria-label="Revisions">
              {list.map((r) => (
                <ListItem
                  key={r.id}
                  label={r.label}
                  description={revisionSummary(r, money, (iso) => formatDayTime(iso, shop))}
                  isSelected={current?.id === r.id}
                  onClick={() => setSelected(r.id)}
                />
              ))}
            </List>
            {current ? (
              <VStack gap={3} as="section" aria-label={`${current.label} details`}>
                <LinesTable lines={current.lines} money={money} locale={shop.locale} isEditable={false} label={`${current.label} items`} />
                <HStack hAlign="end">
                  <TotalsBlock totals={current.totals} money={money} locale={shop.locale} />
                </HStack>
                {current.decision ? (
                  <Text color="secondary">
                    {[
                      current.decision.decision === 'APPROVED' ? 'Approved' : 'Declined',
                      { LINK: 'by link', PHONE: 'by phone', IN_PERSON: 'in person' }[current.decision.channel],
                      current.decision.via ? `(via ${current.decision.via.toLowerCase()})` : null,
                      current.decision.signerName,
                      formatDayTime(current.decision.createdAt, shop),
                      canSeeIp && current.decision.ip ? `IP ${current.decision.ip}` : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                ) : null}
                {current.decision?.reason ? <Text>{current.decision.reason}</Text> : null}
              </VStack>
            ) : null}
          </>
        )}
        <Footer>
          <Button label="Close" variant="secondary" onClick={onClose} />
        </Footer>
      </VStack>
    </Dialog>
  );
}
