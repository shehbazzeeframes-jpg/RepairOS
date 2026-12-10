'use client';

/*
 * Print preview route (spec sprint3 §7.2): print-data from the API → `@repairos/print` HTML →
 * iframe `srcDoc` → `contentWindow.print()` once. Thermal receipts are measured on the first render
 * and re-rendered with `thermalLengthMm` so the roll is one continuous page (decision log). The
 * print is logged once per open. No app shell; the toolbar is not part of the printed document.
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
  PRINT_PATHS,
  PrintData,
  PrintLogResponse,
  type PrintDocument,
  type PrintFormat,
} from '@repairos/contracts';
import { renderDeviceLabel, renderIntakeReceipt } from '@repairos/print';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { NoAccess } from '@/components/PageStates';
import { apiFetch } from '@/lib/api';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import {
  LABEL_SIZE_TO_PRINT,
  PRINT_FORMAT_TO_PAPER,
  PRINT_TITLES,
  labelFormatFor,
  labelInput,
  receiptFormatFor,
  receiptInput,
  thermalLengthMm,
  type PrintImages,
} from '@/lib/print-mapping';
import { LAST_RECEIPT_FORMAT_KEY, readLocal, writeLocal } from '@/lib/print-local';
import { useShopId } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';

/** Signed URL → data URL (the print HTML's CSP blocks network images). null when it can't be read. */
export async function toDataUrl(url: string | null | undefined): Promise<string | null> {
  if (!url) return null;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    return await new Promise((resolve) => {
      const r = new FileReader();
      r.onload = () => resolve(typeof r.result === 'string' ? r.result : null);
      r.onerror = () => resolve(null);
      r.readAsDataURL(blob);
    });
  } catch {
    return null;
  }
}

const PAPER_WIDTH: Record<string, string> = {
  THERMAL_80: 'calc(var(--spacing-10) * 9)',
  A4: '100%',
  LETTER: '100%',
  LABEL_57x32: 'calc(var(--spacing-10) * 7)',
  LABEL_51x25: 'calc(var(--spacing-10) * 7)',
};

/** The printed document lives in an iframe (no Astryx equivalent); tokens for its frame. */
const frame = (format: PrintFormat): CSSProperties => ({
  width: PAPER_WIDTH[format] ?? '100%',
  height: '75vh',
  border: 'var(--border-width) solid var(--color-border)',
  borderRadius: 'var(--radius-container)',
  backgroundColor: 'var(--color-background-card)',
});

export function PrintPreview({
  ticketId,
  document: doc,
  format: askedFormat,
  copies,
  isSample,
  isSameTab,
}: {
  ticketId: string;
  document: PrintDocument;
  format: string | null;
  copies: number;
  isSample: boolean;
  isSameTab: boolean;
}) {
  const shopId = useShopId();
  const router = useRouter();
  const data = useQuery({
    queryKey: ['shop', shopId, 'print-data', ticketId, doc, isSample],
    queryFn: async () => {
      const path = isSample
        ? apiPath(PRINT_PATHS.printPreview, {}, { document: doc })
        : apiPath(PRINT_PATHS.printData, { id: ticketId }, { document: doc });
      const d = await apiFetch(path, PrintData);
      const images: PrintImages =
        d.document === 'intake_receipt'
          ? { logoDataUrl: await toDataUrl(d.shop.logo?.url), signatureDataUrl: await toDataUrl(d.signature?.image.url) }
          : {};
      return { d, images };
    },
    staleTime: Infinity,
    refetchOnWindowFocus: false,
  });
  const [format, setFormat] = useState<PrintFormat | null>(null);
  const [lengthMm, setLengthMm] = useState<number | null>(null);
  const iframe = useRef<HTMLIFrameElement>(null);
  const printed = useRef(false);
  const logged = useRef(false);

  const d = data.data?.d;
  const effectiveFormat: PrintFormat | null = !d
    ? null
    : d.document === 'device_label'
      ? labelFormatFor(d.labelSize)
      : (format ?? receiptFormatFor(askedFormat, readLocal(LAST_RECEIPT_FORMAT_KEY), d.settings));
  const isThermal = effectiveFormat === 'THERMAL_80';

  const images = data.data?.images;
  const html = useMemo(() => {
    if (!d || !effectiveFormat) return null;
    if (d.document === 'device_label') return renderDeviceLabel(labelInput(d), { size: LABEL_SIZE_TO_PRINT[d.labelSize] });
    const paper = PRINT_FORMAT_TO_PAPER[effectiveFormat] ?? 'a4';
    return renderIntakeReceipt(receiptInput(d, images), {
      paper,
      ...(paper === 'thermal-80mm' && lengthMm ? { thermalLengthMm: lengthMm } : {}),
    });
  }, [d, effectiveFormat, lengthMm, images]);

  // Log once per open (PR1.5), not for the settings sample.
  useEffect(() => {
    if (!d || !effectiveFormat || isSample || logged.current) return;
    logged.current = true;
    void apiFetch(apiPath(PRINT_PATHS.printLog, { id: ticketId }), PrintLogResponse, {
      method: 'POST',
      json: { document: doc, format: effectiveFormat, copies },
    }).catch(() => undefined);
  }, [d, effectiveFormat, isSample, ticketId, doc, copies]);

  const onFrameLoad = () => {
    const w = iframe.current?.contentWindow;
    if (!w) return;
    if (isThermal && lengthMm === null) {
      // First render: measure the roll, then re-render at that length (prints after the second load).
      const roll = w.document.querySelector<HTMLElement>('.roll');
      setLengthMm(thermalLengthMm(roll?.getBoundingClientRect().height ?? 1000));
      return;
    }
    if (!printed.current) {
      printed.current = true;
      w.focus();
      w.print();
    }
  };

  const printAgain = () => {
    iframe.current?.contentWindow?.focus();
    iframe.current?.contentWindow?.print();
  };
  const close = () => {
    if (isSameTab) router.back();
    else {
      window.close();
      // window.close() is ignored for tabs this page didn't open: fall back to history.
      setTimeout(() => router.back(), 150);
    }
  };

  if (data.isPending)
    return (
      <VStack gap={3} padding={8} hAlign="center" aria-busy="true">
        <Spinner label={doc === 'device_label' ? 'Preparing label…' : 'Preparing receipt…'} />
        <Text color="secondary">{doc === 'device_label' ? 'Preparing label…' : 'Preparing receipt…'}</Text>
      </VStack>
    );
  if (data.isError || !d || !effectiveFormat) {
    if (hasErrorCode(data.error, 'FORBIDDEN')) return <NoAccess />;
    return (
      <EmptyState
        headingLevel={1}
        title={doc === 'device_label' ? "Couldn't prepare the label." : "Couldn't prepare the receipt."}
        description={errorMessage(data.error)}
        actions={<Button label="Try again" variant="primary" onClick={() => void data.refetch()} />}
      />
    );
  }

  const title = `${PRINT_TITLES[doc]} ${'ticket' in d ? d.ticket.numberLabel : ''}`.trim();
  return (
    <VStack gap={4} padding={4}>
      <title>{`${title} · RepairOS`}</title>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <Heading level={1}>{isSample ? `${PRINT_TITLES[doc]} (sample)` : title}</Heading>
        <HStack gap={2} vAlign="center" wrap="wrap">
          {d.document === 'intake_receipt' ? (
            <SegmentedControl
              label="Format"
              size="sm"
              value={effectiveFormat}
              onChange={(v) => {
                writeLocal(LAST_RECEIPT_FORMAT_KEY, v);
                setLengthMm(null);
                setFormat(v as PrintFormat);
              }}
            >
              <SegmentedControlItem value="THERMAL_80" label="Thermal 80 mm" />
              <SegmentedControlItem
                value={d.settings.paperSize === 'LETTER' ? 'LETTER' : 'A4'}
                label={d.settings.paperSize === 'LETTER' ? 'Letter' : 'A4'}
              />
            </SegmentedControl>
          ) : copies > 1 ? (
            <Text color="secondary">{`Set Copies to ${copies} in the print dialog`}</Text>
          ) : null}
          <Button label="Print again" variant="primary" icon={<Icon icon={PrinterIcon} />} onClick={printAgain} />
          <Button label={isSameTab ? 'Back' : 'Close'} variant="secondary" onClick={close} />
        </HStack>
      </HStack>
      <Text type="supporting" color="secondary">
        Choose the matching paper and “Margins: none” in the print dialog.
      </Text>
      {html ? (
        <HStack hAlign="center">
          {/*
            L9: sandboxed. No allow-scripts (the print HTML has none and its own CSP); allow-modals so
            print() opens the dialog; allow-same-origin because this page calls contentWindow.print()
            and measures the thermal roll in the frame's document, which a cross-origin (opaque)
            frame refuses. Without allow-scripts the frame still can't run code with that origin.
          */}
          <iframe
            ref={iframe}
            title={`${PRINT_TITLES[doc]} preview`}
            srcDoc={html}
            sandbox="allow-modals allow-same-origin"
            style={frame(effectiveFormat)}
            onLoad={onFrameLoad}
          />
        </HStack>
      ) : null}
    </VStack>
  );
}
