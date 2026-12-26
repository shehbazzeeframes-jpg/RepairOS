'use client';

/*
 * Ticket touchpoints (spec sprint5 §8): the Payment card, Take deposit and Refund deposit dialogs, and the header
 * actions (Check out / Take payment / Take deposit, K / D). Data from `TicketDetail.payment` (optional until the API
 * fills it: the card is hidden then).
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { MoreMenu } from '@astryxdesign/core/MoreMenu';
import { Selector } from '@astryxdesign/core/Selector';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import { REFUND_REASON_LABELS, type RefundReason, type TicketDetail, type TicketPaymentSummary } from '@repairos/contracts';
import { z } from 'zod';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { errorDetails, errorMessage, hasErrorCode, moneyWriteError } from '@/lib/errors';
import { useMoneyAttempt } from '@/lib/money-attempt';
import { useRegister } from '@/lib/register';
import { refundDeposit, takeDeposit } from '@/lib/sales-api';
import { useInvalidateMoney, useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatShortDate } from '@/lib/timezone';
import { paidOf, toGiveBackInput, toTenderInput, type TenderDraft } from '@/lib/tenders';
import { ChangeDue, InvoiceStatusBadge, PaymentStateBadge } from './Badges';
import { RequireSession } from './RegisterBar';
import { SalesPrintFrame } from './SalesPrint';
import { TenderPanel } from './TenderPanel';
import { WriteButton } from '@/components/billing/BillingBanner';

type T = Pick<TicketDetail, 'id' | 'numberLabel' | 'status'> & { payment?: TicketPaymentSummary };

/** What the ticket header may offer (spec §8.1). */
export function ticketSalesActions(ticket: T, can: (p: 'pos.sell' | 'pos.refund') => boolean) {
  const p = ticket.payment;
  const sell = can('pos.sell') && !!p;
  const closed = ticket.status.category === 'CLOSED';
  const invoiced = !!p?.invoice && p.invoice.status !== 'VOID';
  return {
    checkOut: sell && !invoiced && ticket.status.category === 'READY',
    takePayment: sell && invoiced && (p?.invoice?.balanceDueMinor ?? 0) > 0,
    takeDeposit: sell && !closed && !invoiced && (p?.maxDepositMinor ?? 0) > 0,
    refundDeposit: can('pos.refund') && !!p && p.depositNetMinor > 0 && !invoiced,
  };
}

/** Owed now: invoice balance, else quote − deposits (collect guard, §8.4). */
export function ticketOwedMinor(p: TicketPaymentSummary | undefined): number {
  if (!p) return 0;
  if (p.invoice && p.invoice.status !== 'VOID') return p.invoice.balanceDueMinor;
  return Math.max(0, (p.quoteTotalMinor ?? 0) - p.depositNetMinor);
}

export function TicketPaymentBadge({ ticket }: { ticket: T }) {
  const p = ticket.payment;
  if (!p) return null;
  return <PaymentStateBadge state={p.state} depositMinor={p.depositNetMinor} balanceDueMinor={p.invoice?.balanceDueMinor ?? null} />;
}

export function PaymentCard({
  ticket,
  onTakeDeposit,
  onRefundDeposit,
  onTakePayment,
}: {
  ticket: T;
  onTakeDeposit: () => void;
  onRefundDeposit: () => void;
  onTakePayment: () => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const [printing, setPrinting] = useState<{ kind: 'invoice' | 'payment'; id: string } | null>(null);
  const p = ticket.payment;
  if (!p) return null;
  const sell = can('pos.sell');
  const a = ticketSalesActions(ticket, can);
  const inv = p.invoice && p.invoice.status !== 'VOID' ? p.invoice : null;
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="card-payment">
        <HStack gap={3} hAlign="between" vAlign="center">
          <Heading level={2} id="card-payment">
            Payment
          </Heading>
          {a.refundDeposit ? <MoreMenu label="Payment actions" alignment="end" items={[{ label: 'Refund deposit…', onClick: onRefundDeposit }]} /> : null}
        </HStack>
        {!sell ? (
          <Text>
            {p.state === 'PAID'
              ? 'Paid'
              : p.state === 'BALANCE_DUE'
                ? `Balance due ${money(p.invoice?.balanceDueMinor ?? 0)}`
                : p.state === 'DEPOSIT'
                  ? `Deposit ${money(p.depositNetMinor)}`
                  : p.state === 'REFUNDED'
                    ? 'Refunded'
                    : 'Not invoiced'}
          </Text>
        ) : inv ? (
          <MetadataList label={{ position: 'start', width: 160 }}>
            <MetadataListItem label="Invoice">
              <HStack gap={2} vAlign="center">
                <Link href={`/sales/invoices/${inv.id}`}>{inv.numberDisplay}</Link>
                <InvoiceStatusBadge status={inv.status} totalMinor={inv.totalMinor} />
              </HStack>
            </MetadataListItem>
            <MetadataListItem label="Total">{money(inv.totalMinor)}</MetadataListItem>
            {inv.balanceDueMinor > 0 ? (
              <MetadataListItem label="Balance due">
                <Text weight="semibold">{money(inv.balanceDueMinor)}</Text>
              </MetadataListItem>
            ) : (
              <MetadataListItem label="Paid">{money(inv.paidMinor)}</MetadataListItem>
            )}
            {p.refunds.map((r) => (
              <MetadataListItem key={r.id} label="Refunded">{`${money(r.totalMinor)}${r.numberDisplay ? ` (${r.numberDisplay})` : ''}`}</MetadataListItem>
            ))}
          </MetadataList>
        ) : (
          <MetadataList label={{ position: 'start', width: 160 }}>
            <MetadataListItem label="Quote">{p.quoteTotalMinor !== null ? money(p.quoteTotalMinor) : 'No quote yet'}</MetadataListItem>
            <MetadataListItem label="Deposits">{p.depositNetMinor ? money(p.depositNetMinor) : 'None'}</MetadataListItem>
            {p.depositNetMinor && p.quoteTotalMinor !== null ? <MetadataListItem label="To pay at checkout">{money(Math.max(0, p.quoteTotalMinor - p.depositNetMinor))}</MetadataListItem> : null}
          </MetadataList>
        )}
        {sell && p.deposits.length ? (
          <List density="compact" aria-label="Deposits">
            {p.deposits.map((d) => (
              <ListItem
                key={d.paymentId}
                label={[formatShortDate(d.at, shop), d.label, money(d.amountMinor), d.byName].filter(Boolean).join(' · ')}
                endContent={<Button label="Print deposit receipt" size="sm" variant="ghost" onClick={() => setPrinting({ kind: 'payment', id: d.paymentId })} />}
              />
            ))}
          </List>
        ) : null}
        {sell && !inv && ticket.status.category === 'READY' ? <Text>Ready to check out</Text> : null}
        {sell ? (
          <HStack gap={2} wrap="wrap">
            {a.checkOut ? <Button label="Check out" variant="primary" href={`/sales?ticket=${ticket.id}`} /> : null}
            {a.takePayment ? <WriteButton label="Take payment" variant="primary" onClick={onTakePayment} /> : null}
            {a.takeDeposit ? <WriteButton label="Take deposit" variant="secondary" onClick={onTakeDeposit} /> : null}
            {inv ? <Button label="Print invoice" variant="secondary" onClick={() => setPrinting({ kind: 'invoice', id: inv.id })} /> : null}
          </HStack>
        ) : null}
      </VStack>
      {printing ? <SalesPrintFrame kind={printing.kind} id={printing.id} paper="THERMAL_80" onDone={() => setPrinting(null)} /> : null}
    </Card>
  );
}

const DepositExceeds = z.object({ maxMinor: z.number().int() });

export function TakeDepositDialog({ ticket, onClose }: { ticket: T; onClose: () => void }) {
  const money = useMoney();
  const toast = useToast();
  const reg = useRegister();
  const settings = useSalesSettings();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const [tenders, setTenders] = useState<TenderDraft[]>([]);
  const [email, setEmail] = useState(false);
  const [done, setDone] = useState<{ amount: number; change: number; paymentId: string; method: string } | null>(null);
  const [printing, setPrinting] = useState(false);
  const p = ticket.payment!;
  const max = p.maxDepositMinor;
  const sessionId = reg.register?.openSession?.id ?? null;
  const save = useMutation({
    mutationFn: (t: TenderDraft) => takeDeposit(ticket.id, { sessionId: sessionId!, tender: toTenderInput(t), email: { send: email, to: null } }, attempt.key),
    onSuccess: (r) => {
      attempt.renew();
      void invalidate();
      setDone({ amount: r.payment.amountMinor, change: r.changeMinor, paymentId: r.payment.id, method: r.payment.methodLabel.toLowerCase() });
      toast({ body: `Deposit taken · ${money(r.payment.amountMinor)}` });
    },
    onError: (e) => attempt.markFailed(e),
  });
  const close = (o: boolean) => !o && !save.isPending && onClose();
  const exceeds = save.isError && hasErrorCode(save.error, 'DEPOSIT_EXCEEDS_QUOTE') ? errorDetails(save.error, DepositExceeds) : null;
  return (
    <Dialog isOpen onOpenChange={close} purpose={save.isPending ? 'required' : 'form'} width={560}>
      <DialogHeader title={`Take deposit · ${ticket.numberLabel}`} onOpenChange={close} />
      <VStack gap={4} padding={6}>
        {done ? (
          <>
            <EmptyState headingLevel={2} icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />} title={`Deposit taken · ${money(done.amount)} ${done.method}`} />
            <ChangeDue amountMinor={done.change} />
            <DialogFooter>
              <Button label="Print deposit receipt" variant="secondary" onClick={() => setPrinting(true)} />
              <Button label="Done" variant="primary" onClick={onClose} />
            </DialogFooter>
            {printing ? <SalesPrintFrame kind="payment" id={done.paymentId} paper="THERMAL_80" onDone={() => setPrinting(false)} /> : null}
          </>
        ) : (
          <>
            <RequireSession register={reg.register} />
            <MetadataList orientation="horizontal">
              <MetadataListItem label="Quote">{p.quoteTotalMinor !== null ? money(p.quoteTotalMinor) : 'No quote'}</MetadataListItem>
              <MetadataListItem label="Already paid">{money(p.depositNetMinor)}</MetadataListItem>
              <MetadataListItem label="Up to">
                <Text weight="semibold">{money(max)}</Text>
              </MetadataListItem>
            </MetadataList>
            <TenderPanel
              mode="take"
              remainingMinor={max}
              tenders={tenders}
              hasQuickAmounts={false}
              onAdd={(t) => {
                setTenders([t]);
                attempt.markChanged();
                if (sessionId) save.mutate(t);
              }}
              methods={settings.data?.otherPaymentMethods ?? []}
              cashRoundingUnitMinor={null}
              isDisabled={save.isPending || !sessionId}
              hasAutoFocus
              showList={false}
              addLabel={(amount) => `Take deposit ${money(amount)}`}
            />
            <CheckboxInput label="Email deposit receipt" value={email} onChange={setEmail} />
            {save.isError ? (
              <Banner
                {...(exceeds
                  ? {
                      status: 'error' as const,
                      title:
                        p.quoteTotalMinor !== null
                          ? `The quote is ${money(p.quoteTotalMinor)} and ${money(p.depositNetMinor)} is already paid`
                          : `Up to ${money(exceeds.maxMinor)} without a quote`,
                    }
                  : moneyWriteError(save.error, money))}
              />
            ) : null}
            <DialogFooter>
              <Button label="Cancel" variant="secondary" isDisabled={save.isPending} onClick={onClose} />
            </DialogFooter>
            {tenders.length && save.isPending ? <Text aria-live="polite">Taking the deposit…</Text> : null}
            {paidOf(tenders) > max ? <Text>{`Can't be more than ${money(max)}`}</Text> : null}
          </>
        )}
      </VStack>
    </Dialog>
  );
}

export function RefundDepositDialog({ ticket, onClose }: { ticket: T; onClose: () => void }) {
  const money = useMoney();
  const toast = useToast();
  const reg = useRegister();
  const settings = useSalesSettings();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const p = ticket.payment!;
  const [tenders, setTenders] = useState<TenderDraft[]>([]);
  const [reason, setReason] = useState<RefundReason>('CHANGED_MIND');
  const sessionId = reg.register?.openSession?.id ?? null;
  const left = Math.max(0, p.depositNetMinor - paidOf(tenders));
  const save = useMutation({
    mutationFn: () => refundDeposit(ticket.id, { sessionId: sessionId!, tenders: tenders.map(toGiveBackInput), reason, note: null }, attempt.key),
    onSuccess: () => {
      attempt.renew();
      void invalidate();
      toast({ body: `Deposit ${money(p.depositNetMinor)} refunded` });
      onClose();
    },
    onError: (e) => attempt.markFailed(e),
  });
  const close = (o: boolean) => !o && !save.isPending && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose={save.isPending ? 'required' : 'form'} width={560}>
      <DialogHeader title={`Refund deposit · ${ticket.numberLabel}`} onOpenChange={close} />
      <VStack gap={4} padding={6}>
        <Text>The customer keeps the device here and wants the deposit back.</Text>
        <RequireSession register={reg.register} />
        <TenderPanel
          mode="giveBack"
          remainingMinor={left}
          tenders={tenders}
          onAdd={(t) => (setTenders((x) => [...x, t]), attempt.markChanged())}
          onRemove={(i) => (setTenders((x) => x.filter((_, j) => j !== i)), attempt.markChanged())}
          methods={settings.data?.otherPaymentMethods ?? []}
          cashRoundingUnitMinor={null}
          isDisabled={save.isPending}
        />
        <Selector
          label="Reason"
          value={reason}
          onChange={(v) => v && setReason(v as RefundReason)}
          options={(Object.keys(REFUND_REASON_LABELS) as RefundReason[]).map((r) => ({ value: r, label: REFUND_REASON_LABELS[r] }))}
        />
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={save.isPending} onClick={onClose} />
          <WriteButton label={`Refund ${money(p.depositNetMinor)}`} variant="primary" isLoading={save.isPending} isDisabled={left > 0 || !sessionId} onClick={() => save.mutate()} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}
