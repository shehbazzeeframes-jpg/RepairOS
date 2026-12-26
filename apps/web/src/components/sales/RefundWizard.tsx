'use client';

/* Refund wizard (spec sprint5 §11.1): Items → Money back → Done. Amounts shown are display previews. */

import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { NumberInput } from '@astryxdesign/core/NumberInput';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { VStack } from '@astryxdesign/core/VStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import { REFUND_REASON_LABELS, type RefundableResponse, type RefundDetail, type RefundReason } from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { LoadError, RowsSkeleton } from '@/components/PageStates';
import { useMoney } from '@/components/quote/QuotePanel';
import { MoneyInput, parseMoneyText } from '@/components/ui/MoneyInput';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useMoneyAttempt } from '@/lib/money-attempt';
import { createRefund } from '@/lib/sales-api';
import { useInvalidateMoney, useRefundable, useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { paidOf, toGiveBackInput, type TenderDraft } from '@/lib/tenders';
import { RequireSession } from './RegisterBar';
import { useSalesRegister } from './SalesFrame';
import { TenderPanel } from './TenderPanel';

type Step_ = 'items' | 'money' | 'done';

/**
 * The credit for refunding `n` units of a line: the API's own figure (`quantityCreditsMinor`, computed with the same
 * helper as the refund, QA S5 BUG-02), else a proportional estimate of what is left.
 */
function qtyCredit(l: RefundableResponse['lines'][number], n: number): number {
  if (n <= 0 || !l.remainingQty) return 0;
  const exact = l.quantityCreditsMinor?.[Math.min(n, l.remainingQty) - 1];
  return exact ?? Math.round((l.remainingAmountMinor * n) / l.remainingQty);
}

export function RefundWizard({ invoiceId, onClose }: { invoiceId: string; onClose: () => void }) {
  const { shop } = useSession();
  const money = useMoney();
  const reg = useSalesRegister();
  const settings = useSalesSettings();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const q = useRefundable(invoiceId);
  const [step, setStep] = useState<Step_>('items');
  const [mode, setMode] = useState<'items' | 'amount'>('items');
  const [qty, setQty] = useState<Record<string, number>>({});
  const [restock, setRestock] = useState<Record<string, boolean>>({});
  const [amountLine, setAmountLine] = useState('');
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState<RefundReason | ''>('');
  const [note, setNote] = useState('');
  const [tenders, setTenders] = useState<TenderDraft[]>([]);
  const [email, setEmail] = useState(false);
  const [done, setDone] = useState<RefundDetail | null>(null);
  const data = q.data;

  const restockOf = (id: string) => restock[id] ?? data?.lines.find((l) => l.invoiceLineId === id)?.restockDefault ?? false;

  const amountMinor = parseMoneyText(amount, shop.currency) ?? 0;
  const credit = !data
    ? 0
    : mode === 'amount'
      ? amountMinor
      : data.lines.reduce((s, l) => s + qtyCredit(l, qty[l.invoiceLineId] ?? 0), 0);
  const balanceReduced = Math.min(credit, data?.balanceDueMinor ?? 0);
  const payOut = Math.max(0, credit - balanceReduced);
  const restockCount = data && mode === 'items' ? data.lines.reduce((n, l) => n + (l.isTracked && restockOf(l.invoiceLineId) ? (qty[l.invoiceLineId] ?? 0) : 0), 0) : 0;
  const reasonOk = reason && (reason !== 'OTHER' || note.trim());
  // A 0-price line (e.g. a free part) can be refunded for restock only: credit 0, stock back (fix/s5-review).
  const restockOnly = credit === 0 && restockCount > 0;
  const itemsOk = (credit > 0 || restockOnly) && reasonOk;
  const left = Math.max(0, payOut - paidOf(tenders));

  // Prefill the money back with the original tenders, newest first.
  const prefill = () => {
    if (!data) return;
    let rest = payOut;
    const t: TenderDraft[] = [];
    for (const o of data.originalTenders) {
      if (rest <= 0 || o.isDeposit) continue;
      const a = Math.min(rest, o.refundableMinor);
      if (a <= 0) continue;
      rest -= a;
      t.push(
        o.method === 'CASH'
          ? { method: 'CASH', amountMinor: a, tenderedMinor: a, roundingMinor: 0, changeMinor: 0 }
          : o.method === 'CARD'
            ? { method: 'CARD', amountMinor: a, cardLast4: o.cardLast4, reference: null }
            : { method: 'OTHER', otherMethodId: o.otherMethodId ?? '', label: o.label, amountMinor: a, reference: null },
      );
    }
    setTenders(t);
  };

  const save = useMutation({
    mutationFn: () => {
      const lines =
        mode === 'amount'
          ? [{ invoiceLineId: amountLine, amountMinor, restock: false }]
          : data!.lines.filter((l) => (qty[l.invoiceLineId] ?? 0) > 0).map((l) => ({ invoiceLineId: l.invoiceLineId, quantity: qty[l.invoiceLineId]!, restock: l.isTracked && restockOf(l.invoiceLineId) }));
      return createRefund(
        invoiceId,
        { sessionId: reg.register?.openSession?.id ?? '', version: data!.version, lines, reason: reason as RefundReason, note: note.trim() || null, tenders: tenders.map(toGiveBackInput), email: { send: email, to: null } },
        attempt.key,
      );
    },
    onSuccess: (r) => {
      attempt.renew();
      void invalidate();
      setDone(r);
      setStep('done');
    },
    onError: (e) => {
      attempt.markFailed(e);
      if (hasErrorCode(e, 'STALE_RECORD', 'REFUND_EXCEEDS')) void q.refetch();
    },
  });
  const busy = save.isPending;
  const next = () => {
    if (step === 'items' && itemsOk) {
      prefill();
      setStep('money');
    } else if (step === 'money' && left === 0 && !busy) save.mutate();
  };
  useHotkeys([{ keys: 'mod+enter', onPress: next, isDisabled: step === 'done', allowInInputs: true }]);
  const close = (o: boolean) => !o && !busy && onClose();

  return (
    <Dialog isOpen onOpenChange={close} purpose={busy ? 'required' : 'form'} width={840}>
      <DialogHeader title="Refund" subtitle={data ? `${data.numberDisplay}` : undefined} onOpenChange={close} />
      <VStack gap={4} padding={6}>
        <Stepper activeStep={step === 'items' ? 0 : step === 'money' ? 1 : 2} density="compact" label="Refund steps">
          <Step step={0} label="Items" />
          <Step step={1} label="Money back" />
          <Step step={2} label="Done" />
        </Stepper>
        {q.isPending ? (
          <RowsSkeleton rows={4} />
        ) : q.isError ? (
          <LoadError error={q.error} onRetry={() => void q.refetch()} />
        ) : step === 'items' ? (
          <VStack gap={4}>
            {data!.daysSinceSale > 30 ? <Badge variant="warning" label={`Sold ${data!.daysSinceSale} days ago`} /> : null}
            <SegmentedControl label="What are you refunding?" size="sm" value={mode} onChange={(v) => setMode(v as 'items' | 'amount')}>
              <SegmentedControlItem value="items" label="Items" />
              <SegmentedControlItem value="amount" label="Part of a price" />
            </SegmentedControl>
            {mode === 'items' ? (
              <Table
                aria-label="Lines to refund"
                density="compact"
                idKey="invoiceLineId"
                data={data!.lines}
                columns={[
                  {
                    key: 'item',
                    header: 'Item',
                    width: proportional(1),
                    renderCell: (l) => (
                      <VStack gap={0.5}>
                        <Text>{l.description}</Text>
                        {l.ticketNumberLabel ? <Text type="supporting" color="secondary">{`From ${l.ticketNumberLabel}`}</Text> : null}
                      </VStack>
                    ),
                  },
                  { key: 'sold', header: 'Sold', width: pixel(64), renderCell: (l) => <Text hasTabularNumbers>{l.quantity}</Text> },
                  { key: 'already', header: 'Already refunded', width: pixel(96), renderCell: (l) => <Text hasTabularNumbers>{l.refundedQuantity}</Text> },
                  {
                    key: 'qty',
                    header: 'Refund qty',
                    width: pixel(120),
                    renderCell: (l) => (
                      <NumberInput
                        label={`Refund quantity of ${l.description}`}
                        isLabelHidden
                        size="sm"
                        isIntegerOnly
                        min={0}
                        max={l.remainingQty}
                        isDisabled={l.remainingQty === 0}
                        value={qty[l.invoiceLineId] ?? 0}
                        onChange={(v) => (setQty((x) => ({ ...x, [l.invoiceLineId]: Math.min(l.remainingQty, v ?? 0) })), attempt.markChanged())}
                      />
                    ),
                  },
                  {
                    key: 'restock',
                    header: 'Return to stock',
                    width: pixel(140),
                    renderCell: (l) =>
                      l.isTracked ? (
                        <CheckboxInput
                          label={`Return ${l.description} to stock`}
                          isLabelHidden
                          value={restockOf(l.invoiceLineId)}
                          onChange={(v) => setRestock((x) => ({ ...x, [l.invoiceLineId]: v }))}
                          description={l.isTicketPart ? 'Fitted in the device' : undefined}
                        />
                      ) : (
                        <Text>—</Text>
                      ),
                  },
                  {
                    key: 'refund',
                    header: 'Refund',
                    width: pixel(112),
                    renderCell: (l) => <Text hasTabularNumbers>{money(qtyCredit(l, qty[l.invoiceLineId] ?? 0))}</Text>,
                  },
                ]}
              />
            ) : (
              <VStack gap={3}>
                <RadioList label="Line" value={amountLine} onChange={setAmountLine}>
                  {data!.lines.map((l) => (
                    <RadioListItem key={l.invoiceLineId} value={l.invoiceLineId} label={`${l.description} · ${money(l.totalMinor)}`} description={`${money(l.totalMinor - l.remainingAmountMinor)} refunded so far`} />
                  ))}
                </RadioList>
                <MoneyInput
                  label="Amount to refund"
                  value={amount}
                  onChange={setAmount}
                  currency={shop.currency}
                  error={amountLine && amountMinor > (data!.lines.find((l) => l.invoiceLineId === amountLine)?.remainingAmountMinor ?? 0) ? "That's more than is left on this line" : null}
                />
                <Text type="supporting" color="secondary">
                  Tax is credited at the original rate.
                </Text>
              </VStack>
            )}
            <Selector
              label="Reason"
              placeholder="Choose a reason"
              value={reason}
              onChange={(v) => setReason((v ?? '') as RefundReason | '')}
              options={(Object.keys(REFUND_REASON_LABELS) as RefundReason[]).map((r) => ({ value: r, label: REFUND_REASON_LABELS[r] }))}
            />
            {reason === 'OTHER' ? <TextArea label="Note" value={note} onChange={setNote} /> : null}
            <Text weight="semibold" hasTabularNumbers aria-live="polite">{`Refund ${money(credit)}${restockCount ? ` · ${restockCount} items back in stock` : ''}`}</Text>
            <DialogFooter>
              <Button label="Cancel" variant="secondary" onClick={onClose} />
              <Button label="Next: money back" variant="primary" isDisabled={!itemsOk} tooltip={credit === 0 && !restockOnly ? 'Choose what to refund' : !reasonOk ? 'Choose a reason' : undefined} onClick={next} />
            </DialogFooter>
          </VStack>
        ) : step === 'money' ? (
          <VStack gap={4}>
            {balanceReduced > 0 ? <Text>{`${money(balanceReduced)} reduces the balance due. ${money(payOut)} goes back to the customer.`}</Text> : null}
            {payOut > 0 ? <RequireSession register={reg.register} /> : null}
            {payOut > 0 ? (
              <TenderPanel
                mode="giveBack"
                remainingMinor={left}
                tenders={tenders}
                onAdd={(t) => (setTenders((x) => [...x, t]), attempt.markChanged())}
                onRemove={(i) => (setTenders((x) => x.filter((_, j) => j !== i)), attempt.markChanged())}
                methods={settings.data?.otherPaymentMethods ?? []}
                cashRoundingUnitMinor={null}
                isDisabled={busy}
              />
            ) : (
              <Text>Nothing to give back: the refund reduces the balance due.</Text>
            )}
            <CheckboxInput label="Email the credit note" value={email} onChange={setEmail} />
            {save.isError ? (
              <Banner
                status="error"
                title={hasErrorCode(save.error, 'STALE_RECORD') ? 'Someone refunded part of this invoice. The quantities are updated.' : errorMessage(save.error)}
              />
            ) : null}
            <DialogFooter>
              <Button label="Back" variant="secondary" isDisabled={busy} onClick={() => setStep('items')} />
              <Button label={restockOnly ? `Put ${restockCount} back in stock` : `Refund ${money(credit)}`} variant="primary" isLoading={busy} isDisabled={left > 0} onClick={next} />
            </DialogFooter>
          </VStack>
        ) : done ? (
          <VStack gap={4}>
            <EmptyState
              headingLevel={2}
              icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
              title={`Refund issued${done.numberDisplay ? ` · ${done.numberDisplay}` : ''}`}
              description={[done.paidOutMinor ? `${money(done.paidOutMinor)} back` : null, done.balanceReducedMinor ? `${money(done.balanceReducedMinor)} off the balance` : null, restockCount ? `${restockCount} items back in stock` : null]
                .filter(Boolean)
                .join(' · ')}
            />
            <DialogFooter>
              <Link href={`/sales/credit-notes/${done.id}`}>Open credit note</Link>
              <Button label="Done" variant="primary" onClick={onClose} />
            </DialogFooter>
          </VStack>
        ) : null}
      </VStack>
    </Dialog>
  );
}
