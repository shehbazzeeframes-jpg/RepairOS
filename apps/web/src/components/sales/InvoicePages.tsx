'use client';

/* Invoices list (spec sprint5 §9), invoice page (§10) with Void (§10.3) and Take payment (§10.4), credit note page (§11.3). */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { BreadcrumbItem, Breadcrumbs } from '@astryxdesign/core/Breadcrumbs';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { DropdownMenu } from '@astryxdesign/core/DropdownMenu';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { CheckCircleIcon, DocumentTextIcon, PrinterIcon } from '@heroicons/react/24/outline';
import {
  VOID_NOT_ALLOWED_LABELS,
  VOID_REASON_LABELS,
  type InvoiceDetail,
  type PaymentMethod,
  type VoidReason,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { LoadError, NoAccess, RowsSkeleton } from '@/components/PageStates';
import { TotalsBlock } from '@/components/quote/QuoteParts';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { WriteButton } from '@/components/billing/BillingBanner';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useMoneyAttempt } from '@/lib/money-attempt';
import { lookupDocument, takeInvoicePayment, voidInvoice } from '@/lib/sales-api';
import { negMoney, voidMinutesLeft } from '@/lib/sales-display';
import { useInvalidateMoney, useInvoice, useInvoices, useRefund, useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { isScanShaped } from '@/lib/stock-display';
import { formatDateTime, formatShortDate, formatTime, todayInZone, addDays } from '@/lib/timezone';
import { paidOf, toTenderInput, type TenderDraft } from '@/lib/tenders';
import { ChangeDue, InvoiceStatusBadge, WarrantyText } from './Badges';
import { RefundWizard } from './RefundWizard';
import { RequireSession } from './RegisterBar';
import { useSalesRegister } from './SalesFrame';
import { EmailReceiptDialog, SalesPrintFrame } from './SalesPrint';
import { TenderPanel } from './TenderPanel';
import { saleTotalsView } from './PosPage';
import { gateWriteItem, useCanWrite } from '@/lib/billing';

type Status = '' | 'balance_due' | 'paid' | 'refunded' | 'void';
type Period = 'today' | 'week' | 'all';

// ---------- Invoices list (§9) ----------

export function InvoiceListPage() {
  const { shop } = useSession();
  const can = useCan();
  const money = useMoney();
  const router = useRouter();
  const params = useSearchParams();
  const [status, setStatus] = useState<Status>((params.get('status') as Status) ?? '');
  const [period, setPeriod] = useState<Period>(params.get('status') === 'balance_due' || params.get('q') ? 'all' : 'today');
  const [q, setQ] = useState(params.get('q') ?? '');
  const [method, setMethod] = useState<PaymentMethod | ''>('');
  const [cursor, setCursor] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const today = todayInZone(shop.timezone);
  const query = new URLSearchParams({
    limit: '25',
    ...(status ? { status } : {}),
    ...(period === 'today' ? { from: today, to: today } : period === 'week' ? { from: addDays(today, -6), to: today } : {}),
    ...(q.trim() ? { q: q.trim() } : {}),
    ...(method ? { method } : {}),
    ...(params.get('customerId') ? { customerId: params.get('customerId')! } : {}),
    ...(params.get('sessionId') ? { sessionId: params.get('sessionId')! } : {}),
    ...(cursor ? { cursor } : {}),
  }).toString();
  const list = useInvoices(query);
  useHotkeys([{ keys: '/', onPress: () => searchRef.current?.focus() }]);
  const onSearchEnter = async () => {
    if (!isScanShaped(q)) return;
    const hit = await lookupDocument(q.trim());
    if (hit) router.push(hit.kind === 'invoice' ? `/sales/invoices/${hit.id}` : `/sales/credit-notes/${hit.id}`);
  };
  const filtered = !!(status || q || method || period !== 'today');

  return (
    <VStack gap={4}>
      <HStack gap={3} wrap="wrap" vAlign="end">
        <SegmentedControl label="Status" size="sm" value={status || 'all'} onChange={(v) => (setStatus(v === 'all' ? '' : (v as Status)), setCursor(null))}>
          <SegmentedControlItem value="all" label="All" />
          <SegmentedControlItem value="balance_due" label="Balance due" />
          <SegmentedControlItem value="paid" label="Paid" />
          <SegmentedControlItem value="refunded" label="Refunded" />
          <SegmentedControlItem value="void" label="Void" />
        </SegmentedControl>
        <TextInput
          ref={searchRef}
          label="Search"
          isLabelHidden
          type="search"
          placeholder="Search number, customer, phone or ticket"
          value={q}
          onChange={(v) => (setQ(v), setCursor(null))}
          onEnter={() => void onSearchEnter()}
          width={320}
        />
        <Selector
          label="Period"
          size="sm"
          value={period}
          onChange={(v) => (setPeriod((v ?? 'today') as Period), setCursor(null))}
          options={[
            { value: 'today', label: 'Today' },
            { value: 'week', label: 'Last 7 days' },
            { value: 'all', label: 'All time' },
          ]}
        />
        <Selector
          label="Method"
          size="sm"
          value={method}
          onChange={(v) => (setMethod((v ?? '') as PaymentMethod | ''), setCursor(null))}
          options={[
            { value: '', label: 'Any' },
            { value: 'CASH', label: 'Cash' },
            { value: 'CARD', label: 'Card' },
            { value: 'OTHER', label: 'Other' },
          ]}
        />
      </HStack>
      {status === 'balance_due' && list.data?.owedTotalMinor != null ? (
        <Text color="secondary">{`${list.data.items.length} invoices · ${money(list.data.owedTotalMinor)} owed`}</Text>
      ) : null}
      {list.isPending ? (
        <RowsSkeleton rows={8} />
      ) : list.isError ? (
        <LoadError error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.items.length === 0 ? (
        filtered && list.data.hasAny !== false ? (
          <EmptyState
            headingLevel={2}
            title={isScanShaped(q) ? `No invoice or credit note ${q.trim()}` : 'No invoices match these filters'}
            actions={<Button label="Clear filters" variant="secondary" onClick={() => (setStatus(''), setQ(''), setMethod(''), setPeriod('all'))} />}
          />
        ) : (
          <EmptyState
            headingLevel={2}
            icon={<Icon icon={DocumentTextIcon} size="lg" color="secondary" />}
            title="No sales yet"
            description="Invoices show here when you complete a sale."
            actions={can('pos.sell') ? <WriteButton label="New sale" variant="primary" href="/sales" /> : undefined}
          />
        )
      ) : (
        <Table
          aria-label="Invoices"
          idKey="id"
          density="balanced"
          data={list.data.items}
          columns={[
            {
              key: 'number',
              header: 'Invoice',
              width: pixel(140),
              renderCell: (i) => (
                <VStack gap={0.5}>
                  <Link href={`/sales/invoices/${i.id}`}>{i.numberDisplay}</Link>
                  <Text type="supporting" color="secondary">
                    {formatTime(i.issuedAt, shop)}
                  </Text>
                </VStack>
              ),
            },
            { key: 'date', header: 'Date', width: pixel(110), renderCell: (i) => <Text>{formatShortDate(i.issuedAt, shop)}</Text> },
            { key: 'customer', header: 'Customer', width: proportional(1), renderCell: (i) => <Text>{i.billToName ?? 'Walk-in'}</Text> },
            {
              key: 'tickets',
              header: 'Tickets',
              width: pixel(110),
              renderCell: (i) => <Text>{i.tickets.length ? `${i.tickets[0]!.numberLabel}${i.tickets.length > 1 ? ` +${i.tickets.length - 1}` : ''}` : '—'}</Text>,
            },
            { key: 'total', header: 'Total', width: pixel(112), renderCell: (i) => <Text hasTabularNumbers>{money(i.totalMinor)}</Text> },
            { key: 'paid', header: 'Paid', width: pixel(112), renderCell: (i) => <Text hasTabularNumbers>{money(i.paidMinor)}</Text> },
            {
              key: 'balance',
              header: 'Balance',
              width: pixel(112),
              renderCell: (i) => (i.balanceDueMinor > 0 ? <Text weight="semibold" hasTabularNumbers>{money(i.balanceDueMinor)}</Text> : <Text>—</Text>),
            },
            { key: 'status', header: 'Status', width: pixel(150), renderCell: (i) => <InvoiceStatusBadge status={i.status} totalMinor={i.totalMinor} /> },
            { key: 'register', header: 'Register', width: pixel(120), renderCell: (i) => <Text>{i.register.name}</Text> },
            { key: 'by', header: 'By', width: pixel(96), renderCell: (i) => <Text>{i.createdByName}</Text> },
          ]}
        />
      )}
      {list.data?.nextCursor ? (
        <HStack>
          <Button label="Older invoices" variant="secondary" size="sm" onClick={() => setCursor(list.data!.nextCursor)} />
        </HStack>
      ) : null}
    </VStack>
  );
}

// ---------- Invoice page (§10) ----------

type InvDlg = 'void' | 'pay' | 'refund' | 'email' | null;

export function InvoiceDetailPage({ id }: { id: string }) {
  const { shop } = useSession();
  const w = useCanWrite();
  const money = useMoney();
  const can = useCan();
  const q = useInvoice(id);
  const params = useSearchParams();
  const [dialog, setDialog] = useState<InvDlg>(params.get('pay') === '1' ? 'pay' : null);
  const [printing, setPrinting] = useState<'THERMAL_80' | 'FULL_PAGE' | null>(null);
  const [voidDone, setVoidDone] = useState<string[] | null>(null);
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);
  useHotkeys([
    { keys: 'r', onPress: () => setPrinting('THERMAL_80'), isDisabled: !!dialog || !q.data },
    { keys: 'i', onPress: () => setPrinting('FULL_PAGE'), isDisabled: !!dialog || !q.data },
    { keys: 'e', onPress: () => setDialog('email'), isDisabled: !!dialog || !q.data },
  ]);
  if (q.isPending) return <RowsSkeleton rows={10} />;
  if (q.isError) {
    if (hasErrorCode(q.error, 'NOT_FOUND')) return <EmptyState headingLevel={1} title="This invoice doesn't exist" actions={<Button label="All invoices" variant="secondary" href="/sales/invoices" />} />;
    return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  }
  const inv = q.data;
  const isVoid = inv.status === 'VOID';
  const v = inv.actions.void;
  const minutesLeft = voidMinutesLeft(v.until);
  const voidDisabledText = !v.allowed && v.reason ? VOID_NOT_ALLOWED_LABELS[v.reason].replace('{creator}', v.creatorName) : null;

  return (
    <VStack gap={5}>
      <Breadcrumbs>
        <BreadcrumbItem href="/sales">Sales</BreadcrumbItem>
        <BreadcrumbItem href="/sales/invoices">Invoices</BreadcrumbItem>
        <BreadcrumbItem isCurrent>{inv.numberDisplay}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <VStack gap={1}>
          <HStack gap={2} vAlign="center">
            <Heading level={1}>{inv.numberDisplay}</Heading>
            <InvoiceStatusBadge status={inv.status} totalMinor={inv.totalMinor} />
          </HStack>
          <Text color="secondary">{`${formatDateTime(inv.issuedAt, shop)} · ${inv.register.name} · ${inv.createdByName}`}</Text>
        </VStack>
        <HStack gap={2} wrap="wrap">
          {!isVoid && inv.actions.takePayment && inv.balanceDueMinor > 0 ? <WriteButton label="Take payment" variant="primary" onClick={() => setDialog('pay')} /> : null}
          <DropdownMenu
            button={{ label: 'Print', variant: 'secondary', icon: <Icon icon={PrinterIcon} /> }}
            items={[
              { label: 'Receipt (80 mm)', onClick: () => setPrinting('THERMAL_80') },
              { label: shop.country === 'US' ? 'Invoice (Letter)' : 'Invoice (A4)', onClick: () => setPrinting('FULL_PAGE') },
            ]}
          />
          <Button label="Email" variant="secondary" onClick={() => setDialog('email')} />
          {!isVoid && can('pos.refund') && inv.actions.refund ? <WriteButton label="Refund" variant="secondary" onClick={() => setDialog('refund')} /> : null}
          {!isVoid ? (
            <MoreMenu
              label="More actions"
              alignment="end"
              items={[
                gateWriteItem(w, {
                  label: 'Void…',
                  variant: 'destructive' as const,
                  isDisabled: !v.allowed,
                  description: v.allowed && minutesLeft ? `Available for ${minutesLeft} more minutes` : voidDisabledText ?? undefined,
                  onClick: () => setDialog('void'),
                }),
                { label: 'Copy invoice number', onClick: () => void navigator.clipboard?.writeText(inv.numberDisplay) },
              ]}
            />
          ) : null}
        </HStack>
      </HStack>

      {inv.void ? (
        <Banner status="error" title={`Voided by ${inv.void.byName} at ${formatTime(inv.void.at, shop)} · ${VOID_REASON_LABELS[inv.void.reason]}`} description={inv.void.note ?? undefined} />
      ) : null}
      {voidDone ? <Banner status="success" title={`${inv.numberDisplay} voided`} description={voidDone.join(' · ')} isDismissable onDismiss={() => setVoidDone(null)} /> : null}

      <HStack gap={6} vAlign="start" wrap="wrap">
        <VStack gap={5} style={{ flex: '1 1 0', minWidth: 'min(100%, calc(var(--spacing-10) * 14))' }}>
          <Table
            aria-label="Invoice lines"
            density="compact"
            idKey="id"
            data={inv.lines}
            columns={[
              {
                key: 'item',
                header: 'Item',
                width: proportional(1),
                renderCell: (l) => (
                  <VStack gap={0.5}>
                    <Text color={l.parentLineId ? 'secondary' : undefined}>{l.description}</Text>
                    <HStack gap={1} wrap="wrap">
                      {l.isCustom ? <Badge label="Custom" /> : null}
                      {l.sku ? <Text type="supporting" color="secondary">{`SKU ${l.sku}`}</Text> : null}
                      {l.ticketId ? <Text type="supporting" color="secondary">{`From ${inv.tickets.find((t) => t.id === l.ticketId)?.numberLabel ?? 'ticket'}`}</Text> : null}
                      {l.refundedQuantity ? <Text type="supporting" color="secondary">{`${l.refundedQuantity} refunded`}</Text> : null}
                    </HStack>
                    {l.warranty.status !== 'NONE' ? <WarrantyText status={l.warranty.status} endsOn={l.warrantyEndsOn} daysLeft={l.warranty.daysLeft} short /> : null}
                  </VStack>
                ),
              },
              { key: 'qty', header: 'Qty', width: pixel(56), renderCell: (l) => <Text hasTabularNumbers>{l.quantity}</Text> },
              { key: 'unit', header: 'Unit price', width: pixel(112), renderCell: (l) => <Text hasTabularNumbers>{money(l.unitPriceMinor)}</Text> },
              {
                key: 'disc',
                header: 'Discount',
                width: pixel(112),
                renderCell: (l) => (
                  <VStack gap={0.5}>
                    <Text hasTabularNumbers>{l.lineDiscountMinor ? negMoney(l.lineDiscountMinor, money) : ''}</Text>
                    {l.orderDiscountShareMinor ? <Text type="supporting" color="secondary">{`incl. ${money(l.orderDiscountShareMinor)} order discount`}</Text> : null}
                  </VStack>
                ),
              },
              { key: 'tax', header: 'Tax', width: pixel(96), renderCell: (l) => <Text>{l.taxRateName ? `${l.rateMilliPct / 1000} %` : 'Exempt'}</Text> },
              { key: 'total', header: 'Total', width: pixel(112), renderCell: (l) => <Text weight="medium" hasTabularNumbers>{money(l.totalMinor)}</Text> },
            ]}
          />
          <HStack hAlign="end">
            <VStack gap={2} width={360}>
              <TotalsBlock totals={saleTotalsView({ ...inv.totals, amountToPayMinor: 0, depositReturnMinor: 0 })} money={money} locale={shop.locale} width="100%" />
              {inv.depositsAppliedMinor ? <Row label="Deposits applied" value={negMoney(inv.depositsAppliedMinor, money)} /> : null}
              <Row label="Paid" value={money(inv.paidMinor)} />
              {inv.creditedMinor ? <Row label="Credited" value={negMoney(inv.creditedMinor, money)} /> : null}
              {inv.balanceDueMinor > 0 && !isVoid ? <Row label="Balance due" value={money(inv.balanceDueMinor)} strong /> : null}
            </VStack>
          </HStack>
          <VStack gap={2} as="section" aria-label="Payments">
            <Heading level={2}>Payments</Heading>
            {inv.payments.length + inv.depositsApplied.length === 0 ? (
              <Text color="secondary">No payments yet</Text>
            ) : (
              <Table
                aria-label="Payments"
                density="compact"
                idKey="id"
                data={[
                  ...inv.depositsApplied.map((d) => ({ id: d.paymentId, when: d.at, method: `Deposit applied (${d.businessDate}${d.label ? `, ${d.label.toLowerCase()}` : ''})`, amount: d.amountMinor, details: '', where: '', by: d.byName ?? '', voided: false })),
                  ...inv.payments.map((p) => ({
                    id: p.id,
                    when: p.createdAt,
                    method: p.kind === 'REFUND' ? `Refund · ${p.methodLabel}` : p.cardLast4 ? `${p.methodLabel} …${p.cardLast4}` : p.methodLabel,
                    amount: p.amountMinor,
                    details: [p.tenderedMinor && p.changeMinor ? `tendered ${money(p.tenderedMinor)} · change ${money(p.changeMinor)}` : null, p.roundingMinor ? `rounding ${money(p.roundingMinor)}` : null, p.reference ? `ref ${p.reference}` : null].filter(Boolean).join(' · '),
                    where: `${p.session.registerName} · #${p.session.number}`,
                    by: p.createdByName,
                    voided: p.voided,
                  })),
                ]}
                columns={[
                  { key: 'when', header: 'When', width: pixel(140), renderCell: (r) => <Text>{`${formatShortDate(r.when, shop)} ${formatTime(r.when, shop)}`}</Text> },
                  { key: 'method', header: 'Method', width: proportional(1), renderCell: (r) => <Text>{r.voided ? `${r.method} (voided)` : r.method}</Text> },
                  { key: 'amount', header: 'Amount', width: pixel(112), renderCell: (r) => <Text hasTabularNumbers>{r.amount < 0 ? negMoney(r.amount, money) : money(r.amount)}</Text> },
                  { key: 'details', header: 'Details', width: proportional(1), renderCell: (r) => <Text color="secondary">{r.details}</Text> },
                  { key: 'where', header: 'Register', width: pixel(120), renderCell: (r) => <Text>{r.where}</Text> },
                  { key: 'by', header: 'By', width: pixel(96), renderCell: (r) => <Text>{r.by}</Text> },
                ]}
              />
            )}
          </VStack>
        </VStack>

        <VStack gap={4} width={360}>
          <Card padding={4}>
            <VStack gap={2}>
              <Heading level={2}>Bill to</Heading>
              <Text>{inv.billTo.name ?? 'Walk-in customer'}</Text>
              {inv.billTo.address ? <Text color="secondary">{inv.billTo.address}</Text> : null}
              {inv.billTo.buyerTaxId ? <Text>{`Tax ID ${inv.billTo.buyerTaxId}`}</Text> : null}
              {inv.note ? <Text color="secondary">{inv.note}</Text> : null}
              {inv.billTo.customerId ? (
                <Link href={`/customers/${inv.billTo.customerId}`}>{`Open ${inv.billTo.name ?? 'customer'}`}</Link>
              ) : inv.billTo.customerErased ? (
                <Text type="supporting" color="secondary">
                  Customer erased. These details are kept for tax records.
                </Text>
              ) : null}
            </VStack>
          </Card>
          {inv.tickets.length ? (
            <Card padding={4}>
              <VStack gap={2}>
                <Heading level={2}>Tickets</Heading>
                <List density="compact" aria-label="Tickets">
                  {inv.tickets.map((t) => (
                    <ListItem key={t.id} href={`/tickets/${t.id}`} label={`${t.numberLabel} · ${t.deviceLabel}`} description={t.collectedAt ? `Collected ${formatShortDate(t.collectedAt, shop)}` : undefined} />
                  ))}
                </List>
              </VStack>
            </Card>
          ) : null}
          {inv.refunds.length ? (
            <Card padding={4}>
              <VStack gap={2}>
                <Heading level={2}>Refunds</Heading>
                <List density="compact" aria-label="Refunds">
                  {inv.refunds.map((r) => (
                    <ListItem key={r.id} href={`/sales/credit-notes/${r.id}`} label={`${r.numberDisplay ?? 'Refund'} · ${negMoney(r.totalMinor, money)}`} description={`${formatShortDate(r.createdAt, shop)} · ${r.createdByName}`} />
                  ))}
                </List>
              </VStack>
            </Card>
          ) : null}
          {inv.stockEffects.length ? (
            <Card padding={4}>
              <VStack gap={2}>
                <Heading level={2}>Stock</Heading>
                <List density="compact" aria-label="Stock">
                  {inv.stockEffects.map((s, i) => (
                    <ListItem key={i} href={`/inventory/products/${s.productId}`} label={`${s.name} ${s.quantity > 0 ? '+' : '−'}${Math.abs(s.quantity)}`} description={s.kind === 'SALE' ? '(sold)' : `(refund ${s.creditNote ?? ''})`} />
                  ))}
                </List>
              </VStack>
            </Card>
          ) : null}
          {inv.emails.length ? (
            <Card padding={4}>
              <VStack gap={2}>
                <Heading level={2}>Receipts sent</Heading>
                <List density="compact" aria-label="Receipts sent">
                  {inv.emails.map((e) => (
                    <ListItem key={e.messageId} label={e.toMasked} description={`${formatShortDate(e.at, shop)} ${formatTime(e.at, shop)} · ${e.status}`} />
                  ))}
                </List>
              </VStack>
            </Card>
          ) : null}
        </VStack>
      </HStack>

      {dialog === 'void' ? <VoidDialog invoice={inv} onClose={() => setDialog(null)} onVoided={(lines) => setVoidDone(lines)} /> : null}
      {dialog === 'pay' ? <TakeInvoicePaymentDialog invoice={inv} onClose={() => setDialog(null)} /> : null}
      {dialog === 'refund' ? <RefundWizard invoiceId={inv.id} onClose={() => setDialog(null)} /> : null}
      {dialog === 'email' ? <EmailReceiptDialog doc="invoice" id={inv.id} defaultTo={inv.billTo.email ?? ''} onClose={() => setDialog(null)} /> : null}
      {printing ? <SalesPrintFrame kind="invoice" id={inv.id} paper={printing} onDone={() => setPrinting(null)} /> : null}
    </VStack>
  );
}

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <HStack hAlign="between">
      <Text weight={strong ? 'semibold' : 'normal'}>{label}</Text>
      <Text weight={strong ? 'semibold' : 'normal'} hasTabularNumbers>
        {value}
      </Text>
    </HStack>
  );
}

// ---------- Void (§10.3) ----------

function VoidDialog({ invoice, onClose, onVoided }: { invoice: InvoiceDetail; onClose: () => void; onVoided: (lines: string[]) => void }) {
  const money = useMoney();
  const toast = useToast();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const [reason, setReason] = useState<VoidReason>('WRONG_ITEMS');
  const [note, setNote] = useState('');
  const effects = [
    ...invoice.payments
      .filter((p) => p.kind === 'SALE' && !p.voided)
      .map((p) => (p.method === 'CASH' ? `Give back ${money(p.amountMinor)} cash` : p.method === 'CARD' ? `Void the card payment on your terminal${p.cardLast4 ? ` (…${p.cardLast4})` : ''}` : `Give back ${money(p.amountMinor)} by ${p.methodLabel}`)),
    ...(invoice.stockEffects.filter((s) => s.kind === 'SALE').length ? [`${invoice.stockEffects.filter((s) => s.kind === 'SALE').reduce((n, s) => n + Math.abs(s.quantity), 0)} items go back in stock`] : []),
    ...invoice.tickets.map((t) => `${t.numberLabel} goes back to Ready for pickup and its lines unlock`),
    ...(invoice.depositsAppliedMinor ? [`The ${money(invoice.depositsAppliedMinor)} deposit stays on the ticket`] : []),
  ];
  const save = useMutation({
    mutationFn: () => voidInvoice(invoice.id, { reason, note: note.trim() || null }, attempt.key),
    onSuccess: () => {
      attempt.renew();
      void invalidate();
      toast({ body: `${invoice.numberDisplay} voided` });
      onVoided(effects.slice(0, invoice.payments.length));
      onClose();
    },
    onError: () => attempt.markFailed(),
  });
  const close = (o: boolean) => !o && !save.isPending && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose={save.isPending ? 'required' : 'form'} width={520}>
      <DialogHeader title={`Void ${invoice.numberDisplay}?`} onOpenChange={close} />
      <VStack gap={4} padding={6}>
        <RadioList label="Reason" value={reason} onChange={(v) => (setReason(v as VoidReason), attempt.markChanged())}>
          {(Object.keys(VOID_REASON_LABELS) as VoidReason[]).map((r) => (
            <RadioListItem key={r} value={r} label={VOID_REASON_LABELS[r]} />
          ))}
        </RadioList>
        <TextArea label="Note" isOptional={reason !== 'OTHER'} isRequired={reason === 'OTHER'} value={note} onChange={(v) => (setNote(v), attempt.markChanged())} />
        <VStack gap={2} as="section" aria-label="What happens">
          <Heading level={3}>What happens</Heading>
          <List density="compact" listStyle="disc">
            {effects.map((e) => (
              <ListItem key={e} label={e} />
            ))}
          </List>
          <Text type="supporting" color="secondary">
            The invoice keeps its number and prints VOID.
          </Text>
        </VStack>
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={save.isPending} onClick={onClose} />
          <WriteButton label="Void invoice" variant="destructive" isLoading={save.isPending} isDisabled={reason === 'OTHER' && !note.trim()} onClick={() => save.mutate()} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Take payment on a balance (§10.4) ----------

function TakeInvoicePaymentDialog({ invoice, onClose }: { invoice: InvoiceDetail; onClose: () => void }) {
  const money = useMoney();
  const reg = useSalesRegister();
  const settings = useSalesSettings();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const [tenders, setTenders] = useState<TenderDraft[]>([]);
  const [email, setEmail] = useState(false);
  const [done, setDone] = useState<{ change: number; balance: number; paymentId: string | null } | null>(null);
  const [printing, setPrinting] = useState(false);
  const sessionId = reg.register?.openSession?.id ?? null;
  const remaining = Math.max(0, invoice.balanceDueMinor - paidOf(tenders));
  const save = useMutation({
    mutationFn: () => takeInvoicePayment(invoice.id, { sessionId: sessionId!, tenders: tenders.map(toTenderInput), email: { send: email, to: null } }, attempt.key),
    onSuccess: (r) => {
      attempt.renew();
      void invalidate();
      setDone({ change: r.changeMinor, balance: r.invoice.balanceDueMinor, paymentId: r.payments[0]?.id ?? null });
    },
    onError: () => attempt.markFailed(),
  });
  const close = (o: boolean) => !o && !save.isPending && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose={save.isPending ? 'required' : 'form'} width={560}>
      <DialogHeader title={`Take payment · ${invoice.numberDisplay}`} onOpenChange={close} />
      <VStack gap={4} padding={6}>
        {done ? (
          <>
            <EmptyState headingLevel={2} icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />} title={`Payment taken · balance ${money(done.balance)}`} />
            <ChangeDue amountMinor={done.change} />
            <DialogFooter>
              {done.paymentId ? <Button label="Print payment receipt" variant="secondary" onClick={() => setPrinting(true)} /> : null}
              <Button label="Done" variant="primary" onClick={onClose} />
            </DialogFooter>
            {printing && done.paymentId ? <SalesPrintFrame kind="payment" id={done.paymentId} paper="THERMAL_80" onDone={() => setPrinting(false)} /> : null}
          </>
        ) : (
          <>
            <RequireSession register={reg.register} />
            <MetadataList orientation="horizontal">
              <MetadataListItem label="Total">{money(invoice.totalMinor)}</MetadataListItem>
              <MetadataListItem label="Paid">{money(invoice.paidMinor)}</MetadataListItem>
              <MetadataListItem label="Balance due">
                <Text weight="semibold">{money(invoice.balanceDueMinor)}</Text>
              </MetadataListItem>
            </MetadataList>
            <TenderPanel
              mode="take"
              remainingMinor={remaining}
              tenders={tenders}
              onAdd={(t) => (setTenders((x) => [...x, t]), attempt.markChanged())}
              onRemove={(i) => (setTenders((x) => x.filter((_, j) => j !== i)), attempt.markChanged())}
              methods={settings.data?.otherPaymentMethods ?? []}
              cashRoundingUnitMinor={settings.data?.cashRoundingUnitMinor ?? null}
              isDisabled={save.isPending}
              hasAutoFocus
            />
            <CheckboxInput label="Email payment receipt" value={email} onChange={setEmail} />
            {save.isError ? (
              <Banner
                status={hasErrorCode(save.error, 'PAYMENT_EXCEEDS_BALANCE') ? 'warning' : 'error'}
                title={hasErrorCode(save.error, 'PAYMENT_EXCEEDS_BALANCE') ? 'Someone just took a payment. Check the balance due.' : errorMessage(save.error)}
              />
            ) : null}
            <DialogFooter>
              <Button label="Cancel" variant="secondary" isDisabled={save.isPending} onClick={onClose} />
              <Button label={`Take ${money(paidOf(tenders))}`} variant="primary" isLoading={save.isPending} isDisabled={!tenders.length || !sessionId} onClick={() => save.mutate()} />
            </DialogFooter>
          </>
        )}
      </VStack>
    </Dialog>
  );
}

// ---------- Credit note page (§11.3) ----------

export function CreditNotePage({ id }: { id: string }) {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const q = useRefund(id);
  const [printing, setPrinting] = useState<'THERMAL_80' | 'FULL_PAGE' | null>(null);
  const [email, setEmail] = useState(false);
  if (!can('pos.sell')) return <NoAccess />;
  if (q.isPending) return <RowsSkeleton rows={8} />;
  if (q.isError) return <LoadError error={q.error} onRetry={() => void q.refetch()} />;
  const r = q.data;
  return (
    <VStack gap={5}>
      <Breadcrumbs>
        <BreadcrumbItem href="/sales/invoices">Invoices</BreadcrumbItem>
        <BreadcrumbItem isCurrent>{r.numberDisplay ?? 'Refund'}</BreadcrumbItem>
      </Breadcrumbs>
      <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
        <VStack gap={1}>
          <Heading level={1}>{r.numberDisplay ?? 'Deposit refund'}</Heading>
          {r.invoice ? (
            <HStack gap={1}>
              <Text color="secondary">Credit note for</Text>
              <Link href={`/sales/invoices/${r.invoice.id}`}>{r.invoice.numberDisplay}</Link>
              <Text color="secondary">{`of ${formatShortDate(r.invoice.issuedAt, shop)}`}</Text>
            </HStack>
          ) : null}
        </VStack>
        <HStack gap={2}>
          <DropdownMenu
            button={{ label: 'Print', variant: 'secondary', icon: <Icon icon={PrinterIcon} /> }}
            items={[
              { label: 'Refund receipt (80 mm)', onClick: () => setPrinting('THERMAL_80') },
              { label: 'Credit note (full page)', onClick: () => setPrinting('FULL_PAGE') },
            ]}
          />
          <Button label="Email" variant="secondary" onClick={() => setEmail(true)} />
        </HStack>
      </HStack>
      <Card padding={4}>
        <VStack gap={1}>
          <Heading level={2}>Bill to</Heading>
          <Text>{r.billTo.name ?? 'Walk-in customer'}</Text>
          {r.billTo.buyerTaxId ? <Text>{`Tax ID ${r.billTo.buyerTaxId}`}</Text> : null}
        </VStack>
      </Card>
      <Table
        aria-label="Refunded lines"
        density="compact"
        idKey="id"
        data={r.lines}
        columns={[
          { key: 'item', header: 'Item', width: proportional(1), renderCell: (l) => <Text>{l.description}</Text> },
          { key: 'qty', header: 'Qty', width: pixel(56), renderCell: (l) => <Text hasTabularNumbers>{l.quantity}</Text> },
          { key: 'net', header: 'Net', width: pixel(112), renderCell: (l) => <Text hasTabularNumbers>{negMoney(l.netMinor, money)}</Text> },
          { key: 'rate', header: 'Tax rate', width: pixel(96), renderCell: (l) => <Text>{l.taxRateName ? `${l.rateMilliPct / 1000} %` : 'Exempt'}</Text> },
          { key: 'tax', header: 'Tax', width: pixel(96), renderCell: (l) => <Text hasTabularNumbers>{negMoney(l.taxMinor, money)}</Text> },
          { key: 'total', header: 'Total', width: pixel(112), renderCell: (l) => <Text hasTabularNumbers>{negMoney(l.totalMinor, money)}</Text> },
          { key: 'restock', header: 'Restocked', width: pixel(96), renderCell: (l) => <Text>{l.restockedQuantity ? String(l.restockedQuantity) : '—'}</Text> },
        ]}
      />
      <HStack hAlign="end">
        <VStack gap={2} width={360}>
          <Row label="Net" value={negMoney(r.netMinor, money)} />
          {r.taxLines.map((t) => (
            <Row key={`${t.name}-${t.rateMilliPct}`} label={`${t.name} ${t.rateMilliPct / 1000} %`} value={negMoney(t.taxMinor, money)} />
          ))}
          <Row label="Total credited" value={negMoney(r.totalMinor, money)} strong />
          {r.balanceReducedMinor ? <Row label="Balance reduced" value={negMoney(r.balanceReducedMinor, money)} /> : null}
        </VStack>
      </HStack>
      <VStack gap={2} as="section" aria-label="Money back">
        <Heading level={2}>Money back</Heading>
        <List density="compact" hasDividers>
          {r.payments.map((p) => (
            <ListItem key={p.id} label={`${p.cardLast4 ? `${p.methodLabel} …${p.cardLast4}` : p.methodLabel} · ${negMoney(p.amountMinor, money)}`} description={p.reference ? `ref ${p.reference}` : undefined} />
          ))}
        </List>
      </VStack>
      <Text color="secondary">{`Issued by ${r.createdByName} · ${formatDateTime(r.createdAt, shop)} · ${r.session.registerName} #${r.session.number}`}</Text>
      {printing ? <SalesPrintFrame kind="credit_note" id={r.id} paper={printing} onDone={() => setPrinting(null)} /> : null}
      {email ? <EmailReceiptDialog doc="refund" id={r.id} defaultTo={r.billTo.email ?? ''} onClose={() => setEmail(false)} /> : null}
    </VStack>
  );
}
