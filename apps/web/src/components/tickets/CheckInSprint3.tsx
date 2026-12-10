'use client';

/*
 * Check-in additions (spec sprint3 §4): Quote lines (list prices; the API prices them on create),
 * Photos (staged uploads, R3; Create never waits), Signature (customer view), and the updates line.
 * All optional: ⌘↵ still creates from anywhere and the returning path gains no keystrokes (§13).
 */

import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Text } from '@astryxdesign/core/Text';
import { Thumbnail } from '@astryxdesign/core/Thumbnail';
import { VStack } from '@astryxdesign/core/VStack';
import { XMarkIcon } from '@heroicons/react/24/outline';
import {
  MAX_LINE_QUANTITY,
  MAX_TICKET_LINES,
  PRICING_PATHS,
  ServiceListResponse,
  STORAGE_PATHS,
  type IssueCode,
  type StagedUpload,
} from '@repairos/contracts';
import { useQuery } from '@tanstack/react-query';
import { useMemo, type Ref } from 'react';
import { ServicePicker, mergePickerResults, optionPriceMinor, sourceOf, type PickerOption } from '@/components/quote/ServicePicker';
import { UploadDropzone, type UploadDropzoneControl } from '@/components/ui/UploadDropzone';
import { apiFetch } from '@/lib/api';
import type { CheckInLine } from '@/lib/check-in';
import { stagedTransport } from '@/lib/photo-transport';
import { AnyBody, apiPath, useUpdateChannel } from '@/lib/sprint3-queries';
import { useShopId } from '@/lib/shop-context';

let lineSeq = 0;
export function lineFromOption(o: PickerOption): CheckInLine {
  return { key: `l${++lineSeq}`, source: sourceOf(o), label: o.label, unitPriceMinor: optionPriceMinor(o), quantity: 1 };
}

/** Services linked to the picked issues for this device (PL2.3): the picker's suggestions. */
export function useCheckInSuggestions(
  device: { id?: string | null; type?: string | null; brand?: string | null; model?: string | null } | null,
  issues: readonly IssueCode[],
) {
  const shopId = useShopId();
  const key = issues.join(',');
  return useQuery({
    queryKey: ['shop', shopId, 'pricelist', 'suggestions', device?.id ?? '', device?.type ?? '', device?.brand ?? '', device?.model ?? '', key],
    queryFn: async () =>
      mergePickerResults(
        (
          await apiFetch(
            apiPath(PRICING_PATHS.serviceSuggestions, {}, {
              deviceId: device?.id ?? undefined,
              deviceType: device?.id ? undefined : (device?.type ?? undefined),
              brand: device?.id ? undefined : (device?.brand ?? undefined),
              model: device?.id ? undefined : (device?.model ?? undefined),
              issueCode: key,
            }),
            ServiceListResponse,
          )
        ).items,
        [],
      ),
    enabled: issues.length > 0 && !!(device?.id || device?.model),
    staleTime: 60_000,
    retry: false,
  });
}

export function CheckInQuote({
  lines,
  onChange,
  device,
  issues,
  canSeeParts,
  canManagePriceList = false,
  money,
  priceMode,
  pickerRef,
}: {
  lines: readonly CheckInLine[];
  onChange: (lines: CheckInLine[]) => void;
  device: { id?: string | null; type: string; brand: string; model: string } | null;
  issues: readonly IssueCode[];
  canSeeParts: boolean;
  canManagePriceList?: boolean;
  money: (n: number) => string;
  priceMode: string;
  pickerRef?: Ref<HTMLElement>;
}) {
  const total = lines.reduce((s, l) => s + l.unitPriceMinor * l.quantity, 0);
  return (
    <VStack gap={3}>
      <VStack ref={pickerRef} gap={1}>
        <ServicePicker
          deviceId={device?.id ?? null}
          device={device}
          issueCodes={issues}
          canSeeParts={canSeeParts}
          canManagePriceList={canManagePriceList}
          money={money}
          modelHint={device?.model.split(' ').slice(-1)[0] ?? null}
          isFull={lines.length >= MAX_TICKET_LINES}
          width="100%"
          onPick={(o) => onChange([...lines, lineFromOption(o)])}
        />
      </VStack>
      {lines.length ? (
        <>
          <List density="compact" hasDividers aria-label="Quote lines">
            {lines.map((l) => (
              <ListItem
                key={l.key}
                label={<Text>{l.label}</Text>}
                description={<Text type="supporting" color="secondary">{l.unitPriceMinor === 0 ? 'Free' : `${money(l.unitPriceMinor)} each`}</Text>}
                endContent={
                  <HStack gap={2} vAlign="center">
                    <NumberInput
                      label={`Quantity of ${l.label}`}
                      isLabelHidden
                      size="sm"
                      min={1}
                      max={MAX_LINE_QUANTITY}
                      isIntegerOnly
                      value={l.quantity}
                      onChange={(q) => onChange(lines.map((x) => (x.key === l.key ? { ...x, quantity: q } : x)))}
                    />
                    <Text hasTabularNumbers>{money(l.unitPriceMinor * l.quantity)}</Text>
                    <Button
                      label={`Remove ${l.label}`}
                      size="sm"
                      variant="ghost"
                      isIconOnly
                      icon={<Icon icon={XMarkIcon} />}
                      onClick={() => onChange(lines.filter((x) => x.key !== l.key))}
                    />
                  </HStack>
                }
              />
            ))}
          </List>
          <Text weight="medium">{`Subtotal ${money(total)} (${priceMode})`}</Text>
          <Text type="supporting" color="secondary">
            At list price. Discounts, tax and the total are worked out on the ticket.
          </Text>
        </>
      ) : null}
    </VStack>
  );
}

export function CheckInPhotos({
  staged,
  onStaged,
  onRemove,
  onBusyChange,
  controlRef,
}: {
  staged: readonly StagedUpload[];
  onStaged: (s: StagedUpload) => void;
  onRemove: (stagedId: string) => void;
  onBusyChange: (busy: boolean) => void;
  controlRef: Ref<UploadDropzoneControl>;
}) {
  const transport = useMemo(() => stagedTransport('TICKET_PHOTO'), []);
  return (
    <VStack gap={3}>
      <UploadDropzone<StagedUpload>
        transport={transport}
        alreadyOnTicket={staged.length}
        onUploaded={onStaged}
        onBusyChange={onBusyChange}
        controlRef={controlRef}
        description="Photos upload in the background and attach when you create the ticket."
      />
      {staged.length ? (
        <HStack gap={2} wrap="wrap" aria-label="Photos ready to attach" role="list">
          {staged.map((s, i) => (
            <HStack key={s.stagedId} gap={1} vAlign="center" role="listitem">
              <Thumbnail src={s.thumb.url} alt={`Photo ${i + 1}`} label={`Photo ${i + 1}`} />
              <Button
                label={`Remove photo ${i + 1}`}
                size="sm"
                variant="ghost"
                isIconOnly
                icon={<Icon icon={XMarkIcon} />}
                onClick={() => {
                  onRemove(s.stagedId);
                  void apiFetch(apiPath(STORAGE_PATHS.stagedItem, { stagedId: s.stagedId }), AnyBody, { method: 'DELETE' }).catch(() => undefined);
                }}
              />
            </HStack>
          ))}
        </HStack>
      ) : null}
    </VStack>
  );
}

/** NT3: "Updates will go by WhatsApp to 0300 •••4567 · Don't send updates". */
export function UpdatesLine({
  customerId,
  muted,
  onMutedChange,
}: {
  customerId: string | null;
  muted: boolean;
  onMutedChange: (m: boolean) => void;
}) {
  const ch = useUpdateChannel(customerId);
  if (!customerId || !ch.data) return null;
  if (muted)
    return (
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Text type="supporting" color="secondary">
          Updates muted for this ticket
        </Text>
        <Link
          href="#"
          type="supporting"
          onClick={(e) => {
            e.preventDefault();
            onMutedChange(false);
          }}
        >
          Undo
        </Link>
      </HStack>
    );
  const d = ch.data;
  const text = !d.autoUpdatesEnabled
    ? 'Automatic updates are off for this shop'
    : d.channel
      ? `Updates will go by ${d.channel === 'WHATSAPP' ? 'WhatsApp' : d.channel === 'SMS' ? 'SMS' : 'email'}${d.toDisplay ? ` to ${d.toDisplay}` : ''}`
      : (d.blockedText ?? 'No way to send updates');
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Text type="supporting" color="secondary">
        {text}
      </Text>
      {d.autoUpdatesEnabled && d.channel ? (
        <Link
          href="#"
          type="supporting"
          onClick={(e) => {
            e.preventDefault();
            onMutedChange(true);
          }}
        >
          Don&apos;t send updates
        </Link>
      ) : null}
    </HStack>
  );
}
