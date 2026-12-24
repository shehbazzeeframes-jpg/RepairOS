'use client';

/* Adjust stock / Set count / Receive stock / Start & stop tracking / Edit average cost (spec sprint4 §4.2, §4.3, §6). */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/solid';
import {
  ADD_REASONS,
  ADJUSTMENT_REASON_LABELS,
  INVENTORY_PATHS,
  InventoryProductDetail,
  NOTE_REQUIRED_REASONS,
  REMOVE_REASONS,
  StockWriteResponse,
  type AdjustStockInput,
  type AdjustmentReason,
  type InventoryProduct,
  type ManualReceiveInput,
  type SetAverageCostInput,
  type UpdateInventoryProductInput,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useCan } from '@/components/RequirePermission';
import { StockBadge } from '@/components/ui/StockBadge';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { useIdempotencyKey, useInvalidateInventory, useSupplierNames } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { adjustPreview, onHandText, signedQty } from '@/lib/stock-display';
import { DialogFooter, MoneyField, minorToInput, parseMoneyField, useStockWarnings } from './fields';
import { WriteButton } from '@/components/billing/BillingBanner';

type P = Pick<InventoryProduct, 'id' | 'name' | 'stock' | 'version' | 'currency' | 'costMinor' | 'kind' | 'preferredSupplier' | 'sku'>;

function ProductLine({ product }: { product: P }) {
  return (
    <HStack gap={2} vAlign="center" wrap="wrap">
      <Text weight="semibold">{product.name}</Text>
      <Text color="secondary">On hand {onHandText(product.stock.onHand)}</Text>
      <StockBadge status={product.stock.status} />
    </HStack>
  );
}

const st = (m: string | undefined) => (m ? { type: 'error' as const, message: m } : undefined);

// ---------- Adjust stock (AD1) ----------

type Mode = 'ADD' | 'REMOVE' | 'SET';

export function AdjustStockDialog({ product, onClose }: { product: P; onClose: () => void }) {
  const showToast = useToast();
  const router = useRouter();
  const invalidate = useInvalidateInventory();
  const showWarnings = useStockWarnings();
  const idem = useIdempotencyKey();
  const onHand = product.stock.onHand ?? 0;
  const canRemove = onHand > 0;
  const [mode, setMode] = useState<Mode>(canRemove ? 'REMOVE' : 'ADD');
  const [qty, setQty] = useState<number | null>(null);
  const [reason, setReason] = useState<AdjustmentReason | ''>('');
  const [note, setNote] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const preview = adjustPreview(mode, onHand, qty);
  const needsNote = mode !== 'SET' && reason !== '' && (NOTE_REQUIRED_REASONS as readonly string[]).includes(reason);
  const errors = {
    qty:
      qty === null
        ? 'Enter a quantity'
        : mode === 'REMOVE' && qty > onHand
          ? `Only ${onHand} in stock`
          : mode !== 'SET' && qty < 1
            ? 'Enter at least 1'
            : undefined,
    reason: mode !== 'SET' && !reason ? 'Choose a reason' : undefined,
    note: needsNote && note.trim().length < 3 ? 'Add a short note' : undefined,
  };
  const valid = !errors.qty && !errors.reason && !errors.note;
  const zeroChange = mode === 'SET' && preview.change === 0;

  const save = useMutation({
    mutationFn: () => {
      const n = note.trim() || null;
      const body: AdjustStockInput =
        mode === 'SET'
          ? { mode: 'SET', countedQuantity: qty!, note: n }
          : mode === 'ADD'
            ? { mode: 'ADD', quantity: qty!, reason: reason as (typeof ADD_REASONS)[number], note: n }
            : { mode: 'REMOVE', quantity: qty!, reason: reason as (typeof REMOVE_REASONS)[number], note: n };
      return apiFetch(apiPath(INVENTORY_PATHS.productAdjust, { id: product.id }), StockWriteResponse, {
        method: 'POST',
        json: body,
        headers: { 'Idempotency-Key': idem.key },
      });
    },
    onSuccess: (r) => {
      idem.renew();
      void invalidate();
      const change = r.movement?.quantity ?? 0;
      const why = mode === 'SET' ? 'Count' : ADJUSTMENT_REASON_LABELS[reason as AdjustmentReason];
      showToast({ body: `Stock adjusted: ${product.name} ${signedQty(change)} (${why}). On hand ${onHandText(r.product.stock.onHand)}.` });
      showWarnings(r.warnings, (id) => router.push(`/inventory/products/${id}`));
      onClose();
    },
    onError: (e) => {
      if (hasErrorCode(e, 'ADJUSTMENT_BELOW_ZERO')) void invalidate();
    },
  });

  const submit = () => {
    setSubmitted(true);
    if (valid && !zeroChange) save.mutate();
  };
  const label = mode === 'ADD' ? `Add ${qty ?? ''}`.trim() : mode === 'REMOVE' ? `Remove ${qty ?? ''}`.trim() : `Set to ${qty ?? ''}`.trim();
  const reasons = mode === 'ADD' ? ADD_REASONS : REMOVE_REASONS;

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Adjust stock" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <ProductLine product={product} />
        <SegmentedControl
          label="What do you want to do?"
          value={mode}
          onChange={(v) => {
            setMode(v as Mode);
            setReason('');
          }}
        >
          <SegmentedControlItem value="ADD" label="Add" />
          <SegmentedControlItem value="REMOVE" label="Remove" isDisabled={!canRemove} />
          <SegmentedControlItem value="SET" label="Set count" />
        </SegmentedControl>
        {!canRemove ? (
          <Text type="supporting" color="secondary">
            Nothing in stock to remove
          </Text>
        ) : null}
        <NumberInput
          label={mode === 'ADD' ? 'Quantity to add' : mode === 'REMOVE' ? 'Quantity to remove' : 'Counted quantity'}
          isIntegerOnly
          hasAutoFocus
          min={mode === 'SET' ? 0 : 1}
          max={99_999}
          value={qty ?? undefined}
          onChange={(v) => setQty(v ?? null)}
          status={st(submitted || (qty !== null && mode === 'REMOVE' && qty > onHand) ? errors.qty : undefined)}
        />
        {mode !== 'SET' ? (
          <Selector
            label="Reason"
            placeholder="Choose a reason"
            value={reason}
            onChange={(v) => setReason((v ?? '') as AdjustmentReason | '')}
            options={reasons.map((r) => ({ value: r, label: ADJUSTMENT_REASON_LABELS[r] }))}
            status={st(submitted ? errors.reason : undefined)}
          />
        ) : null}
        <TextArea
          label="Note"
          isOptional={!needsNote}
          isRequired={needsNote}
         
          value={note}
          onChange={setNote}
          status={st(submitted ? errors.note : undefined)}
        />
        {zeroChange ? (
          <Banner status="info" title="Stock already matches. Nothing will be saved." />
        ) : preview.after !== null ? (
          <Text aria-live="polite" hasTabularNumbers>
            {mode === 'SET'
              ? `Change: ${signedQty(preview.change ?? 0)} (from ${onHandText(onHand)} to ${onHandText(preview.after)})`
              : `On hand after: ${onHandText(preview.after)}`}
          </Text>
        ) : null}
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button label={label} variant="primary" isLoading={save.isPending} isDisabled={zeroChange} onClick={submit} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Receive stock (AD2) ----------

export function ReceiveStockDialog({
  product,
  onClose,
  onPrintLabels,
}: {
  product: P;
  onClose: () => void;
  onPrintLabels: (quantity: number) => void;
}) {
  const { shop } = useSession();
  const can = useCan();
  const router = useRouter();
  const invalidate = useInvalidateInventory();
  const showWarnings = useStockWarnings();
  const idem = useIdempotencyKey();
  const suppliers = useSupplierNames();
  const [qty, setQty] = useState<number | null>(null);
  const [cost, setCost] = useState('');
  const [supplierId, setSupplierId] = useState(product.preferredSupplier?.id ?? '');
  const [note, setNote] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [done, setDone] = useState<StockWriteResponse | null>(null);
  const canCost = can('inventory.view_cost');
  const costMinor = parseMoneyField(cost, product.currency);
  const errors = {
    qty: qty === null || qty < 1 ? 'Enter a quantity' : undefined,
    cost: costMinor === undefined ? 'Enter an amount' : undefined,
  };
  const money = (m: number) => formatMoney(m, { currency: product.currency, locale: shop.locale });
  const save = useMutation({
    mutationFn: () => {
      const body: ManualReceiveInput = {
        quantity: qty!,
        ...(canCost && costMinor !== null && costMinor !== undefined ? { unitCost: { amountMinor: costMinor, currency: product.currency } } : {}),
        supplierId: supplierId || null,
        note: note.trim() || null,
      };
      return apiFetch(apiPath(INVENTORY_PATHS.productReceive, { id: product.id }), StockWriteResponse, {
        method: 'POST',
        json: body,
        headers: { 'Idempotency-Key': idem.key },
      });
    },
    onSuccess: (r) => {
      idem.renew();
      void invalidate();
      setDone(r);
      showWarnings(r.warnings, (id) => router.push(`/inventory/products/${id}`));
    },
  });

  if (done) {
    const received = done.movement?.quantity ?? qty ?? 0;
    return (
      <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
        <DialogHeader title="Receive stock" onOpenChange={(o) => !o && onClose()} />
        <VStack gap={4} padding={6} aria-live="polite">
          <HStack gap={2} vAlign="center">
            <Icon icon={CheckCircleIcon} color="success" />
            <Heading level={3} tabIndex={-1} data-autofocus>
              {`Received ${received} · On hand now ${onHandText(done.product.stock.onHand)}`}
            </Heading>
          </HStack>
          {canCost && done.product.costMinor !== undefined ? (
            <Text color="secondary">Average cost {done.product.costMinor === null ? 'Unknown' : money(done.product.costMinor)}</Text>
          ) : null}
          <DialogFooter>
            <Button label="Done" variant="secondary" onClick={onClose} />
            <Button label={`Print ${received} labels`} variant="primary" onClick={() => onPrintLabels(received)} />
          </DialogFooter>
        </VStack>
      </Dialog>
    );
  }

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={480}>
      <DialogHeader title="Receive stock" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <ProductLine product={product} />
        {!product.stock.trackStock ? <Banner status="info" title={`Stock tracking turns on for this ${product.kind === 'ACCESSORY' ? 'accessory' : 'part'}.`} /> : null}
        <NumberInput
          label="Quantity"
          isIntegerOnly
          hasAutoFocus
          min={1}
          max={99_999}
          value={qty ?? undefined}
          onChange={(v) => setQty(v ?? null)}
          status={st(submitted ? errors.qty : undefined)}
        />
        {canCost ? (
          <MoneyField
            label="Unit cost"
            isOptional
            currency={product.currency}
            value={cost}
            onChange={setCost}
            error={submitted ? errors.cost : undefined}
            description={
              product.costMinor === null || product.costMinor === undefined
                ? 'Excl. tax. Unknown average: leave empty to keep it unknown.'
                : `Excl. tax. Leave empty to keep the average cost (${money(product.costMinor)}).`
            }
          />
        ) : null}
        <Selector
          label="Supplier"
          isOptional
          hasSearch
          placeholder="No supplier"
          value={supplierId}
          onChange={(v) => setSupplierId(v ?? '')}
          options={[{ value: '', label: 'No supplier' }, ...(suppliers.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))]}
        />
        <TextInput label="Note" isOptional value={note} onChange={setNote} />
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton
            label={`Receive ${qty ?? ''}`.trim()}
            variant="primary"
            isLoading={save.isPending}
            onClick={() => {
              setSubmitted(true);
              if (!errors.qty && !errors.cost) save.mutate();
            }}
          />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Start / stop tracking (PD4) ----------

export function StartTrackingDialog({ product, onClose }: { product: P; onClose: () => void }) {
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const [qty, setQty] = useState<number | null>(product.stock.onHand ?? null);
  const [submitted, setSubmitted] = useState(false);
  const save = useMutation({
    mutationFn: () => {
      const body: UpdateInventoryProductInput = { version: product.version, trackStock: true, currentStock: qty! };
      return apiFetch(apiPath(INVENTORY_PATHS.product, { id: product.id }), InventoryProductDetail, { method: 'PATCH', json: body });
    },
    onSuccess: () => {
      void invalidate();
      showToast({ body: `Stock tracking turned on for ${product.name}` });
      onClose();
    },
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={440}>
      <DialogHeader title="Start tracking stock" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        {product.stock.onHand !== null ? <Text color="secondary">Last known stock: {onHandText(product.stock.onHand)}</Text> : null}
        <NumberInput
          label="How many do you have now?"
          description="This is saved as a count. You can also receive stock or do a stock take."
          isIntegerOnly
          hasAutoFocus
          isRequired
          min={0}
          max={99_999}
          value={qty ?? undefined}
          onChange={(v) => setQty(v ?? null)}
          status={st(submitted && qty === null ? 'Enter how many you have' : undefined)}
        />
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton
            label="Start tracking"
            variant="primary"
            isLoading={save.isPending}
            onClick={() => {
              setSubmitted(true);
              if (qty !== null) save.mutate();
            }}
          />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

export function StopTrackingDialog({ product, onClose }: { product: P; onClose: () => void }) {
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const save = useMutation({
    mutationFn: () =>
      apiFetch(apiPath(INVENTORY_PATHS.product, { id: product.id }), InventoryProductDetail, {
        method: 'PATCH',
        json: { version: product.version, trackStock: false } satisfies UpdateInventoryProductInput,
      }),
    onSuccess: () => {
      void invalidate();
      showToast({ body: `Stopped tracking stock for ${product.name}` });
      onClose();
    },
  });
  return (
    <AlertDialog
      isOpen
      onOpenChange={(o) => !o && onClose()}
      title={`Stop tracking stock for ${product.name}?`}
      description={
        save.isError
          ? errorMessage(save.error)
          : `On hand (${onHandText(product.stock.onHand)}) is kept but hidden. The product leaves low stock, the daily email and the stock value. Parts already used on open tickets still go back to stock if removed.`
      }
      actionLabel="Stop tracking"
      actionVariant="primary"
      isActionLoading={save.isPending}
      onAction={() => save.mutate()}
    />
  );
}

// ---------- Edit average cost (§4.3) ----------

export function EditCostDialog({ product, onClose }: { product: P; onClose: () => void }) {
  const { shop } = useSession();
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const [cost, setCost] = useState(minorToInput(product.costMinor, product.currency));
  const [note, setNote] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const minor = parseMoneyField(cost, product.currency);
  const errors = {
    cost: minor === undefined ? 'Enter an amount' : undefined,
    note: note.trim().length < 3 ? 'Say why you are changing it (at least 3 characters)' : undefined,
  };
  const save = useMutation({
    mutationFn: () => {
      const body: SetAverageCostInput = {
        version: product.version,
        cost: minor === null || minor === undefined ? null : { amountMinor: minor, currency: product.currency },
        note: note.trim(),
      };
      return apiFetch(apiPath(INVENTORY_PATHS.productCost, { id: product.id }), InventoryProductDetail, { method: 'POST', json: body });
    },
    onSuccess: () => {
      void invalidate();
      showToast({ body: 'Average cost updated' });
      onClose();
    },
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={440}>
      <DialogHeader title="Edit average cost" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <Text color="secondary">
          Average cost{' '}
          {product.costMinor === null || product.costMinor === undefined ? 'Unknown' : formatMoney(product.costMinor, { currency: product.currency, locale: shop.locale })}{' '}
          excl. tax
        </Text>
        <MoneyField label="New average cost" description="Excl. tax" currency={product.currency} value={cost} onChange={setCost} error={submitted ? errors.cost : undefined} />
        <TextArea
          label="Note"
          isRequired
          placeholder="Why are you changing it?"
          description="Saved in the audit log. Stock and movements don't change."
         
          value={note}
          onChange={setNote}
          status={st(submitted ? errors.note : undefined)}
        />
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <WriteButton
            label="Save cost"
            variant="primary"
            isLoading={save.isPending}
            onClick={() => {
              setSubmitted(true);
              if (!errors.cost && !errors.note) save.mutate();
            }}
          />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

