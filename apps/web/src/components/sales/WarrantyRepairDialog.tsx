'use client';

/*
 * Add warranty repair (spec sprint5 §15.4): on a warranty ticket the Quote panel offers the original's covered lines.
 * ACTIVE lines are added free; EXPIRED / NONE / REFUNDED lines only with `pos.discount` (the API answers
 * WARRANTY_LINE_NOT_COVERED otherwise). POST /api/tickets/:id/items/warranty → the new items list.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { TicketItemsResponse, WarrantyLine } from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { useCan } from '@/components/RequirePermission';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { addWarrantyItem } from '@/lib/sales-api';
import { warrantyText } from '@/lib/sales-display';
import { useSession } from '@/lib/shop-context';
import { WriteButton } from '@/components/billing/BillingBanner';

const keyOf = (l: WarrantyLine) => l.invoiceLineId ?? l.ticketItemId ?? l.description;

export function WarrantyRepairDialog({
  ticketId,
  originalLabel,
  lines,
  itemsVersion,
  money,
  onClose,
  onAdded,
}: {
  ticketId: string;
  originalLabel: string;
  lines: WarrantyLine[];
  itemsVersion: number;
  money: (minor: number) => string;
  onClose: () => void;
  onAdded: (r: TicketItemsResponse, line: WarrantyLine) => void;
}) {
  const can = useCan();
  const { shop } = useSession();
  const addable = lines.filter((l) => l.invoiceLineId || l.ticketItemId);
  const firstActive = addable.find((l) => l.status === 'ACTIVE');
  const [choice, setChoice] = useState<string>(firstActive ? keyOf(firstActive) : '');
  const line = addable.find((l) => keyOf(l) === choice);
  const add = useMutation({
    mutationFn: (l: WarrantyLine) =>
      addWarrantyItem(ticketId, { itemsVersion, ...(l.invoiceLineId ? { fromInvoiceLineId: l.invoiceLineId } : { fromTicketItemId: l.ticketItemId! }) }),
    onSuccess: (r, l) => onAdded(r, l),
  });
  const close = (o: boolean) => !o && !add.isPending && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose="form" width={560}>
      <DialogHeader title="Add warranty repair" onOpenChange={close} />
      <VStack gap={4} padding={6}>
        {addable.length ? (
          <RadioList label={`Work covered on ${originalLabel}`} value={choice} onChange={setChoice}>
            {addable.map((l) => {
              const covered = l.status === 'ACTIVE';
              const allowed = covered || can('pos.discount');
              return (
                <RadioListItem
                  key={keyOf(l)}
                  value={keyOf(l)}
                  label={`${l.description} · ${money(l.priceMinor)}`}
                  description={
                    covered
                      ? warrantyText(l, shop.locale)
                      : allowed
                        ? `Not covered: adding it free is your choice. ${warrantyText(l, shop.locale)}`
                        : 'Not covered. Ask a manager to add it free.'
                  }
                  isDisabled={!allowed}
                />
              );
            })}
          </RadioList>
        ) : (
          <Text color="secondary">{`${originalLabel} has no work with a warranty.`}</Text>
        )}
        {add.isError ? (
          <Banner
            status="error"
            title={
              hasErrorCode(add.error, 'STALE_RECORD')
                ? 'The quote changed. Close and try again.'
                : hasErrorCode(add.error, 'WARRANTY_LINE_NOT_COVERED')
                  ? 'Not covered. Ask a manager to add it free.'
                  : errorMessage(add.error)
            }
          />
        ) : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={add.isPending} onClick={onClose} />
          <WriteButton label="Add free repair" variant="primary" isLoading={add.isPending} isDisabled={!line} onClick={() => line && add.mutate(line)} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}
