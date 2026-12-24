'use client';

/*
 * Print menu on the ticket header (spec sprint3 §7.1, replaces the Sprint 2 placeholder): intake
 * receipt in the default format or a chosen one, device label with copies, invoice (later), copy /
 * reset the status link.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import type { DropdownMenuOption } from '@astryxdesign/core/DropdownMenu';
import { PrinterIcon } from '@heroicons/react/24/outline';
import {
  MAX_PRINT_COPIES,
  PRINT_PATHS,
  PUBLIC_PATHS,
  PublicLinkResponse,
  ResetPublicLinkResponse,
  type PrintDocument,
  type TicketDetail,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useCan } from '@/components/RequirePermission';
import { useMoney } from '@/components/quote/QuotePanel';
import { apiFetch } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { LAST_RECEIPT_FORMAT_KEY, readLocal } from '@/lib/print-local';
import { apiPath, usePrintSettings } from '@/lib/sprint3-queries';

const FORMAT_LABEL: Record<string, string> = { THERMAL_80: '80 mm', A4: 'A4', LETTER: 'Letter' };

/** `/print/tickets/:id/:document?format=&copies=` */
export function printViewHref(ticketId: string, document: PrintDocument, params: Record<string, string | number> = {}): string {
  const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const s = q.toString();
  return `${apiPath(PRINT_PATHS.webPrintView, { id: ticketId, document })}${s ? `?${s}` : ''}`;
}

/** Opens the preview in a new tab; when the browser blocks it, the same tab (with a Back button). */
export function useOpenPrint() {
  const router = useRouter();
  return (href: string) => {
    const w = typeof window !== 'undefined' ? window.open(href, '_blank') : null;
    if (!w) router.push(`${href}${href.includes('?') ? '&' : '?'}sameTab=1`);
  };
}

export function PrintMenu({
  ticket,
  isOpen,
  onOpenChange,
}: {
  ticket: TicketDetail;
  isOpen: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const can = useCan();
  const money = useMoney();
  const showToast = useToast();
  const open = useOpenPrint();
  const settings = usePrintSettings();
  const [dialog, setDialog] = useState<'format' | 'label' | 'reset' | null>(null);
  const [format, setFormat] = useState('THERMAL_80');
  const [copies, setCopies] = useState(1);
  const fullPage = settings.data?.paperSize === 'LETTER' ? 'LETTER' : 'A4';
  const remembered = readLocal(LAST_RECEIPT_FORMAT_KEY);
  const defaultFormat =
    remembered === 'THERMAL_80' || remembered === 'A4' || remembered === 'LETTER'
      ? remembered
      : settings.data?.defaultReceiptFormat === 'FULL_PAGE'
        ? fullPage
        : 'THERMAL_80';
  const labelSize = settings.data?.labelSize === '51x25' ? '2 × 1 in' : '57 × 32 mm';

  const copyLink = useMutation({
    mutationFn: () => apiFetch(apiPath(PUBLIC_PATHS.copyLink, { id: ticket.id }), PublicLinkResponse, { method: 'POST' }),
    onSuccess: async (r) => {
      await navigator.clipboard?.writeText(r.url).catch(() => undefined);
      showToast({ body: 'Status link copied' });
    },
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });
  const reset = useMutation({
    mutationFn: () => apiFetch(apiPath(PUBLIC_PATHS.resetLink, { id: ticket.id }), ResetPublicLinkResponse, { method: 'POST' }),
    onSuccess: () => showToast({ body: 'Status link reset' }),
    onError: (e) => showToast({ body: errorMessage(e), type: 'error' }),
  });

  const items: DropdownMenuOption[] = [
    {
      label: 'Intake receipt',
      description: FORMAT_LABEL[defaultFormat],
      onClick: () => open(printViewHref(ticket.id, 'intake_receipt', { format: defaultFormat })),
    },
    {
      label: 'Intake receipt (choose format)…',
      onClick: () => {
        setFormat(defaultFormat === 'THERMAL_80' ? 'THERMAL_80' : fullPage);
        setDialog('format');
      },
    },
    { label: 'Device label', description: labelSize, onClick: () => setDialog('label') },
    { type: 'divider' },
    // Sprint 5 (§8.8): the invoice and deposit receipts open the sales print preview.
    ...(ticket.payment?.invoice
      ? [
          { label: 'Invoice receipt', description: '80 mm', onClick: () => open(`/print/invoices/${ticket.payment!.invoice!.id}?format=THERMAL_80`) },
          { label: 'Invoice', description: fullPage === 'LETTER' ? 'Letter' : 'A4', onClick: () => open(`/print/invoices/${ticket.payment!.invoice!.id}?format=FULL_PAGE`) },
        ]
      : [{ label: 'Invoice', description: ticket.payment ? 'After checkout' : 'Coming with checkout', isDisabled: true }]),
    ...[...(ticket.payment?.deposits ?? [])].reverse().map((d) => ({
      label: 'Deposit receipt',
      description: `${d.businessDate} · ${money(d.amountMinor)}`,
      onClick: () => open(`/print/payments/${d.paymentId}?format=THERMAL_80`),
    })),
    { type: 'divider' },
    { label: 'Copy status link', onClick: () => copyLink.mutate() },
  ];
  if (can('customers.manage')) items.push({ label: 'Reset status link…', onClick: () => setDialog('reset') });

  return (
    <>
      <DropdownMenu
        button={{ label: 'Print', variant: 'ghost', icon: <Icon icon={PrinterIcon} /> }}
        isMenuOpen={isOpen}
        onOpenChange={onOpenChange}
        menuWidth={280}
        items={items}
      />
      <Dialog isOpen={dialog === 'format'} onOpenChange={(o) => !o && setDialog(null)} purpose="form" width={400}>
        <DialogHeader title="Print intake receipt" onOpenChange={(o) => !o && setDialog(null)} />
        <VStack gap={4} padding={6}>
          <RadioList label="Format" value={format} onChange={setFormat}>
            <RadioListItem value="THERMAL_80" label="Thermal 80 mm" description="Receipt printer" />
            <RadioListItem value={fullPage} label={`Full page (${FORMAT_LABEL[fullPage]})`} description="Office printer" />
          </RadioList>
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={() => setDialog(null)} />
            <Button
              label="Print"
              variant="primary"
              onClick={() => {
                setDialog(null);
                open(printViewHref(ticket.id, 'intake_receipt', { format }));
              }}
            />
          </HStack>
        </VStack>
      </Dialog>
      <Dialog isOpen={dialog === 'label'} onOpenChange={(o) => !o && setDialog(null)} purpose="form" width={400}>
        <DialogHeader title="Print device label" onOpenChange={(o) => !o && setDialog(null)} />
        <VStack gap={4} padding={6}>
          <NumberInput
            label="Copies"
            min={1}
            max={MAX_PRINT_COPIES}
            isIntegerOnly
            value={copies}
            onChange={(v) => setCopies(Math.min(MAX_PRINT_COPIES, Math.max(1, v)))}
          />
          <Text color="secondary">{`Label size ${labelSize} (from Settings → Receipts & printing)`}</Text>
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="secondary" onClick={() => setDialog(null)} />
            <Button
              label="Print"
              variant="primary"
              onClick={() => {
                setDialog(null);
                open(printViewHref(ticket.id, 'device_label', { copies }));
              }}
            />
          </HStack>
        </VStack>
      </Dialog>
      <AlertDialog
        isOpen={dialog === 'reset'}
        onOpenChange={(o) => !o && setDialog(null)}
        title="Reset the status link?"
        description="The old link stops working. A new one is made the next time you send an update or print a receipt."
        actionLabel="Reset link"
        onAction={() => {
          setDialog(null);
          reset.mutate();
        }}
      />
    </>
  );
}
