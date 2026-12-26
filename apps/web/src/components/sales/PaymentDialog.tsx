'use client';

/*
 * Payment dialog + sale complete (spec sprint5 §6, §7). Shows only server preview numbers. One Idempotency-Key per
 * open; network failures retry the same request with the same key (1 s, 3 s, 6 s) before the "Don't take the money
 * again" banner.
 *
 * Mark as collected (story §5 step 2, PU1.3): when the shop asks for a pickup signature (OPTIONAL or REQUIRED) and
 * tickets are ticked, Complete first opens the Sprint 3 Collect dialog's signature step; its staged upload goes in
 * the checkout as `collect.pickupSignature` and the API stores it with the sale. The capture is kept for "Try again"
 * (same key, same body) and dropped when the server refuses the request.
 */

import { ReadOnlyDialogBanner, WriteButton } from '@/components/billing/BillingBanner';
import { isReadOnlyError } from '@/lib/billing';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { CheckboxList, CheckboxListItem } from '@astryxdesign/core/CheckboxList';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  SalesPreviewResponse,
  UNPAID_REASON_LABELS,
  type CheckoutInput,
  type CheckoutResponse,
  type Register,
  type SalesSettings,
  type SignatureCaptureInput,
  type SignatureMode,
  type UnpaidReason,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { DialogFooter } from '@/components/inventory/fields';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { CollectDialog } from '@/components/tickets/CollectDialog';
import type { CartState } from '@/lib/cart';
import { errorDetails, errorMessage, hasErrorCode, moneyWriteError } from '@/lib/errors';
import { useClaimKey } from '@/lib/hotkey-claims';
import { isNetworkError, keepsKey, useMoneyAttempt, withNetworkRetry } from '@/lib/money-attempt';
import { checkoutSale } from '@/lib/sales-api';
import { maskEmail } from '@/lib/sales-display';
import { useInvalidateMoney } from '@/lib/sales-queries';
import { changeOf, giveBackText, paidOf, roundingOf, signedMoney, toGiveBackInput, toTenderInput, type TenderDraft } from '@/lib/tenders';
import { ChangeDue } from './Badges';
import { EmailReceiptDialog, SalesPrintFrame } from './SalesPrint';
import { RequireSession } from './RegisterBar';
import { TenderPanel } from './TenderPanel';
import { AddPaidBeforeButton, ImportedDepositBanner, paidBeforeMethod } from '@/components/imports/ImportedDeposit';

const TotalsChangedDetails = z.object({ preview: SalesPreviewResponse });

export function PaymentDialog({
  preview: initialPreview,
  cart,
  register,
  settings,
  onClose,
  onDone,
  onPreviewChanged,
}: {
  preview: SalesPreviewResponse;
  cart: CartState;
  register: Register | null;
  settings: SalesSettings | undefined;
  onClose: () => void;
  /** Sale completed: the POS clears the cart. */
  onDone: (r: CheckoutResponse) => void;
  onPreviewChanged: (p: SalesPreviewResponse) => void;
}) {
  const money = useMoney();
  const can = useCan();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const [preview, setPreview] = useState(initialPreview);
  const [tenders, setTenders] = useState<TenderDraft[]>([]);
  const [giveBack, setGiveBack] = useState<TenderDraft[]>([]);
  const [collect, setCollect] = useState<string[]>(preview.tickets.map((t) => t.id));
  // The pickup signature step: null = not captured yet; { sig: undefined } = skipped (OPTIONAL).
  const [pickup, setPickup] = useState<{ sig?: SignatureCaptureInput } | null>(null);
  const [signing, setSigning] = useState(false);
  const signMode = pickupModeOf(preview.tickets.filter((tk) => collect.includes(tk.id)).map((tk) => tk.pickupSignatureMode));
  const customerEmail = preview.customer?.email ?? null;
  const [emailOn, setEmailOn] = useState(!!customerEmail && !!settings?.emailReceiptByDefault);
  const [emailTo, setEmailTo] = useState('');
  const [leave, setLeave] = useState(false);
  const [unpaidReason, setUnpaidReason] = useState<UnpaidReason | ''>('');
  const [unpaidNote, setUnpaidNote] = useState('');
  const [slow, setSlow] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [done, setDone] = useState<CheckoutResponse | null>(null);
  const [totalsChanged, setTotalsChanged] = useState(false);
  const completeRef = useRef<HTMLButtonElement>(null);
  const t = preview.totals;
  const due = t.amountToPayMinor;
  const paid = paidOf(tenders);
  const remaining = Math.max(0, due - paid);
  const over = paid > due;
  const returnDue = t.depositReturnMinor;
  const returnLeft = Math.max(0, returnDue - paidOf(giveBack));
  const change = changeOf(tenders);
  const rounding = roundingOf(tenders);
  const sessionId = register?.openSession?.id ?? null;
  const allowUnpaid = can('pos.allow_unpaid');
  const canLeave = allowUnpaid && remaining > 0;
  const needsCustomer = leave && !preview.customer;
  const emailMissing = emailOn && !customerEmail && !z.string().email().safeParse(emailTo.trim()).success;
  const blocked =
    !sessionId ||
    over ||
    (returnDue > 0 && returnLeft > 0) ||
    (remaining > 0 && !(leave && unpaidReason && (unpaidReason !== 'OTHER' || unpaidNote.trim()) && !needsCustomer)) ||
    emailMissing;
  const blockedMessage = !sessionId
    ? 'Open the register first'
    : over
      ? 'Remove the payment that is more than the new total'
      : returnLeft > 0
        ? `Record how ${money(returnLeft)} goes back`
        : remaining > 0
          ? `${money(remaining)} still to pay`
          : emailMissing
            ? 'Enter an email address'
            : undefined;

  const complete = useMutation({
    mutationFn: (sig: SignatureCaptureInput | undefined) => {
      const body: CheckoutInput = {
        sessionId: sessionId!,
        ticketIds: cart.ticketIds,
        lines: cart.lines,
        ...(cart.orderDiscount ? { orderDiscount: cart.orderDiscount } : {}),
        customerId: cart.customerId ?? null,
        buyerTaxId: cart.buyerTaxId ?? null,
        note: cart.note ?? null,
        expectedTotalMinor: preview.expectedTotalMinor,
        ticketItemsVersions: preview.ticketItemsVersions,
        tenders: tenders.map(toTenderInput),
        ...(returnDue > 0 ? { depositReturn: giveBack.map(toGiveBackInput) } : {}),
        ...(leave && remaining > 0 && unpaidReason ? { leaveBalance: { reason: unpaidReason, note: unpaidNote.trim() || null } } : {}),
        ...(cart.ticketIds.length ? { collect: { ticketIds: collect, ...(sig && collect.length ? { pickupSignature: sig } : {}) } } : {}),
        email: { send: emailOn, to: emailOn && !customerEmail ? emailTo.trim() : null },
      };
      return withNetworkRetry(() => checkoutSale(body, attempt.key), undefined, undefined, () => setRetrying(true));
    },
    onMutate: () => {
      setSlow(false);
      setRetrying(false);
    },
    onSuccess: (r) => {
      attempt.renew();
      void invalidate();
      setDone(r);
      onDone(r);
    },
    onError: (e) => {
      // No response, or 503 SERVICE_UNAVAILABLE (may have finished): same key (and the same signature) on Try again.
      if (keepsKey(e)) return;
      attempt.markFailed(e);
      // A refused request never claimed the staged signature, but SIGNATURE_REQUIRED / an expired or foreign upload
      // need a new one: capture again on the next Complete.
      if (hasErrorCode(e, 'SIGNATURE_REQUIRED', 'UPLOAD_EXPIRED', 'NOT_FOUND')) setPickup(null);
      if (hasErrorCode(e, 'TOTALS_CHANGED')) {
        const d = errorDetails(e, TotalsChangedDetails);
        if (d) {
          setPreview(d.preview);
          onPreviewChanged(d.preview);
          setTotalsChanged(true);
          attempt.renew();
        }
      }
    },
  });
  const busy = complete.isPending;
  useEffect(() => {
    if (!busy) return;
    const id = setTimeout(() => setSlow(true), 3000);
    return () => clearTimeout(id);
  }, [busy]);
  useEffect(() => {
    if (!blocked && !busy && tenders.length) completeRef.current?.focus();
  }, [blocked, busy, tenders.length]);

  const submit = () => {
    if (blocked || busy || done) return;
    if (collect.length && signMode !== 'OFF' && !pickup) {
      setSigning(true);
      return;
    }
    complete.mutate(pickup?.sig);
  };
  useHotkeys([{ keys: 'mod+enter', onPress: submit, isDisabled: !!done, allowInInputs: true }]);

  const change_ = (fn: () => void) => {
    fn();
    attempt.markChanged();
    setTotalsChanged(false);
  };
  const methods = settings?.otherPaymentMethods ?? [];
  const close = (o: boolean) => {
    if (o || busy) return;
    onClose();
  };

  if (done) return <SaleComplete r={done} onNewSale={onClose} />;
  const handedBack = preview.tickets.filter((tk) => collect.includes(tk.id));
  // Spec sprint7 §8.12 / U37: one click adds the imported deposit as a "Paid before RepairOS" tender (editable).
  const paidBefore = paidBeforeMethod(methods);
  const importedDeposits = preview.tickets.filter((tk) => tk.importedDeposit && tk.importedDeposit.amountMinor > 0);
  const importedTotal = importedDeposits.reduce((sum, tk) => sum + (tk.importedDeposit?.amountMinor ?? 0), 0);
  const alreadyAdded = !!paidBefore && tenders.some((x) => x.method === 'OTHER' && x.otherMethodId === paidBefore.id);

  const completeLabel = busy
    ? 'Completing…'
    : due === 0 && returnDue === 0
      ? 'Complete · No charge'
      : leave && remaining > 0
        ? `Complete · ${money(remaining)} due`
        : change > 0
          ? `Complete sale · change ${money(change)}`
          : 'Complete sale';

  return (
    <Dialog isOpen onOpenChange={close} purpose={busy ? 'required' : 'form'} width={760}>
      <DialogHeader title="Take payment" onOpenChange={close} />
      <VStack gap={4} padding={6}>
        {register && !sessionId ? <RequireSession register={register} /> : null}
        {totalsChanged ? <Banner status="warning" title="Prices changed. Check the new total." /> : null}
        {complete.isError && isNetworkError(complete.error) ? (
          <Banner status="error" title="We couldn't confirm the sale. Don't take the money again. Press Try again: the sale can't be charged twice." />
        ) : complete.isError && !hasErrorCode(complete.error, 'TOTALS_CHANGED') ? (
          hasErrorCode(complete.error, 'REGISTER_SESSION_CLOSED', 'REGISTER_SESSION_REQUIRED') ? (
            <RequireSession register={register} reason="closed_now" />
          ) : isReadOnlyError(complete.error) ? (
            // §8.3: the shop became read-only between requests; the dialog keeps what was entered.
            <ReadOnlyDialogBanner error={complete.error} />
          ) : hasErrorCode(complete.error, 'IDEMPOTENCY_KEY_REUSED') ? (
            <Banner status="error" title={errorMessage(complete.error)} endContent={<WriteButton label="Start the payment again" size="sm" variant="secondary" onClick={() => (attempt.renew(), setTenders([]), complete.reset())} />} />
          ) : (
            <Banner {...moneyWriteError(complete.error, money)} />
          )
        ) : null}
        {importedTotal > 0 && returnDue === 0 && due > 0 ? (
          <ImportedDepositBanner
            deposit={{ amountMinor: importedTotal, currency: importedDeposits[0]!.importedDeposit!.currency }}
            endContent={
              paidBefore ? (
                <AddPaidBeforeButton
                  isDisabled={busy || alreadyAdded || remaining === 0}
                  onAdd={() =>
                    change_(() =>
                      setTenders((ts) => [...ts, { method: 'OTHER', otherMethodId: paidBefore.id, label: paidBefore.label, amountMinor: Math.min(importedTotal, remaining), reference: null }]),
                    )
                  }
                />
              ) : undefined
            }
          />
        ) : null}
        <HStack gap={6} vAlign="start" wrap="wrap">
          <VStack gap={4} width={380}>
            <VStack gap={0.5}>
              <Text type="supporting" color="secondary">
                Amount to pay
              </Text>
              <Text type="large" weight="semibold" hasTabularNumbers>
                {money(due)}
              </Text>
              {t.depositsAppliedMinor ? <Text type="supporting" color="secondary">{`after ${money(t.depositsAppliedMinor)} deposit`}</Text> : null}
            </VStack>
            {due === 0 && returnDue === 0 ? (
              <Text>Nothing to pay. Complete to issue a no-charge invoice.</Text>
            ) : returnDue > 0 ? (
              <TenderPanel
                mode="giveBack"
                title="Return the deposit difference"
                remainingMinor={returnLeft}
                tenders={giveBack}
                onAdd={(x) => change_(() => setGiveBack((g) => [...g, x]))}
                onRemove={(i) => change_(() => setGiveBack((g) => g.filter((_, j) => j !== i)))}
                methods={methods}
                cashRoundingUnitMinor={null}
                isDisabled={busy}
              />
            ) : (
              <TenderPanel
                mode="take"
                remainingMinor={remaining}
                tenders={tenders}
                onAdd={(x) => change_(() => setTenders((ts) => [...ts, x]))}
                onRemove={(i) => change_(() => setTenders((ts) => ts.filter((_, j) => j !== i)))}
                methods={methods}
                cashRoundingUnitMinor={settings?.cashRoundingUnitMinor ?? null}
                isDisabled={busy}
                hasAutoFocus
                rowProblem={(_, i) => (over && i === tenders.length - 1 ? 'More than the new total' : null)}
              />
            )}
          </VStack>
          <Card variant="muted" padding={4}>
            <VStack gap={3} as="section" aria-label="Payment summary">
              <MetadataList label={{ position: 'start', width: 140 }}>
                <MetadataListItem label="Total">
                  <Text weight="semibold" hasTabularNumbers>
                    {money(t.totalMinor)}
                  </Text>
                </MetadataListItem>
                {t.depositsAppliedMinor ? <MetadataListItem label="Deposits paid">{`−${money(t.depositsAppliedMinor)}`}</MetadataListItem> : null}
                <MetadataListItem label="Paid now">{money(paid)}</MetadataListItem>
                {rounding ? <MetadataListItem label="Cash rounding">{signedMoney(rounding, money)}</MetadataListItem> : null}
                {returnDue > 0 ? (
                  <MetadataListItem label="Return">{`Return ${money(returnDue)} to the customer`}</MetadataListItem>
                ) : (
                  <MetadataListItem label="Remaining">
                    <Text aria-live="polite" hasTabularNumbers>
                      {money(remaining)}
                    </Text>
                  </MetadataListItem>
                )}
              </MetadataList>
              <ChangeDue amountMinor={change} />
            </VStack>
          </Card>
        </HStack>

        <VStack gap={3}>
          {preview.tickets.length ? (
            <CheckboxList label="Hand back" value={collect} onChange={(v) => change_(() => (setCollect(v), setPickup(null)))}>
              {preview.tickets.map((tk) => (
                <CheckboxListItem
                  key={tk.id}
                  value={tk.id}
                  label={`${tk.numberLabel} · ${tk.deviceLabel} · collected now`}
                  description={
                    collect.includes(tk.id) && tk.pickupSignatureMode === 'REQUIRED'
                      ? 'The customer signs for it when you complete the sale.'
                      : tk.accessoriesSummary
                        ? `Returned with: ${tk.accessoriesSummary}`
                        : collect.includes(tk.id)
                          ? undefined
                          : 'Stays in Ready for pickup with the badge Paid'
                  }
                />
              ))}
            </CheckboxList>
          ) : null}
          <CheckboxInput
            label={customerEmail ? `Email receipt to ${preview.customer?.emailMasked ?? maskEmail(customerEmail)}` : 'Email receipt'}
            value={emailOn}
            onChange={(v) => change_(() => setEmailOn(v))}
          />
          {emailOn && !customerEmail ? (
            <TextInput
              label="Email address"
              type="email"
              value={emailTo}
              onChange={(v) => change_(() => setEmailTo(v))}
              description="Only used for this receipt. It isn't saved."
              status={emailMissing && emailTo ? { type: 'error', message: 'Enter a valid email address' } : undefined}
            />
          ) : null}
          {canLeave ? (
            <VStack gap={2}>
              <CheckboxInput label={`Leave ${money(remaining)} to pay later`} value={leave} onChange={(v) => change_(() => setLeave(v))} />
              {leave ? (
                <>
                  {needsCustomer ? <Banner status="error" title="Add a customer to leave a balance" /> : null}
                  <Selector
                    label="Reason"
                    placeholder="Choose a reason"
                    value={unpaidReason}
                    onChange={(v) => change_(() => setUnpaidReason((v ?? '') as UnpaidReason | ''))}
                    options={(Object.keys(UNPAID_REASON_LABELS) as UnpaidReason[]).map((r) => ({ value: r, label: UNPAID_REASON_LABELS[r] }))}
                  />
                  <TextArea label="Note" isOptional={unpaidReason !== 'OTHER'} value={unpaidNote} onChange={(v) => change_(() => setUnpaidNote(v))} />
                </>
              ) : null}
            </VStack>
          ) : null}
        </VStack>

        {busy && slow ? <Text aria-live="polite">{retrying ? 'Checking the sale…' : "Still working. Don't take the payment again."}</Text> : null}
        {blocked && blockedMessage && (tenders.length > 0 || returnDue > 0 || !sessionId) ? (
          <Text type="supporting" color="secondary">
            {blockedMessage}
          </Text>
        ) : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={busy} onClick={onClose} />
          <Button
            ref={completeRef}
            label={complete.isError && isNetworkError(complete.error) ? 'Try again' : completeLabel}
            variant="primary"
            isLoading={busy}
            isDisabled={blocked}
            tooltip={blocked ? blockedMessage : undefined}
            onClick={submit}
          />
        </DialogFooter>
      </VStack>
      {signing ? (
        <CollectDialog
          isOpen
          mode={signMode}
          defaultSigner={preview.customer?.displayName ?? ''}
          description={handBackText(handedBack)}
          actionLabel="Sign and complete"
          isSaving={busy}
          error={null}
          onClose={() => setSigning(false)}
          onCollect={(sig) => {
            setSigning(false);
            setPickup({ sig });
            complete.mutate(sig);
          }}
        />
      ) : null}
    </Dialog>
  );
}

/** The strictest pickup-signature mode of the tickets being handed back (the shop's mode; OFF with none). */
export function pickupModeOf(modes: readonly SignatureMode[]): SignatureMode {
  return modes.includes('REQUIRED') ? 'REQUIRED' : modes.includes('OPTIONAL') ? 'OPTIONAL' : 'OFF';
}

function handBackText(tickets: SalesPreviewResponse['tickets']): string {
  const names = tickets.map((tk) => tk.numberLabel).join(', ');
  const accessories = tickets.map((tk) => tk.accessoriesSummary).filter(Boolean).join('; ');
  return accessories
    ? `Hand back ${names} with these accessories: ${accessories}.`
    : `Hand back ${names} and any accessories left with ${tickets.length > 1 ? 'them' : 'it'}.`;
}

// ---------- Sale complete (§7) ----------

function SaleComplete({ r, onNewSale }: { r: CheckoutResponse; onNewSale: () => void }) {
  const money = useMoney();
  const inv = r.invoice;
  const [printing, setPrinting] = useState<'THERMAL_80' | 'FULL_PAGE' | null>(r.print === 'NONE' ? null : r.print);
  const [email, setEmail] = useState(false);
  const methods = [...new Set(inv.payments.filter((p) => p.kind === 'SALE').map((p) => (p.cardLast4 ? `${p.methodLabel} …${p.cardLast4}` : p.methodLabel)))].join(' + ');
  const returns = inv.payments.filter((p) => p.kind === 'DEPOSIT_RETURN');
  const newRef = useRef<HTMLButtonElement>(null);
  useEffect(() => newRef.current?.focus(), []);
  useClaimKey('n');
  useHotkeys([
    { keys: 'n', onPress: onNewSale },
    { keys: 'r', onPress: () => setPrinting('THERMAL_80') },
    { keys: 'i', onPress: () => setPrinting('FULL_PAGE') },
    { keys: 'e', onPress: () => setEmail(true) },
  ]);
  return (
    <Dialog isOpen onOpenChange={(o) => !o && onNewSale()} purpose="info" width={560}>
      <VStack gap={4} padding={6}>
        <EmptyState
          headingLevel={2}
          icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
          title="Sale complete"
          description={[inv.numberDisplay, money(inv.totalMinor), methods].filter(Boolean).join(' · ')}
        />
        <ChangeDue amountMinor={r.changeMinor} label="Give change:" />
        {returns.map((p) => (
          <Text key={p.id}>{giveBackText({ method: p.method, amountMinor: Math.abs(p.amountMinor), cardLast4: p.cardLast4, label: p.methodLabel }, money)}</Text>
        ))}
        {r.collectedTicketIds.map((id) => (
          <Text key={id}>{`${inv.tickets.find((x) => x.id === id)?.numberLabel ?? 'Ticket'} marked as collected`}</Text>
        ))}
        {r.emailQueued ? (
          <Text type="supporting" color="secondary">
            {`Receipt emailed${inv.emails[0] ? ` to ${inv.emails[0].toMasked}` : ''}`}
          </Text>
        ) : null}
        <HStack gap={2} wrap="wrap">
          <Button label="Print receipt" variant="secondary" onClick={() => setPrinting('THERMAL_80')} />
          <Button label="Print invoice" variant="secondary" onClick={() => setPrinting('FULL_PAGE')} />
          <Button label="Email" variant="secondary" onClick={() => setEmail(true)} />
          <Link href={`/sales/invoices/${inv.id}`}>{`Open ${inv.numberDisplay}`}</Link>
        </HStack>
        <HStack hAlign="end">
          <WriteButton ref={newRef} label="New sale" variant="primary" onClick={onNewSale} />
        </HStack>
      </VStack>
      {printing ? <SalesPrintFrame kind="invoice" id={inv.id} paper={printing} onDone={() => setPrinting(null)} /> : null}
      {email ? <EmailReceiptDialog doc="invoice" id={inv.id} defaultTo={inv.billTo.email ?? ''} onClose={() => setEmail(false)} /> : null}
    </Dialog>
  );
}
