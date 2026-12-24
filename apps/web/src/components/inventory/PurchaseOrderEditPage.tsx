'use client';

/* New / edit purchase order (spec sprint4 §13.2, manager). The PO and its number exist only after the first save (D7). */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import type { ISODateString } from '@astryxdesign/core/Calendar';
import { DateInput } from '@astryxdesign/core/DateInput';
import { HStack } from '@astryxdesign/core/HStack';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { Selector } from '@astryxdesign/core/Selector';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { XMarkIcon } from '@heroicons/react/24/outline';
import {
  MAX_PO_LINES,
  PURCHASING_PATHS,
  PurchaseOrderDetail,
  type CreatePurchaseOrderInput,
  type CurrencyCode,
  type InventoryProduct,
  type PurchaseOrderLineInput,
  type UpdatePurchaseOrderInput,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { useState } from 'react';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { PoStatusBadge } from '@/components/ui/StockBadge';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { formatMoney } from '@/lib/format';
import { useIdempotencyKey, useInvalidateInventory, useProduct, usePurchaseOrder, useSupplierNames } from '@/lib/inventory-queries';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { stockPhrase } from '@/lib/stock-display';
import { useScanCapture } from '@/lib/use-scan-capture';
import { DialogFooter, MoneyField, minorToInput, parseMoneyField } from './fields';
import { ProductPicker } from './ProductPicker';
import { lookupProduct } from './scan-lookup';
import { WriteButton } from '@/components/billing/BillingBanner';

export interface EditLine extends Record<string, unknown> {
  key: string;
  id?: string;
  productId: string;
  name: string;
  sku: string;
  stockText: string | null;
  supplierSku: string;
  qty: number;
  received: number;
  /** '' = let the server default it (new lines only). */
  cost: string;
  costEdited: boolean;
}

export function lineFromProduct(p: Pick<InventoryProduct, 'id' | 'name' | 'sku' | 'supplierSku' | 'stock' | 'costMinor' | 'currency'>): EditLine {
  return {
    key: `new-${p.id}`,
    productId: p.id,
    name: p.name,
    sku: p.sku,
    stockText: `${stockPhrase(p.stock)}${p.stock.reorderPoint !== null ? ` · reorder at ${p.stock.reorderPoint}` : ''}`,
    supplierSku: p.supplierSku ?? '',
    qty: Math.max(1, p.stock.suggestedReorderQty ?? 1),
    received: 0,
    cost: p.costMinor !== null && p.costMinor !== undefined ? minorToInput(p.costMinor, p.currency) : '',
    costEdited: false,
  };
}

/** Adds the product, or bumps the quantity when it's already on the order (PO_LINE_DUPLICATE never reaches the user). */
export function addOrBump(lines: EditLine[], line: EditLine): EditLine[] {
  const i = lines.findIndex((l) => l.productId === line.productId);
  if (i < 0) return [...lines, line];
  return lines.map((l, j) => (j === i ? { ...l, qty: l.qty + 1 } : l));
}

export function lineInputs(lines: EditLine[], currency: CurrencyCode): PurchaseOrderLineInput[] {
  return lines.map((l) => {
    const cost = parseMoneyField(l.cost, currency);
    return {
      ...(l.id ? { id: l.id } : {}),
      productId: l.productId,
      qtyOrdered: Math.max(l.qty, l.received, 1),
      ...(cost !== null && cost !== undefined ? { unitCost: { amountMinor: cost, currency } } : {}),
      supplierSku: l.supplierSku.trim() || null,
    };
  });
}

export function PurchaseOrderEditPage({ id }: { id: string | null }) {
  const existing = usePurchaseOrder(id);
  if (id && existing.isPending) return <RowsSkeleton rows={6} label="Loading purchase order" />;
  if (id && (existing.isError || !existing.data)) return <LoadError error={existing.error} onRetry={() => void existing.refetch()} />;
  return <PoForm key={existing.data?.version ?? 'new'} po={existing.data ?? null} />;
}

function PoForm({ po }: { po: PurchaseOrderDetail | null }) {
  const { shop } = useSession();
  const router = useRouter();
  const sp = useSearchParams();
  const showToast = useToast();
  const invalidate = useInvalidateInventory();
  const idem = useIdempotencyKey();
  const isNarrow = useMediaQuery('(max-width: 1279px)');
  const suppliers = useSupplierNames();
  const currency = po?.currency ?? shop.currency;
  const [supplierId, setSupplierId] = useState(po?.supplier.id ?? sp.get('supplier') ?? '');
  const [expectedAt, setExpectedAt] = useState(po?.expectedAt ?? '');
  const [supplierNote, setSupplierNote] = useState(po?.supplierNote ?? '');
  const [internalNote, setInternalNote] = useState(po?.internalNote ?? '');
  const [lines, setLines] = useState<EditLine[]>(
    () =>
      po?.lines.map((l) => ({
        key: l.id,
        id: l.id,
        productId: l.product.id,
        name: l.description,
        sku: l.product.sku,
        stockText: null,
        supplierSku: l.supplierSku ?? '',
        qty: l.qtyOrdered,
        received: l.qtyReceived,
        cost: minorToInput(l.unitCostMinor ?? null, currency),
        costEdited: false,
      })) ?? [],
  );
  const [submitted, setSubmitted] = useState(false);
  const prefill = useProduct(po ? null : sp.get('product'));
  // ?product= prefill: add the product once it loads (derived state, not an effect).
  const [prefilled, setPrefilled] = useState<string | null>(null);
  if (prefill.data && prefilled !== prefill.data.id) {
    const p = prefill.data;
    setPrefilled(p.id);
    setLines((ls) => (ls.some((l) => l.productId === p.id) ? ls : addOrBump(ls, lineFromProduct(p))));
  }

  const add = (p: Parameters<typeof lineFromProduct>[0]) => setLines((ls) => addOrBump(ls, lineFromProduct(p)));
  useScanCapture({
    onScan: (code) => {
      void lookupProduct(code).then((r) => {
        if (r?.product && !r.isArchived) add(r.product);
        else showToast({ body: `No product with barcode ${code}`, type: 'error' });
      });
    },
  });

  const isDraft = !po || po.status === 'DRAFT';
  const total = lines.reduce((n, l) => n + (parseMoneyField(l.cost, currency) ?? 0) * l.qty, 0);
  const errors = {
    supplier: !supplierId ? 'Choose a supplier' : undefined,
    lines: lines.length === 0 ? 'Add at least one product' : lines.length > MAX_PO_LINES ? `Up to ${MAX_PO_LINES} lines per order` : undefined,
    cost: lines.some((l) => parseMoneyField(l.cost, currency) === undefined) ? 'Check the unit costs' : undefined,
  };

  const save = useMutation({
    mutationFn: async (andOrder: boolean) => {
      const body = { expectedAt: expectedAt || null, supplierNote: supplierNote.trim() || null, internalNote: internalNote.trim() || null, lines: lineInputs(lines, currency) };
      let saved = po
        ? await apiFetch(apiPath(PURCHASING_PATHS.purchaseOrder, { id: po.id }), PurchaseOrderDetail, {
            method: 'PATCH',
            json: { version: po.version, ...(isDraft ? { supplierId } : {}), ...body } satisfies UpdatePurchaseOrderInput,
          })
        : await apiFetch(PURCHASING_PATHS.purchaseOrders, PurchaseOrderDetail, {
            method: 'POST',
            json: { supplierId, ...body } satisfies CreatePurchaseOrderInput,
            headers: { 'Idempotency-Key': idem.key },
          });
      if (andOrder) saved = await apiFetch(apiPath(PURCHASING_PATHS.order, { id: saved.id }), PurchaseOrderDetail, { method: 'POST', json: { version: saved.version } });
      return { saved, andOrder };
    },
    onSuccess: ({ saved, andOrder }) => {
      idem.renew();
      void invalidate();
      showToast({ body: andOrder ? `${saved.numberLabel} marked as ordered` : isDraft ? `${saved.numberLabel} saved as a draft` : `${saved.numberLabel} saved` });
      router.push(`/inventory/purchase-orders/${saved.id}`);
    },
  });
  const submit = (andOrder: boolean) => {
    setSubmitted(true);
    if (!errors.supplier && !errors.lines && !errors.cost) save.mutate(andOrder);
  };
  const patch = (key: string, p: Partial<EditLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));

  const columns: TableColumn<EditLine>[] = [
    {
      key: 'product',
      header: 'Product',
      width: proportional(1, { minWidth: 200 }),
      renderCell: (l) => (
        <VStack gap={0.5}>
          <Text weight="medium">{l.name}</Text>
          <Text type="supporting" color="secondary">
            {[`Our SKU ${l.sku}`, l.stockText, isNarrow && l.supplierSku ? `Supplier SKU ${l.supplierSku}` : null].filter(Boolean).join(' · ')}
          </Text>
        </VStack>
      ),
    },
    ...(!isNarrow
      ? [
          {
            key: 'supplierSku',
            header: 'Supplier SKU',
            width: pixel(140),
            renderCell: (l: EditLine) => <TextInput label={`Supplier SKU for ${l.name}`} isLabelHidden size="sm" value={l.supplierSku} onChange={(v) => patch(l.key, { supplierSku: v })} />,
          },
        ]
      : []),
    {
      key: 'qty',
      header: 'Qty',
      width: pixel(104),
      renderCell: (l) => (
        <NumberInput
          label={`Quantity of ${l.name}`}
          isLabelHidden
          size="sm"
          isIntegerOnly
          min={Math.max(1, l.received)}
          max={99_999}
          value={l.qty}
          onChange={(v) => patch(l.key, { qty: Math.max(1, l.received, v ?? 1) })}
          description={l.received ? `${l.received} received; can't go lower` : undefined}
        />
      ),
    },
    {
      key: 'cost',
      header: 'Unit cost',
      width: pixel(136),
      renderCell: (l) => (
        <MoneyField label={`Unit cost of ${l.name}`} isLabelHidden size="sm" currency={currency} value={l.cost} onChange={(v) => patch(l.key, { cost: v, costEdited: true })} />
      ),
    },
    {
      key: 'total',
      header: 'Line total',
      width: pixel(112),
      align: 'end',
      renderCell: (l) => {
        const c = parseMoneyField(l.cost, currency);
        return <Text hasTabularNumbers>{c === null || c === undefined ? '—' : formatMoney(c * l.qty, { currency, locale: shop.locale })}</Text>;
      },
    },
    {
      key: 'remove',
      header: '',
      width: pixel(48),
      renderCell: (l) => (
        <IconButton
          label={`Remove ${l.name}`}
          icon={<Icon icon={XMarkIcon} />}
          variant="ghost"
          size="sm"
          isDisabled={l.received > 0}
          tooltip={l.received > 0 ? 'Already partly received' : undefined}
          onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}
        />
      ),
    },
  ];

  return (
    <VStack gap={5}>
      <title>{po ? `Edit ${po.numberLabel} · RepairOS` : 'New purchase order · RepairOS'}</title>
      <HStack gap={2} vAlign="center">
        <Heading level={1}>{po ? `Edit ${po.numberLabel}` : 'New purchase order'}</Heading>
        {po ? <PoStatusBadge status={po.status} /> : null}
      </HStack>
      {hasErrorCode(save.error, 'STALE_RECORD', 'PO_STATE_INVALID') ? (
        <Banner status="error" title="Someone else changed this order." description="Reload to see their changes." endContent={<Button label="Reload" size="sm" onClick={() => router.refresh()} />} />
      ) : save.isError ? (
        <Banner status="error" title={hasErrorCode(save.error, 'PO_LINE_LIMIT') ? `Up to ${MAX_PO_LINES} lines per order` : errorMessage(save.error)} />
      ) : null}
      <HStack gap={4} wrap="wrap" vAlign="start">
        {isDraft ? (
          <Selector
            label="Supplier"
            isRequired
            hasSearch
            placeholder="Choose a supplier"
            value={supplierId}
            onChange={(v) => setSupplierId(v ?? '')}
            options={(suppliers.data?.items ?? []).map((s) => ({ value: s.id, label: s.name }))}
            status={submitted && errors.supplier ? { type: 'error', message: errors.supplier } : undefined}
            width={320}
          />
        ) : (
          <VStack gap={1}>
            <Text weight="semibold">Supplier</Text>
            <Text>{po?.supplierName}</Text>
            <Text type="supporting" color="secondary">
              Supplier is fixed once ordered
            </Text>
          </VStack>
        )}
        <DateInput
          label="Expected delivery"
          isOptional
          value={(expectedAt || undefined) as ISODateString | undefined}
          onChange={(v) => setExpectedAt(v ?? '')}
          presentation="popover"
        />
      </HStack>
      <ProductPicker label="Add a product" onPick={add} width={420} />
      <Table aria-label="Order lines" data={lines} idKey="key" columns={columns} density="compact" emptyState={<Text color="secondary">Add a product or scan a barcode.</Text>} />
      {submitted && errors.lines ? <Banner status="error" title={errors.lines} /> : null}
      <VStack gap={0.5} hAlign="end">
        <Text weight="semibold" hasTabularNumbers>{`Total ${formatMoney(total, { currency, locale: shop.locale })}`}</Text>
        <Text type="supporting" color="secondary">
          Prices exclude tax. No shipping or discounts.
        </Text>
      </VStack>
      <HStack gap={4} wrap="wrap" vAlign="start">
        <TextArea label="Note to supplier" isOptional description="Printed on the order" value={supplierNote} onChange={setSupplierNote} />
        <TextArea label="Internal note" isOptional description="Only staff see this" value={internalNote} onChange={setInternalNote} />
      </HStack>
      <DialogFooter>
        <Button label="Cancel" variant="ghost" onClick={() => router.back()} />
        {isDraft ? (
          <>
            <WriteButton label="Save draft" isLoading={save.isPending && save.variables === false} onClick={() => submit(false)} />
            <WriteButton label="Save and mark as ordered" variant="primary" isLoading={save.isPending && save.variables === true} onClick={() => submit(true)} />
          </>
        ) : (
          <WriteButton label="Save changes" variant="primary" isLoading={save.isPending} onClick={() => submit(false)} />
        )}
      </DialogFooter>
    </VStack>
  );
}
