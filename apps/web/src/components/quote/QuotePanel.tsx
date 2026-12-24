'use client';

/*
 * Quote panel on the ticket (spec sprint3 §3, prototyped at /prototype/quote): lines from the price
 * list or custom, quantity, Edit line (price/discount with pos.discount, live preview via the
 * contracts' computeLine only, R1), totals, quote state, Send quote, Record approval, revisions.
 * Every amount shown is the API's (TicketItemsResponse); writes put the response in the cache.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { LockClosedIcon, PaperAirplaneIcon, PlusIcon, ShieldCheckIcon } from '@heroicons/react/24/outline';
import { WarrantyRepairDialog } from '@/components/sales/WarrantyRepairDialog';
import {
  MAX_TICKET_LINES,
  PUBLIC_PATHS,
  PublicLinkResponse,
  QUOTE_PATHS,
  TicketItemsResponse,
  type AddTicketItemInput,
  type TicketDetail,
  type TicketItem,
  type TicketItemSource,
  type UpdateTicketItemInput,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { LoadError } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { ShortcutHint } from '@/components/ui/ShortcutHint';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { quoteStrip, sendQuoteLabel } from '@/lib/quote';
import { useSession } from '@/lib/shop-context';
import { apiPath, qk3, useSetItems, useTicketItems } from '@/lib/sprint3-queries';
import { formatShortDate, formatTime } from '@/lib/timezone';
import { ReturnToStockDialog, marginText, RemoveWithStockDialog, insufficientStockText, isConsumed, useStockWarningToasts } from './QuoteStock';
import { LinesTable, QuoteStatusStrip, TotalsBlock } from './QuoteParts';
import {
  CustomLineDialog,
  EditLineDialog,
  RecordApprovalDialog,
  RevisionsDialog,
  SendQuoteDialog,
} from './QuoteDialogs';
import { ServicePicker, sourceOf, type PickerOption } from './ServicePicker';
import { WriteButton } from '@/components/billing/BillingBanner';

type Dialog =
  | { kind: 'edit'; item: TicketItem }
  | { kind: 'remove'; item: TicketItem }
  | { kind: 'return-qty'; item: TicketItem; quantity: number }
  | { kind: 'return-remove'; item: TicketItem }
  | { kind: 'custom' | 'send' | 'record' | 'revisions' | 'warranty' }
  | null;

export function useMoney() {
  const { shop } = useSession();
  return (minor: number) => formatMoney(minor, { currency: shop.currency, locale: shop.locale });
}

export function QuotePanel({
  ticket,
  isDialogOpen,
  onCancelTicket,
}: {
  ticket: TicketDetail;
  /** Another dialog is open on the page: the I shortcut stays off. */
  isDialogOpen: boolean;
  onCancelTicket?: () => void;
}) {
  const { shop } = useSession();
  const can = useCan();
  const showToast = useToast();
  const client = useQueryClient();
  const money = useMoney();
  const query = useTicketItems(ticket.id);
  const setItemsOnly = useSetItems(ticket.id);
  const stockToasts = useStockWarningToasts();
  const setItems = (r: TicketItemsResponse) => {
    setItemsOnly(r);
    stockToasts(r.warnings);
  };
  const [dialog, setDialog] = useState<Dialog>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const addRef = useRef<HTMLElement>(null);
  const data = query.data;
  const isEditable = !!data?.canEdit;

  useHotkeys([
    {
      keys: 'i',
      onPress: () => addRef.current?.querySelector<HTMLInputElement>('input')?.focus(),
      isDisabled: !isEditable || isDialogOpen || dialog !== null,
    },
  ]);

  const onWriteError = (err: unknown) => {
    if (hasErrorCode(err, 'STALE_RECORD')) {
      void query.refetch();
      showToast({ body: 'The quote changed. Reloaded.', type: 'info' });
      return;
    }
    showToast({ body: errorMessage(err), type: 'error' });
  };

  const add = useMutation({
    mutationFn: (item: TicketItemSource) => {
      const body: AddTicketItemInput = { itemsVersion: data!.itemsVersion, item, quantity: 1 };
      return apiFetch(apiPath(QUOTE_PATHS.items, { id: ticket.id }), TicketItemsResponse, { method: 'POST', json: body });
    },
  });

  const addFromPicker = (o: PickerOption) => {
    add.mutate(sourceOf(o), {
      onSuccess: (r) => {
        setItems(r);
        const included = o.auxiliaryData.kind === 'SERVICE' ? r.items.length - (data?.items.length ?? 0) - 1 : 0;
        showToast({
          body: included > 0 ? `Added ${o.label} with ${included} included ${included === 1 ? 'part' : 'parts'}` : `Added ${o.label}`,
        });
        for (const p of r.skippedParts ?? []) showToast({ body: `Part '${p.name}' is archived and was not added`, type: 'info' });
      },
      onError: (err) => {
        const short = insufficientStockText(err, o.label);
        if (short) showToast({ body: short, type: 'error' });
        else onWriteError(err);
      },
    });
  };

  const patch = useMutation({
    mutationFn: ({ itemId, body }: { itemId: string; body: Omit<UpdateTicketItemInput, 'itemsVersion'> }) =>
      apiFetch(apiPath(QUOTE_PATHS.item, { id: ticket.id, itemId }), TicketItemsResponse, {
        method: 'PATCH',
        json: { ...body, itemsVersion: data!.itemsVersion },
      }),
  });

  const saveQuantity = (line: { id: string }, quantity: number, returnToStock?: boolean) => {
    if (!data) return;
    const key = qk3.items(shop.id, ticket.id);
    const before = data;
    const item = data.items.find((i) => i.id === line.id);
    // Optimistic (§0.2) for untracked lines; a consumed line waits for the server (its stock moves, TP2).
    if (!item || !isConsumed(item)) client.setQueryData(key, { ...data, items: data.items.map((i) => (i.id === line.id ? { ...i, quantity } : i)) });
    setSavingId(line.id);
    patch.mutate(
      { itemId: line.id, body: { quantity, ...(returnToStock === undefined ? {} : { returnToStock }) } },
      {
        onSuccess: (r) => {
          setItems(r);
          setDialog(null);
        },
        onError: (err) => {
          client.setQueryData(key, before);
          setDialog(null);
          const short = insufficientStockText(err, item?.description ?? 'this part');
          if (short) showToast({ body: short, type: 'error' });
          else onWriteError(err);
        },
        onSettled: () => setSavingId(null),
      },
    );
  };

  const changeQuantity = (line: { id: string }, quantity: number) => {
    const item = data?.items.find((i) => i.id === line.id);
    // TP2.2: lowering a consumed line asks whether the difference goes back on the shelf.
    if (item && isConsumed(item) && quantity < item.quantity) setDialog({ kind: 'return-qty', item, quantity });
    else saveQuantity(line, quantity);
  };

  const remove = useMutation({
    mutationFn: ({
      item,
      withIncluded,
      returnToStock,
      returnLineIds,
    }: {
      item: TicketItem;
      withIncluded: boolean;
      returnToStock?: boolean;
      returnLineIds?: string[];
    }) =>
      apiFetch(
        apiPath(QUOTE_PATHS.item, { id: ticket.id, itemId: item.id }, { withIncluded: String(withIncluded) }),
        TicketItemsResponse,
        {
          method: 'DELETE',
          json: {
            itemsVersion: data!.itemsVersion,
            ...(returnToStock === undefined ? {} : { returnToStock }),
            ...(returnLineIds ? { returnLineIds } : {}),
          },
        },
      ),
    onSuccess: (r, v) => {
      setItems(r);
      setDialog(null);
      showToast({ body: `Removed ${v.item.description}` });
    },
    onError: onWriteError,
  });

  const fromEstimate = useMutation({
    mutationFn: () =>
      apiFetch(apiPath(QUOTE_PATHS.fromEstimate, { id: ticket.id }), TicketItemsResponse, {
        method: 'POST',
        json: { itemsVersion: data!.itemsVersion },
      }),
    onSuccess: (r) => {
      setItems(r);
      showToast({
        body: `Estimate turned into a line. Original estimate ${r.quote.estimate ? money(r.quote.estimate.amountMinor) : ''} kept in the history.`,
      });
    },
    onError: onWriteError,
  });

  const copyLink = useMutation({
    mutationFn: () => apiFetch(apiPath(PUBLIC_PATHS.copyLink, { id: ticket.id }), PublicLinkResponse, { method: 'POST' }),
    onSuccess: async (r) => {
      const url = r.url.includes('#') ? r.url : `${r.url}#quote`;
      await navigator.clipboard?.writeText(url).catch(() => undefined);
      showToast({ body: 'Approval link copied' });
    },
    onError: (err) => showToast({ body: errorMessage(err), type: 'error' }),
  });

  if (query.isPending)
    return (
      <Card padding={5}>
        <VStack gap={4} aria-busy="true" aria-label="Loading quote">
          <Heading level={2}>Quote</Heading>
          <Skeleton height={36} />
          <Skeleton height={36} index={1} />
          <Skeleton height={36} index={2} />
        </VStack>
      </Card>
    );
  if (query.isError || !data)
    return (
      <Card padding={5}>
        <VStack gap={2} as="section" aria-label="Quote">
          <LoadError error={query.error} onRetry={() => void query.refetch()} title="Couldn't load the quote." />
        </VStack>
      </Card>
    );

  const q = data.quote;
  const lines = data.items;
  const isClosed = ticket.status.category === 'CLOSED';
  const isLocked = !data.canEdit && isClosed;
  const strip = quoteStrip(q, money, (iso) => formatTime(iso, shop), (iso) => formatShortDate(iso, shop));
  const isFull = lines.length >= MAX_TICKET_LINES;
  const total = data.totals.totalMinor;
  const canSend = isEditable && lines.length > 0;
  const rev = q.latestRevision;
  const more: DropdownMenuOption[] = [
    {
      label: 'Revisions',
      description: rev ? `Q1–${rev.label}` : 'None sent yet',
      isDisabled: !rev,
      onClick: () => setDialog({ kind: 'revisions' }),
    },
    {
      label: 'Copy approval link',
      description: 'Share it by phone or in person',
      isDisabled: !rev || rev.state !== 'PENDING',
      onClick: () => copyLink.mutate(),
    },
  ];

  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="quote-heading">
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <HStack gap={3} vAlign="center" wrap="wrap">
            <Heading level={2} id="quote-heading">
              Quote
            </Heading>
            <QuoteStatusStrip state={strip.state} text={strip.text} isOutOfDate={q.isOutOfDate} />
          </HStack>
          <HStack gap={2} wrap="wrap">
            {canSend ? (
              <>
                <Button
                  label={sendQuoteLabel(q)}
                  variant={rev?.state === 'PENDING' && !q.isOutOfDate ? 'secondary' : 'primary'}
                  icon={<Icon icon={PaperAirplaneIcon} />}
                  isDisabled={total === 0}
                  tooltip={total === 0 ? 'Nothing to approve: the total is 0' : undefined}
                  onClick={() => setDialog({ kind: 'send' })}
                />
                <WriteButton label="Record approval" isDisabled={total === 0} onClick={() => setDialog({ kind: 'record' })} />
              </>
            ) : null}
            <MoreMenu label="More quote actions" alignment="end" items={more} />
          </HStack>
        </HStack>

        {q.isOutOfDate && rev && q.outOfDateFromTotalMinor !== null && !isLocked ? (
          <Banner
            status="warning"
            title={`Changed since ${rev.label} was ${q.outOfDateSince === 'approved' ? 'approved' : 'sent'}`}
            description={`${money(q.outOfDateFromTotalMinor)} → ${money(total)}. Work can carry on; send the updated quote or record the customer's OK.`}
          />
        ) : null}
        {q.declinedAt && rev?.state === 'DECLINED' && !isLocked ? (
          <Banner
            status="error"
            title="Quote declined"
            description={rev.decision?.reason ?? undefined}
            endContent={
              isEditable ? (
                <HStack gap={2}>
                  <WriteButton label="Send updated quote" size="sm" onClick={() => setDialog({ kind: 'send' })} isDisabled={total === 0} />
                  {onCancelTicket && can('tickets.cancel') ? (
                    <WriteButton label="Cancel ticket" size="sm" variant="ghost" onClick={onCancelTicket} />
                  ) : null}
                </HStack>
              ) : undefined
            }
          />
        ) : null}
        {isLocked ? (
          <Banner
            status="info"
            icon={<Icon icon={LockClosedIcon} />}
            title="Pricing is locked"
            description={
              ticket.status.systemRole === 'COLLECTED'
                ? 'This ticket is collected. Reopen it (within 7 days) to change the quote.'
                : 'This ticket is closed. Reopen it (within 7 days) to change the quote.'
            }
          />
        ) : null}

        {q.source === 'estimate' && q.estimate ? (
          <Card variant="muted" padding={4}>
            <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
              <VStack gap={0.5}>
                <Text weight="medium">{`Estimate (approximate): ${money(q.estimate.amountMinor)}`}</Text>
                <Text type="supporting" color="secondary">
                  Customers approve an itemised quote. Turn this estimate into a line, or add services from your price list.
                </Text>
              </VStack>
              {isEditable ? (
                <Button label="Turn estimate into a line" isLoading={fromEstimate.isPending} onClick={() => fromEstimate.mutate()} />
              ) : null}
            </HStack>
          </Card>
        ) : null}

        {isEditable ? (
          <HStack gap={2} vAlign="end" wrap="wrap">
            <VStack ref={addRef} gap={1}>
              <ServicePicker
                deviceId={ticket.device.id}
                issueCodes={ticket.issues.flatMap((i) => (i.code ? [i.code] : []))}
                canSeeParts={can('inventory.view')}
                canManagePriceList={can('pricelist.manage')}
                money={money}
                modelHint={ticket.device.model.split(' ').slice(-1)[0]}
                isFull={isFull}
                isDisabled={add.isPending}
                onPick={addFromPicker}
              />
            </VStack>
            <Button
              label="Custom line"
              icon={<Icon icon={PlusIcon} />}
              isDisabled={isFull}
              onClick={() => setDialog({ kind: 'custom' })}
            />
            {ticket.warrantyOf && can('tickets.edit') ? (
              <WriteButton
                label="Add warranty repair"
                variant="secondary"
                icon={<Icon icon={ShieldCheckIcon} />}
                isDisabled={isFull}
                onClick={() => setDialog({ kind: 'warranty' })}
              />
            ) : null}
            <ShortcutHint keys="i" label="Add item" />
          </HStack>
        ) : null}

        {lines.length === 0 ? (
          q.source === 'estimate' ? null : (
            <EmptyState isCompact title="No items yet" description="Add a service from your price list, or a custom line." />
          )
        ) : (
          <>
            <LinesTable
              lines={lines}
              money={money}
              locale={shop.locale}
              isEditable={isEditable}
              savingId={savingId}
              onQuantity={changeQuantity}
              onEdit={(l) => setDialog({ kind: 'edit', item: l as TicketItem })}
              onRemove={(l) => {
                const item = l as TicketItem;
                if (lines.some((x) => x.parentItemId === item.id)) setDialog({ kind: 'remove', item });
                else if (isConsumed(item)) setDialog({ kind: 'return-remove', item });
                else remove.mutate({ item, withIncluded: true });
              }}
            />
            <HStack hAlign="end">
              <TotalsBlock totals={data.totals} money={money} locale={shop.locale} />
            </HStack>
            {data.quote.margin ? (
              <HStack hAlign="end">
                <Text type="supporting" color="secondary" hasTabularNumbers>
                  {marginText(data.quote.margin, money)}
                </Text>
              </HStack>
            ) : null}
          </>
        )}
        {q.source === 'lines' && q.estimate ? (
          <Text type="supporting" color="secondary">{`Original estimate ${money(q.estimate.amountMinor)}`}</Text>
        ) : null}
      </VStack>

      {dialog?.kind === 'edit' ? (
        <EditLineDialog
          ticketId={ticket.id}
          items={data}
          item={dialog.item}
          onClose={() => setDialog(null)}
          onSaved={(r) => {
            setItems(r);
            setDialog(null);
            showToast({ body: 'Item saved' });
          }}
          onStale={() => void query.refetch()}
        />
      ) : null}
      {dialog?.kind === 'remove' ? (
        <RemoveWithStockDialog
          item={dialog.item}
          parts={lines.filter((x) => x.parentItemId === dialog.item.id) as TicketItem[]}
          isPending={remove.isPending}
          onClose={() => setDialog(null)}
          onRemove={(withIncluded, returnLineIds) => remove.mutate({ item: dialog.item, withIncluded, returnLineIds })}
        />
      ) : null}
      {dialog?.kind === 'return-qty' ? (
        <ReturnToStockDialog
          title={`Change ${dialog.item.description} to ${dialog.quantity}?`}
          quantity={dialog.item.quantity - dialog.quantity}
          name={dialog.item.description}
          isPending={patch.isPending}
          onClose={() => setDialog(null)}
          onChoose={(returnToStock) => saveQuantity(dialog.item, dialog.quantity, returnToStock)}
        />
      ) : null}
      {dialog?.kind === 'return-remove' ? (
        <ReturnToStockDialog
          title={`Remove ${dialog.item.description}?`}
          quantity={dialog.item.stock.stockedQuantity}
          name={dialog.item.description}
          isPending={remove.isPending}
          onClose={() => setDialog(null)}
          onChoose={(returnToStock) => remove.mutate({ item: dialog.item, withIncluded: true, returnToStock })}
        />
      ) : null}
      {dialog?.kind === 'warranty' && ticket.warrantyOf ? (
        <WarrantyRepairDialog
          ticketId={ticket.id}
          originalLabel={ticket.warrantyOf.numberLabel}
          lines={ticket.warrantyOf.coveredLines ?? []}
          itemsVersion={data.itemsVersion}
          money={money}
          onClose={() => setDialog(null)}
          onAdded={(r, l) => {
            setItems(r);
            setDialog(null);
            showToast({ body: `${l.description} added at no charge` });
          }}
        />
      ) : null}
      {dialog?.kind === 'custom' ? (
        <CustomLineDialog
          ticketId={ticket.id}
          items={data}
          onClose={() => setDialog(null)}
          onAdded={(r, name) => {
            setItems(r);
            setDialog(null);
            showToast({ body: `Added ${name}` });
          }}
          onStale={() => void query.refetch()}
        />
      ) : null}
      {dialog?.kind === 'send' ? (
        <SendQuoteDialog
          ticket={ticket}
          items={data}
          onClose={() => setDialog(null)}
          onSent={(r) => {
            setItems(r.items);
            setDialog(null);
          }}
          onTurnEstimate={() => fromEstimate.mutate()}
        />
      ) : null}
      {dialog?.kind === 'record' ? (
        <RecordApprovalDialog
          ticket={ticket}
          items={data}
          onClose={() => setDialog(null)}
          onRecorded={(r) => {
            setItems(r.items);
            setDialog(null);
            showToast({ body: `${r.revision.label} ${r.revision.state === 'APPROVED' ? 'approved' : 'declined'}` });
          }}
        />
      ) : null}
      {dialog?.kind === 'revisions' ? <RevisionsDialog ticketId={ticket.id} onClose={() => setDialog(null)} /> : null}
    </Card>
  );
}
