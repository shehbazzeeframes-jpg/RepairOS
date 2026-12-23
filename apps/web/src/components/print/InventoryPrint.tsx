'use client';

/*
 * Sprint 4 print routes (spec sprint4 §11.1, §13.5): product labels from a sessionStorage job, and purchase orders.
 * Same pattern as Sprint 3 PrintPreview: print-data → `@repairos/print` HTML → sandboxed iframe → print() once.
 */

import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { PrinterIcon } from '@heroicons/react/24/outline';
import {
  INVENTORY_PATHS,
  PURCHASING_PATHS,
  ProductLabelsData,
  PurchaseOrderPrintData,
  type LabelSize,
  type ProductLabelsInput,
} from '@repairos/contracts';
import { renderProductLabels, renderPurchaseOrder } from '@repairos/print';
import { useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState, type CSSProperties } from 'react';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { readLabelJob } from '@/lib/label-job';
import { LABEL_SIZE_TO_PRINT } from '@/lib/print-mapping';
import { useShopId } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { toDataUrl } from './PrintPreview';

const frame = (wide: boolean): CSSProperties => ({
  width: wide ? '100%' : 'calc(var(--spacing-10) * 8)',
  height: '75vh',
  border: 'var(--border-width) solid var(--color-border)',
  borderRadius: 'var(--radius-container)',
  backgroundColor: 'var(--color-background-card)',
});

function Frame({ title, html, wide }: { title: string; html: string; wide: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const printed = useRef(false);
  return (
    <HStack hAlign="center">
      {/* Sandboxed as in Sprint 3: no scripts; same-origin so this page can call print(). */}
      <iframe
        ref={ref}
        title={`${title} preview`}
        srcDoc={html}
        sandbox="allow-modals allow-same-origin"
        style={frame(wide)}
        onLoad={() => {
          const w = ref.current?.contentWindow;
          if (!w || printed.current) return;
          printed.current = true;
          w.focus();
          w.print();
        }}
        data-testid="print-frame"
      />
    </HStack>
  );
}

function Toolbar({ title, extra, onPrint }: { title: string; extra?: React.ReactNode; onPrint: () => void }) {
  return (
    <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
      <Heading level={1}>{title}</Heading>
      <HStack gap={2} vAlign="center" wrap="wrap">
        {extra}
        <Button label="Print again" variant="primary" icon={<Icon icon={PrinterIcon} />} onClick={onPrint} />
        <Button label="Close" variant="secondary" onClick={() => window.close()} />
      </HStack>
    </HStack>
  );
}

const printFrame = () => document.querySelector<HTMLIFrameElement>('[data-testid="print-frame"]')?.contentWindow?.print();

export function ProductLabelsPrint({ jobKey }: { jobKey: string | null }) {
  const shopId = useShopId();
  const job = useMemo(() => readLabelJob(jobKey), [jobKey]);
  const [size, setSize] = useState<LabelSize | null>(null);
  const labelSize = size ?? job?.labelSize ?? '57x32';
  const q = useQuery({
    queryKey: ['shop', shopId, 'labels-print', jobKey, labelSize],
    queryFn: () =>
      apiFetch(INVENTORY_PATHS.labelsPrintData, ProductLabelsData, {
        method: 'POST',
        json: { items: job!.items, labelSize, showPrice: job!.showPrice } satisfies ProductLabelsInput,
      }),
    enabled: !!job,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const html = useMemo(
    () =>
      q.data
        ? renderProductLabels(
            {
              shop: { name: q.data.shop.name, locale: q.data.shop.locale },
              labels: q.data.labels.map((l) => ({ ...l, price: l.price ? { ...l.price, suffix: l.price.suffix ?? null } : null })),
            },
            { size: LABEL_SIZE_TO_PRINT[q.data.labelSize] },
          )
        : null,
    [q.data],
  );
  if (!job)
    return <EmptyState headingLevel={1} title="This print job isn't available" description="Open Print labels again from the product." />;
  if (q.isPending)
    return (
      <VStack gap={3} padding={8} hAlign="center" aria-busy="true">
        <Spinner label="Preparing labels…" />
      </VStack>
    );
  if (q.isError || !html)
    return <EmptyState headingLevel={1} title="Couldn't prepare the labels." description={errorMessage(q.error)} actions={<Button label="Try again" variant="primary" onClick={() => void q.refetch()} />} />;
  const title = `Labels · ${q.data.totalLabels}`;
  return (
    <VStack gap={4} padding={4}>
      <title>{`${title} · RepairOS`}</title>
      <Toolbar
        title={title}
        onPrint={printFrame}
        extra={
          <SegmentedControl label="Label size" size="sm" value={labelSize} onChange={(v) => setSize(v as LabelSize)}>
            <SegmentedControlItem value="57x32" label="57 × 32 mm" />
            <SegmentedControlItem value="51x25" label="2 × 1 in" />
          </SegmentedControl>
        }
      />
      <Text type="supporting" color="secondary">
        Choose the label paper and “Margins: none” in the print dialog.
      </Text>
      <Frame key={labelSize} title={title} html={html} wide={false} />
    </VStack>
  );
}

export function PurchaseOrderPrint({ id }: { id: string }) {
  const shopId = useShopId();
  const q = useQuery({
    queryKey: ['shop', shopId, 'po-print', id],
    queryFn: async () => {
      const d = await apiFetch(apiPath(PURCHASING_PATHS.printData, { id }), PurchaseOrderPrintData);
      return { d, logo: await toDataUrl(d.shop.logoUrl) };
    },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const html = useMemo(() => {
    if (!q.data) return null;
    const { d, logo } = q.data;
    return renderPurchaseOrder({
      paperSize: d.paperSize,
      shop: { ...d.shop, logoDataUrl: logo },
      title: d.title,
      numberLabel: d.numberLabel,
      isDraft: d.isDraft,
      orderedAt: d.orderedAt,
      expectedAt: d.expectedAt,
      supplier: d.supplier,
      lines: d.lines,
      totalMinor: d.totalMinor,
      taxNote: d.taxNote,
      supplierNote: d.supplierNote,
    });
  }, [q.data]);
  if (q.isPending)
    return (
      <VStack gap={3} padding={8} hAlign="center" aria-busy="true">
        <Spinner label="Preparing purchase order…" />
      </VStack>
    );
  if (q.isError || !html || !q.data)
    return <EmptyState headingLevel={1} title="Couldn't prepare the purchase order." description={errorMessage(q.error)} actions={<Button label="Try again" variant="primary" onClick={() => void q.refetch()} />} />;
  return (
    <VStack gap={4} padding={4}>
      <title>{`${q.data.d.title} · RepairOS`}</title>
      <Toolbar title={q.data.d.title} onPrint={printFrame} />
      <Text type="supporting" color="secondary">
        To email it, choose “Save as PDF” in the print dialog.
      </Text>
      <Frame title={q.data.d.title} html={html} wide />
    </VStack>
  );
}
