'use client';

/* Receive delivery (spec sprint4 §13.4, PO3, R1). Receivers (FD, purchasing.receive) never see costs. */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { Toolbar } from '@astryxdesign/core/Toolbar';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  PURCHASING_PATHS,
  ReceivePurchaseOrderResponse,
  normaliseBarcode,
  type CurrencyCode,
  type PurchaseOrderDetail,
  type PurchaseOrderLine,
  type ReceivePurchaseOrderInput,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useCan } from '@/components/RequirePermission';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useIdempotencyKey, useInvalidateInventory, usePurchaseOrder } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { plural } from '@/lib/stock-display';
import { formatShortDate } from '@/lib/timezone';
import { useScanCapture } from '@/lib/use-scan-capture';
import { DialogFooter, MoneyField, PurchaseOrderNotFound, minorToInput, parseMoneyField, useStockWarnings } from './fields';
import { LabelPrintDialog, type LabelRow } from './LabelPrintDialog';
import { WriteButton } from '@/components/billing/BillingBanner';

type Row = PurchaseOrderLine & Record<string, unknown>;
const remaining = (l: PurchaseOrderLine) => Math.max(0, l.qtyOrdered - l.qtyReceived);

/** Body for POST /receipts. Unit cost only for managers, only when the cell differs from the line cost. */
export function receiveBody(
  po: Pick<PurchaseOrderDetail, 'version' | 'lines'>,
  qty: Record<string, number>,
  cost: Record<string, string>,
  currency: CurrencyCode,
  withCost: boolean,
  note: string,
  confirmOver: boolean,
): ReceivePurchaseOrderInput {
  return {
    version: po.version,
    lines: po.lines.map((l) => {
      const c = withCost ? parseMoneyField(cost[l.id] ?? '', currency) : null;
      return {
        lineId: l.id,
        quantity: qty[l.id] ?? 0,
        ...(c !== null && c !== undefined && c !== l.unitCostMinor ? { unitCost: { amountMinor: c, currency } } : {}),
      };
    }),
    note: note.trim() || null,
    confirmOver,
  };
}

/** Matching line for a scanned code: barcode, then SKU. */
export function lineForScan(lines: readonly PurchaseOrderLine[], code: string): PurchaseOrderLine | undefined {
  const n = normaliseBarcode(code);
  return lines.find((l) => (l.product.barcode && normaliseBarcode(l.product.barcode) === n) || l.product.sku.toLowerCase() === code.trim().toLowerCase());
}

export function ReceivePage({ id }: { id: string }) {
  const can = useCan();
  const q = usePurchaseOrder(id);
  // Once a receipt is posted the form stays mounted to show its result, even though the refetched order
  // may no longer be receivable (fully received).
  const [hasReceived, setHasReceived] = useState(false);
  if (q.isPending) return <RowsSkeleton rows={6} label="Loading purchase order" />;
  // Receive-only users get 404 for DRAFTs (they never see them), like an unknown id.
  if (hasErrorCode(q.error, 'NOT_FOUND')) return <PurchaseOrderNotFound canManage={can('purchasing.manage')} />;
  if (q.isError || !q.data) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  if (!q.data.allowed.receive && !hasReceived) return <Text>{`${q.data.numberLabel} can't be received (${q.data.status.toLowerCase().replace('_', ' ')}).`}</Text>;
  return <ReceiveForm po={q.data} onRefetch={() => void q.refetch()} onReceived={() => setHasReceived(true)} />;
}

function ReceiveForm({ po, onRefetch, onReceived }: { po: PurchaseOrderDetail; onRefetch: () => void; onReceived: () => void }) {
  const { shop } = useSession();
  const can = useCan();
  const router = useRouter();
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const showWarnings = useStockWarnings();
  const idem = useIdempotencyKey();
  const withCost = can('purchasing.manage') && can('inventory.view_cost') && po.lines.every((l) => l.unitCostMinor !== undefined);
  const [qty, setQty] = useState<Record<string, number>>(() => Object.fromEntries(po.lines.map((l) => [l.id, remaining(l)])));
  const [cost, setCost] = useState<Record<string, string>>(() => Object.fromEntries(po.lines.map((l) => [l.id, minorToInput(l.unitCostMinor ?? null, po.currency)])));
  const [note, setNote] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [confirmOver, setConfirmOver] = useState(false);
  const [done, setDone] = useState<ReceivePurchaseOrderResponse | null>(null);
  const [labels, setLabels] = useState<LabelRow[] | null>(null);
  const total = Object.values(qty).reduce((n, v) => n + v, 0);
  const lineCount = Object.values(qty).filter((v) => v > 0).length;
  const over = po.lines.filter((l) => (qty[l.id] ?? 0) > remaining(l));

  useScanCapture({
    onScan: (code) => {
      const l = lineForScan(po.lines, code);
      if (!l) {
        showToast({ body: can('purchasing.manage') ? `${code} isn't on ${po.numberLabel}. Add it to the order first.` : `${code} isn't on ${po.numberLabel}. Ask a manager to add it.`, type: 'error' });
        return;
      }
      setSelected(l.id);
      setQty((q) => {
        const next = (q[l.id] ?? 0) + 1;
        showToast({ body: `${l.description}: receiving ${next}` });
        return { ...q, [l.id]: next };
      });
    },
  });

  const receive = useMutation({
    mutationFn: (withOver: boolean) =>
      apiFetch(apiPath(PURCHASING_PATHS.receipts, { id: po.id }), ReceivePurchaseOrderResponse, {
        method: 'POST',
        json: receiveBody(po, qty, cost, po.currency, withCost, note, withOver),
        headers: { 'Idempotency-Key': idem.key },
      }),
    onSuccess: (r) => {
      setConfirmOver(false);
      onReceived();
      setDone(r);
      void invalidate();
      showWarnings(r.warnings, (pid) => router.push(`/inventory/products/${pid}`));
    },
    onError: (e) => {
      setConfirmOver(false);
      if (hasErrorCode(e, 'STALE_RECORD')) onRefetch();
    },
  });
  const confirm = () => (over.length ? setConfirmOver(true) : receive.mutate(false));

  if (done) {
    const count = done.labelItems.reduce((n, i) => n + i.quantity, 0);
    const still = done.purchaseOrder.lines.reduce((n, l) => n + remaining(l), 0);
    const labelRows = (): LabelRow[] =>
      done.labelItems.map((i) => {
        const l = po.lines.find((x) => x.product.id === i.productId);
        return { product: { id: i.productId, name: l?.description ?? 'Product', sku: l?.product.sku ?? '', barcode: l?.product.barcode ?? null, kind: 'PART' }, quantity: i.quantity };
      });
    return (
      <VStack gap={5} aria-live="polite">
        <title>{`Received · ${po.numberLabel} · RepairOS`}</title>
        <HStack gap={2} vAlign="center">
          <Icon icon={CheckCircleIcon} color="success" size="lg" />
          <Heading level={1}>{`Received ${plural(done.receipt.lines.reduce((n, l) => n + l.quantity, 0), 'item')}`}</Heading>
        </HStack>
        <Text>
          {done.purchaseOrder.status === 'RECEIVED' ? `${po.numberLabel} is fully received.` : `${po.numberLabel} is now partly received (${still} still to come).`}
        </Text>
        <HStack gap={2}>
          {count ? <Button label={`Print labels for ${plural(count, 'received item')}`} variant="primary" onClick={() => setLabels(labelRows())} /> : null}
          <Button label={`Back to ${po.numberLabel}`} href={`/inventory/purchase-orders/${po.id}`} />
        </HStack>
        {labels ? <LabelPrintDialog initial={labels} onClose={() => setLabels(null)} /> : null}
      </VStack>
    );
  }

  const columns: TableColumn<Row>[] = [
    {
      key: 'product',
      header: 'Product',
      width: proportional(1, { minWidth: 200 }),
      renderCell: (l) => (
        <VStack gap={0.5}>
          <Text weight={selected === l.id ? 'semibold' : 'medium'}>{l.description}</Text>
          <Text type="supporting" color="secondary">
            {[l.supplierSku, l.product.barcode ?? l.product.sku].filter(Boolean).join(' · ')}
          </Text>
        </VStack>
      ),
    },
    { key: 'ordered', header: 'Ordered', width: pixel(80), align: 'end', renderCell: (l) => <Text hasTabularNumbers>{l.qtyOrdered}</Text> },
    { key: 'received', header: 'Received so far', width: pixel(120), align: 'end', renderCell: (l) => <Text hasTabularNumbers>{l.qtyReceived}</Text> },
    {
      key: 'now',
      header: 'Receive now',
      width: pixel(136),
      renderCell: (l) => (
        <NumberInput
          label={`Receive now for ${l.description}`}
          isLabelHidden
          size="sm"
          isIntegerOnly
          min={0}
          max={99_999}
          value={qty[l.id] ?? 0}
          onChange={(v) => setQty((q) => ({ ...q, [l.id]: Math.max(0, v ?? 0) }))}
        />
      ),
    },
    ...(withCost
      ? [
          {
            key: 'cost',
            header: 'Unit cost',
            width: pixel(144),
            renderCell: (l: Row) => (
              <MoneyField
                label={`Unit cost for ${l.description}`}
                isLabelHidden
                size="sm"
                currency={po.currency}
                value={cost[l.id] ?? ''}
                onChange={(v) => setCost((c) => ({ ...c, [l.id]: v }))}
                description={parseMoneyField(cost[l.id] ?? '', po.currency) !== l.unitCostMinor ? `PO cost ${minorToInput(l.unitCostMinor ?? null, po.currency)}` : undefined}
              />
            ),
          },
        ]
      : []),
    {
      key: 'status',
      header: '',
      width: pixel(96),
      renderCell: (l) =>
        (qty[l.id] ?? 0) > remaining(l) ? (
          <Text type="supporting" color="secondary">
            {`+${(qty[l.id] ?? 0) - remaining(l)} over`}
          </Text>
        ) : null,
    },
  ];

  return (
    <VStack gap={5}>
      <title>{`Receive ${po.numberLabel} · RepairOS`}</title>
      <HStack gap={4} hAlign="between" vAlign="center" wrap="wrap">
        <VStack gap={1}>
          <Heading level={1}>{`Receive ${po.numberLabel}`}</Heading>
          <Text color="secondary">{`${po.supplierName}${po.orderedAt ? ` · ordered ${formatShortDate(po.orderedAt, shop)}` : ''}`}</Text>
        </VStack>
        <Button label={`Back to ${po.numberLabel}`} variant="ghost" href={`/inventory/purchase-orders/${po.id}`} />
      </HStack>
      {po.status === 'DRAFT' ? <Banner status="info" title="This order is a draft. Receiving marks it as ordered." /> : null}
      {hasErrorCode(receive.error, 'STALE_RECORD') ? (
        <Banner status="warning" title="Someone else just received part of this order." description="Quantities still to come are updated; check your numbers." />
      ) : receive.isError ? (
        <Banner status="error" title={errorMessage(receive.error)} />
      ) : null}
      <Toolbar
        label="Receive tools"
        startContent={<Text color="secondary">Scan a barcode to add one to its line.</Text>}
        endContent={
          <HStack gap={2}>
            <WriteButton label="Receive all" onClick={() => setQty(Object.fromEntries(po.lines.map((l) => [l.id, remaining(l)])))} />
            <Button label="Clear" variant="ghost" onClick={() => setQty(Object.fromEntries(po.lines.map((l) => [l.id, 0])))} />
          </HStack>
        }
      />
      <Table aria-label="Lines to receive" data={po.lines as Row[]} idKey="id" columns={columns} density="compact" textOverflow="wrap" />
      <TextInput label="Delivery note" isOptional placeholder="e.g. invoice number" value={note} onChange={setNote} width={360} />
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <Text color="secondary" aria-live="polite">{`Receiving ${plural(total, 'item')} on ${plural(lineCount, 'line')}`}</Text>
        <DialogFooter>
          <WriteButton label="Confirm receipt" variant="primary" isDisabled={total === 0} tooltip={total === 0 ? 'Enter at least one quantity' : undefined} isLoading={receive.isPending} onClick={confirm} />
        </DialogFooter>
      </HStack>
      <AlertDialog
        isOpen={confirmOver}
        onOpenChange={(o) => !o && setConfirmOver(false)}
        title="Receive more than ordered?"
        description={over.map((l) => `${l.description}: ${(qty[l.id] ?? 0) - remaining(l)} more than ordered`).join(' · ')}
        actionLabel="Receive anyway"
        actionVariant="primary"
        isActionLoading={receive.isPending}
        onAction={() => receive.mutate(true)}
      />
    </VStack>
  );
}
