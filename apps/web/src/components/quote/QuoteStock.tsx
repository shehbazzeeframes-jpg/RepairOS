'use client';

/*
 * Sprint 4 stock on ticket lines (spec sprint4 §9.2–§9.4, TP1–TP3): stock warnings after a write, the
 * return-to-stock question when a consumed line shrinks or is removed, and the per-part choice when a service with
 * included parts is removed.
 */

import { Button } from '@astryxdesign/core/Button';
import { WriteButton } from '@/components/billing/BillingBanner';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { InsufficientStockDetail, type QuoteMargin, type StockWarning, type TicketItem } from '@repairos/contracts';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useCan } from '@/components/RequirePermission';
import { isApiRequestError } from '@/lib/api';
import { errorDetails } from '@/lib/errors';
import { onHandText, plural } from '@/lib/stock-display';

export const isConsumed = (l: Pick<TicketItem, 'stock'> | { stock?: TicketItem['stock'] }) =>
  !!l.stock && l.stock.state === 'CONSUMED' && l.stock.stockedQuantity > 0;

export function stockWarningText(w: StockWarning): string {
  if (w.code === 'STOCK_NEGATIVE') return `${w.name}: stock is now ${onHandText(w.onHandAfter)}. Order more?`;
  if (w.code === 'TRACKING_TURNED_ON') return `Stock tracking turned on for ${w.name}`;
  return `${w.name} was received at cost 0`;
}

/** Shows each write warning as a toast; STOCK_NEGATIVE offers "Open product". */
export function useStockWarningToasts() {
  const showToast = useToast();
  const router = useRouter();
  const can = useCan();
  return (warnings: readonly StockWarning[] | undefined) => {
    for (const w of warnings ?? []) {
      showToast({
        body: stockWarningText(w),
        uniqueID: `stock-${w.code}-${w.productId}`,
        endContent:
          w.code === 'STOCK_NEGATIVE' && can('inventory.view') ? (
            <Button label="Open product" size="sm" variant="ghost" onClick={() => router.push(`/inventory/products/${w.productId}`)} />
          ) : undefined,
      });
    }
  };
}

/** 409 INSUFFICIENT_STOCK → "Only 2 iPhone 13 screen in stock" (`ApiError.details` = `InsufficientStockDetail`). */
export function insufficientStockText(err: unknown, fallbackName: string): string | null {
  if (!isApiRequestError(err) || err.body.code !== 'INSUFFICIENT_STOCK') return null;
  const d = errorDetails(err, InsufficientStockDetail);
  const short = d?.shortParts ?? [];
  if (short.length > 1) return `Not enough in stock: ${short.map((p) => `${p.name} (${p.available})`).join(', ')}`;
  const name = short[0]?.name ?? fallbackName;
  const available = short[0]?.available ?? d?.available;
  return available === undefined ? `Not enough ${name} in stock` : `Only ${available} ${name} in stock. The shop doesn't allow selling below zero.`;
}

/** "Return 2 to stock?" for a quantity decrease or the removal of one consumed line. */
export function ReturnToStockDialog({
  title,
  quantity,
  name,
  isPending,
  onClose,
  onChoose,
}: {
  title: string;
  quantity: number;
  name: string;
  isPending: boolean;
  onClose: () => void;
  onChoose: (returnToStock: boolean) => void;
}) {
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title={title} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <Text>{`${plural(quantity, name)} came out of stock for this line. Put ${quantity === 1 ? 'it' : 'them'} back?`}</Text>
        <HStack gap={2} hAlign="end" wrap="wrap">
          <Button label="Cancel" variant="ghost" onClick={onClose} />
          <Button label="Part was used or damaged" variant="secondary" isDisabled={isPending} onClick={() => onChoose(false)} />
          <Button label={`Return ${quantity} to stock`} variant="primary" isLoading={isPending} onClick={() => onChoose(true)} />
        </HStack>
      </VStack>
    </Dialog>
  );
}

/**
 * Removing a service with included parts (TP2.3): "Also remove the parts" plus, for consumed parts, one
 * "Return to stock" checkbox each (ticked by default).
 */
export function RemoveWithStockDialog({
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
  onRemove: (withIncluded: boolean, returnLineIds: string[] | undefined) => void;
}) {
  const [withParts, setWithParts] = useState(true);
  const stocked = [item, ...(withParts ? parts : [])].filter(isConsumed);
  const [returning, setReturning] = useState<Set<string>>(() => new Set([item, ...parts].filter(isConsumed).map((l) => l.id)));
  const toggle = (id: string, on: boolean) =>
    setReturning((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={520}>
      <DialogHeader title={`Remove ${item.description}?`} onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        {parts.length ? (
          <CheckboxInput
            label={`Also remove the ${parts.length === 1 ? 'part' : `${parts.length} parts`} added with it`}
            description={parts.map((p) => p.description).join(' · ')}
            value={withParts}
            onChange={setWithParts}
          />
        ) : null}
        {stocked.length ? (
          <VStack gap={2} as="section" aria-label="Parts from stock">
            <Text weight="semibold">Parts from stock</Text>
            {stocked.map((l) => (
              <CheckboxInput
                key={l.id}
                label={`Return ${l.stock.stockedQuantity} × ${l.description} to stock`}
                description="Untick if the part was used or damaged."
                value={returning.has(l.id)}
                onChange={(v) => toggle(l.id, v)}
              />
            ))}
          </VStack>
        ) : null}
        <HStack gap={2} hAlign="end">
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton
            label="Remove"
            variant="destructive"
            isLoading={isPending}
            onClick={() => onRemove(withParts, stocked.length ? stocked.map((l) => l.id).filter((id) => returning.has(id)) : undefined)}
          />
        </HStack>
      </VStack>
    </Dialog>
  );
}

/** "Parts cost $84.00 · Margin $96.00 (53%)" (TP4, G23); only rendered when the API sent `margin` (cost roles). */
export function marginText(m: QuoteMargin, money: (minor: number) => string): string {
  const pct = m.marginBp === null ? '' : ` (${Math.round(m.marginBp / 100)}%)`;
  const unknown = m.unknownCostLines ? ` · ${plural(m.unknownCostLines, 'part')} without a cost` : '';
  return `Parts cost ${money(m.partsCostMinor)} · Margin ${money(m.marginMinor)}${pct}${unknown}`;
}
