'use client';

/*
 * Sales print (spec sprint5 §13): print-data → `@repairos/print` `renderSalesDocument` HTML → sandboxed iframe →
 * print() once. Opening a print view records one print (POST …/print-log, E30), so the next print-data answers
 * `copy: true` and the reprint says COPY; the open view keeps the data it loaded (no refetch), and the query is dropped
 * on unmount so a later open asks again. `SalesPrintFrame` prints in-place (hidden, D8: no popup),
 * `SalesPrintPreview` is the `/print/*` route page, `EmailReceiptDialog` resends a document. Thermal rolls are
 * measured on the first load and re-rendered at that length, as the Sprint 3 intake receipt.
 */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import { PrinterIcon } from '@heroicons/react/24/outline';
import type { DocumentPaper, SalesPrintData, SalesPrintFormat } from '@repairos/contracts';
import { renderSalesDocument, salesReceiptPaper } from '@repairos/print';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { NoAccess } from '@/components/PageStates';
import { toDataUrl } from '@/components/print/PrintPreview';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { thermalLengthMm } from '@/lib/print-mapping';
import { emailDocument, getSalesPrintData, logSalesPrint, type EmailDocument, type SalesPrintKind } from '@/lib/sales-api';
import { maskEmail } from '@/lib/sales-display';
import { useShopId } from '@/lib/shop-context';

const frame = (thermal: boolean): CSSProperties => ({
  width: thermal ? 'calc(var(--spacing-10) * 9)' : '100%',
  height: '75vh',
  border: 'var(--border-width) solid var(--color-border)',
  borderRadius: 'var(--radius-container)',
  backgroundColor: 'var(--color-background-card)',
});

/** The print-log format for what is on screen: the roll, or the shop's full-page size. */
export function salesPrintFormat(d: Pick<SalesPrintData, 'paper' | 'settings'>): SalesPrintFormat {
  return d.paper === 'THERMAL_80' ? 'THERMAL_80' : d.settings.paperSize === 'LETTER' ? 'LETTER' : 'A4';
}

function usePrintData(kind: SalesPrintKind, id: string, paper: DocumentPaper, live: boolean) {
  const shopId = useShopId();
  return useQuery({
    queryKey: ['shop', shopId, 'sales-print', kind, id, paper, live],
    queryFn: async () => {
      const d = await getSalesPrintData(kind, id, { paper, live });
      return { d, logo: await toDataUrl(d.shop.logo?.url) };
    },
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

/** Render with the package renderer; thermal rolls re-render at the measured length. */
function useSalesHtml(data: { d: SalesPrintData; logo: string | null } | undefined, lengthMm: number | null) {
  return useMemo(() => {
    if (!data) return null;
    const paper = salesReceiptPaper(data.d.paper, data.d.settings.paperSize);
    return renderSalesDocument(data.d, {
      paper,
      logoDataUrl: data.logo,
      ...(paper === 'thermal-80mm' && lengthMm ? { thermalLengthMm: lengthMm } : {}),
    });
  }, [data, lengthMm]);
}

/** Records one print per open view and paper (E30). Live X-reports are never stored by the API. */
function usePrintLog(kind: SalesPrintKind, id: string, d: SalesPrintData | undefined, live: boolean, copies = 1) {
  const logged = useRef<string | null>(null);
  useEffect(() => {
    if (!d) return;
    const format = salesPrintFormat(d);
    if (logged.current === format) return;
    logged.current = format;
    void logSalesPrint(kind, id, { format, copies, ...(live ? { live: true } : {}) }).catch(() => undefined);
  }, [kind, id, d, live, copies]);
}

/** Measure-then-print onLoad handler shared by the hidden frame and the preview. */
function usePrintOnLoad(thermal: boolean, lengthMm: number | null, setLengthMm: (n: number) => void, after?: () => void) {
  const ref = useRef<HTMLIFrameElement>(null);
  const printed = useRef(false);
  const onLoad = () => {
    const w = ref.current?.contentWindow;
    if (!w) return;
    if (thermal && lengthMm === null) {
      const roll = w.document.querySelector<HTMLElement>('.roll');
      setLengthMm(thermalLengthMm(roll?.getBoundingClientRect().height ?? 1000));
      return;
    }
    if (printed.current) return;
    printed.current = true;
    w.focus();
    w.print();
    after?.();
  };
  return { ref, onLoad, reset: () => (printed.current = false) };
}

/** Prints once in a hidden iframe inside the current page (after-checkout print, Print receipt buttons). */
export function SalesPrintFrame({ kind, id, paper, live = false, onDone }: { kind: SalesPrintKind; id: string; paper: DocumentPaper; live?: boolean; onDone: () => void }) {
  const data = usePrintData(kind, id, paper, live);
  const [lengthMm, setLengthMm] = useState<number | null>(null);
  const html = useSalesHtml(data.data, lengthMm);
  usePrintLog(kind, id, data.data?.d, live);
  const { ref, onLoad } = usePrintOnLoad(paper === 'THERMAL_80', lengthMm, setLengthMm, () => setTimeout(onDone, 500));
  if (data.isError) return <Banner status="error" title={`Couldn't print. ${errorMessage(data.error)}`} isDismissable onDismiss={onDone} />;
  if (!html) return <Text aria-live="polite">Printing…</Text>;
  return (
    <VisuallyHidden>
      <iframe ref={ref} title="Print" srcDoc={html} sandbox="allow-modals allow-same-origin" onLoad={onLoad} />
    </VisuallyHidden>
  );
}

const TITLES: Record<SalesPrintKind, string> = { invoice: 'Invoice', credit_note: 'Credit note', payment: 'Receipt', register_session: 'Register report' };

/** `/print/{invoices|credit-notes|payments|register-sessions}/[id]?format=&live=1` */
export function SalesPrintPreview({ kind, id, format, live = false }: { kind: SalesPrintKind; id: string; format: string | null; live?: boolean }) {
  const router = useRouter();
  const [paper, setPaper] = useState<DocumentPaper>(format === 'FULL_PAGE' ? 'FULL_PAGE' : 'THERMAL_80');
  const [lengthMm, setLengthMm] = useState<number | null>(null);
  const data = usePrintData(kind, id, paper, live);
  const html = useSalesHtml(data.data, lengthMm);
  usePrintLog(kind, id, data.data?.d, live);
  const { ref: frameRef, onLoad, reset } = usePrintOnLoad(paper === 'THERMAL_80', lengthMm, setLengthMm);
  const changePaper = (p: DocumentPaper) => {
    setLengthMm(null);
    reset();
    setPaper(p);
  };
  if (data.isPending)
    return (
      <VStack gap={3} padding={8} hAlign="center" aria-busy="true">
        <Spinner label="Preparing…" />
      </VStack>
    );
  if (data.isError || !data.data) {
    if (hasErrorCode(data.error, 'FORBIDDEN')) return <NoAccess />;
    return (
      <EmptyState
        headingLevel={1}
        title="Couldn't prepare the document."
        description={errorMessage(data.error)}
        actions={<Button label="Try again" variant="primary" onClick={() => void data.refetch()} />}
      />
    );
  }
  const d = data.data.d;
  return (
    <VStack gap={4} padding={4}>
      <title>{`${d.title} · RepairOS`}</title>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <HStack gap={2} vAlign="center">
          <Heading level={1}>{d.title || TITLES[kind]}</Heading>
          {d.copy ? <Badge variant="info" label="Reprint: prints COPY" /> : null}
        </HStack>
        <HStack gap={2} vAlign="center" wrap="wrap">
          <SegmentedControl label="Format" size="sm" value={paper} onChange={(v) => changePaper(v as DocumentPaper)}>
            <SegmentedControlItem value="THERMAL_80" label="80 mm" />
            <SegmentedControlItem value="FULL_PAGE" label={d.settings.paperSize === 'LETTER' ? 'Letter' : 'A4'} />
          </SegmentedControl>
          <Button label="Print again" variant="primary" icon={<Icon icon={PrinterIcon} />} onClick={() => frameRef.current?.contentWindow?.print()} />
          <Button label="Close" variant="secondary" onClick={() => (window.close(), setTimeout(() => router.back(), 150))} />
        </HStack>
      </HStack>
      {html ? (
        <HStack hAlign="center">
          <iframe ref={frameRef} title={`${d.title} preview`} srcDoc={html} sandbox="allow-modals allow-same-origin" style={frame(paper === 'THERMAL_80')} onLoad={onLoad} />
        </HStack>
      ) : null}
    </VStack>
  );
}

export function EmailReceiptDialog({ doc, id, defaultTo, onClose }: { doc: EmailDocument; id: string; defaultTo: string; onClose: () => void }) {
  const toast = useToast();
  const [to, setTo] = useState(defaultTo);
  const send = useMutation({
    mutationFn: () => emailDocument(doc, id, to.trim() || null),
    onSuccess: () => {
      toast({ body: `Receipt sent to ${maskEmail(to.trim())}` });
      onClose();
    },
  });
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onClose()} purpose="form" width={440}>
      <DialogHeader title="Email receipt" onOpenChange={(o) => !o && onClose()} />
      <VStack gap={4} padding={6}>
        <TextInput label="Email address" type="email" hasAutoFocus value={to} onChange={setTo} status={send.isError ? { type: 'error', message: hasErrorCode(send.error, 'EMAIL_REQUIRED') ? 'Enter an email address' : errorMessage(send.error) } : undefined} />
        <DialogFooter>
          <Button label="Cancel" variant="secondary" onClick={onClose} />
          <Button label="Send" variant="primary" isLoading={send.isPending} isDisabled={!to.trim()} onClick={() => send.mutate()} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}
