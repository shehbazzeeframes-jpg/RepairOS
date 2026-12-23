'use client';

/* Print labels dialog (spec sprint4 §11.1, LB1). Saves the job to sessionStorage and opens the print route. */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Switch } from '@astryxdesign/core/Switch';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { XMarkIcon } from '@heroicons/react/24/outline';
import {
  MAX_LABEL_COPIES,
  MAX_LABELS_PER_JOB,
  barcodeFitsLabel,
  labelPriceSuffix,
  type InventoryProduct,
  type LabelSize,
} from '@repairos/contracts';
import { useState } from 'react';
import { formatMoney } from '@/lib/format';
import { labelCount, saveLabelJob } from '@/lib/label-job';
import { useSession } from '@/lib/shop-context';
import { usePrintSettings } from '@/lib/sprint3-queries';
import { useScanCapture } from '@/lib/use-scan-capture';
import { DialogFooter } from './fields';
import { ProductPicker } from './ProductPicker';
import { lookupProduct } from './scan-lookup';

export type LabelProduct = Pick<InventoryProduct, 'id' | 'name' | 'sku' | 'barcode' | 'kind'>;
export interface LabelRow extends Record<string, unknown> {
  product: LabelProduct;
  quantity: number;
}

const SIZE_TEXT: Record<LabelSize, string> = { '57x32': '57 × 32 mm', '51x25': '2 × 1 in' };

export function LabelPrintDialog({
  initial,
  canAdd = false,
  onClose,
}: {
  initial: readonly LabelRow[];
  canAdd?: boolean;
  onClose: () => void;
}) {
  const { shop } = useSession();
  const settings = usePrintSettings();
  const [rows, setRows] = useState<LabelRow[]>(() => initial.map((r) => ({ ...r, quantity: Math.min(MAX_LABEL_COPIES, Math.max(1, r.quantity)) })));
  const [size, setSize] = useState<LabelSize | null>(null);
  const [showPrice, setShowPrice] = useState(() => initial.length > 0 && initial.every((r) => r.product.kind === 'ACCESSORY'));
  const labelSize: LabelSize = size ?? settings.data?.labelSize ?? '57x32';

  // New initial rows (e.g. loaded after opening) replace the list: derived state, not an effect.
  const [prevInitial, setPrevInitial] = useState(initial);
  if (prevInitial !== initial) {
    setPrevInitial(initial);
    setRows(initial.map((r) => ({ ...r, quantity: Math.min(MAX_LABEL_COPIES, Math.max(1, r.quantity)) })));
  }

  const add = (p: LabelProduct) =>
    setRows((rs) => (rs.some((r) => r.product.id === p.id) ? rs.map((r) => (r.product.id === p.id ? { ...r, quantity: Math.min(MAX_LABEL_COPIES, r.quantity + 1) } : r)) : [...rs, { product: p, quantity: 1 }]));
  useScanCapture({
    isEnabled: canAdd,
    onScan: (code) => {
      void lookupProduct(code).then((r) => r?.product && add(r.product));
    },
  });

  const total = labelCount(rows);
  const tooMany = total > MAX_LABELS_PER_JOB;
  const tooLong = rows.filter((r) => r.product.barcode && !barcodeFitsLabel(r.product.barcode, labelSize));
  const suffix = labelPriceSuffix(shop.country, shop.pricesIncludeTax);
  const sample = formatMoney(1299, { currency: shop.currency, locale: shop.locale });

  const print = () => {
    const key = saveLabelJob({ items: rows.map((r) => ({ productId: r.product.id, quantity: r.quantity })), labelSize, showPrice });
    window.open(`/print/products/labels?job=${key}`, '_blank');
    onClose();
  };

  const columns: TableColumn<LabelRow>[] = [
    {
      key: 'product',
      header: 'Product',
      width: proportional(1, { minWidth: 200 }),
      renderCell: (r) => (
        <VStack gap={0.5}>
          <Text weight="medium" maxLines={2}>
            {r.product.name}
          </Text>
          <Text type="supporting" color="secondary">
            {r.product.barcode ? `Prints barcode ${r.product.barcode}` : `Prints SKU ${r.product.sku} (no barcode)`}
          </Text>
        </VStack>
      ),
    },
    {
      key: 'copies',
      header: 'Copies',
      width: pixel(120),
      renderCell: (r) => (
        <NumberInput
          label={`Copies of ${r.product.name}`}
          isLabelHidden
          size="sm"
          isIntegerOnly
          min={1}
          max={MAX_LABEL_COPIES}
          value={r.quantity}
          onChange={(v) => setRows((rs) => rs.map((x) => (x.product.id === r.product.id ? { ...x, quantity: Math.min(MAX_LABEL_COPIES, Math.max(1, v ?? 1)) } : x)))}
        />
      ),
    },
    {
      key: 'remove',
      header: '',
      width: pixel(48),
      renderCell: (r) => (
        <IconButton
          label={`Remove ${r.product.name}`}
          icon={<Icon icon={XMarkIcon} />}
          variant="ghost"
          size="sm"
          onClick={() => setRows((rs) => rs.filter((x) => x.product.id !== r.product.id))}
        />
      ),
    },
  ];

  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={600}>
      <DialogHeader title="Print labels" onOpenChange={(o) => !o && onClose()} />
      <VStack
        gap={4}
        padding={6}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && rows.length && !tooMany) print();
        }}
      >
        {canAdd ? <ProductPicker onPick={add} width="100%" /> : null}
        <Table data={rows} idKey={(r) => r.product.id} columns={columns} density="compact" emptyState={<Text color="secondary">Add a product to print</Text>} />
        <SegmentedControl label="Label size" value={labelSize} onChange={(v) => setSize(v as LabelSize)}>
          <SegmentedControlItem value="57x32" label={SIZE_TEXT['57x32']} />
          <SegmentedControlItem value="51x25" label={SIZE_TEXT['51x25']} />
        </SegmentedControl>
        <Switch label="Show price" description={`Prices print as ${sample}${suffix ? ` ${suffix}` : ''}`} value={showPrice} onChange={setShowPrice} />
        {showPrice && shop.country === 'GB' && !shop.pricesIncludeTax ? (
          <Banner status="warning" title="Labels will say 'excl. VAT'. Shelf prices for consumers in the UK must include VAT." />
        ) : null}
        {tooLong.length ? (
          <Banner
            status="warning"
            title={`${tooLong.length} ${tooLong.length === 1 ? 'barcode is' : 'barcodes are'} too long for ${SIZE_TEXT[labelSize]} labels: ${tooLong.map((r) => r.product.name).join(', ')}`}
            description="Try 57 × 32 mm, or remove the barcode so the SKU prints."
          />
        ) : null}
        {tooMany ? <Banner status="error" title={`Up to ${MAX_LABELS_PER_JOB} labels per print. Remove some.`} /> : null}
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <Text color="secondary" hasTabularNumbers aria-live="polite">
            {`${total} ${total === 1 ? 'label' : 'labels'}`}
          </Text>
          <DialogFooter>
            <Button label="Cancel" variant="secondary" onClick={onClose} />
            <Button
              label={`Print ${total} ${total === 1 ? 'label' : 'labels'}`}
              variant="primary"
              isDisabled={rows.length === 0 || tooMany}
              tooltip={rows.length === 0 ? 'Add a product to print' : undefined}
              onClick={print}
            />
          </DialogFooter>
        </HStack>
      </VStack>
    </Dialog>
  );
}
