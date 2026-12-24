'use client';

/*
 * Collect with a balance (spec sprint5 §8.4). Shown instead of the plain Collect dialog when the ticket owes money
 * (or the API answers 409 BALANCE_DUE). Without `pos.allow_unpaid` it only offers Check out; with it the customer can
 * pay later: POST /api/tickets/:id/status `{ statusId, unpaid: { reason, note, sessionId? } }` with an
 * Idempotency-Key (one per open). `sessionId` is this computer's open session (the API issues the UNPAID invoice in it
 * when the ticket has none yet). When the shop asks for a pickup signature (or the API answers SIGNATURE_REQUIRED),
 * the Sprint 3 `CollectDialog` signature step runs before the request and its capture is sent as `pickupSignature`.
 * `owedMinor` 0 = deposits cover the whole price (409 BALANCE_DUE `coveredByDeposits`): nothing is owed, but the
 * invoice is issued at checkout, so only Check out is offered (QA S5 O2).
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { UNPAID_REASON_LABELS, type SignatureCaptureInput, type SignatureMode, type TicketStatus, type UnpaidReason } from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { DialogFooter } from '@/components/inventory/fields';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { CollectDialog } from '@/components/tickets/CollectDialog';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useMoneyAttempt } from '@/lib/money-attempt';
import { collectUnpaid } from '@/lib/sales-api';
import { useRegister } from '@/lib/register';
import { useInvalidateMoney } from '@/lib/sales-queries';
import { WriteButton } from '@/components/billing/BillingBanner';

export function CollectBalanceDialog({
  ticket,
  target,
  owedMinor,
  invoiceNumber,
  signature,
  onClose,
  onCollected,
}: {
  ticket: { id: string; numberLabel: string };
  target: TicketStatus;
  owedMinor: number;
  invoiceNumber?: string | null;
  /** Pickup signature rule for this ticket (OFF when unknown) and the Collect dialog copy. */
  signature?: { mode: SignatureMode; defaultSigner: string; description: string };
  onClose: () => void;
  onCollected: () => void;
}) {
  const money = useMoney();
  const can = useCan();
  const router = useRouter();
  const toast = useToast();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const allowUnpaid = can('pos.allow_unpaid');
  const [choice, setChoice] = useState<'checkout' | 'later'>('checkout');
  const [reason, setReason] = useState<UnpaidReason | ''>('');
  const [note, setNote] = useState('');
  const [learnedRequired, setLearnedRequired] = useState(false);
  const [signing, setSigning] = useState(false);
  const mode: SignatureMode = learnedRequired ? 'REQUIRED' : (signature?.mode ?? 'OFF');
  const reg = useRegister(allowUnpaid);
  const sessionId = reg.session?.id;
  const save = useMutation({
    mutationFn: (pickupSignature?: SignatureCaptureInput) =>
      collectUnpaid(
        ticket.id,
        {
          statusId: target.id,
          unpaid: { reason: reason as UnpaidReason, note: note.trim() || null, ...(sessionId ? { sessionId } : {}) },
          ...(pickupSignature ? { pickupSignature } : {}),
        },
        attempt.key,
      ),
    onSuccess: () => {
      void invalidate();
      toast({ body: `${ticket.numberLabel} collected · ${money(owedMinor)} unpaid` });
      onCollected();
    },
    onError: (e) => {
      attempt.markFailed();
      if (hasErrorCode(e, 'SIGNATURE_REQUIRED')) {
        setLearnedRequired(true);
        setSigning(true);
      }
    },
  });
  const submitLater = () => {
    if (mode !== 'OFF') setSigning(true);
    else save.mutate(undefined);
  };
  const checkOut = () => {
    onClose();
    router.push(`/sales?ticket=${ticket.id}`);
  };
  const close = (o: boolean) => !o && !save.isPending && onClose();
  const covered = owedMinor === 0;
  const later = allowUnpaid && !covered && choice === 'later';
  const ok = !later || (reason && (reason !== 'OTHER' || note.trim()));
  if (signing) {
    return (
      <CollectDialog
        isOpen
        mode={mode}
        defaultSigner={signature?.defaultSigner ?? ''}
        description={signature?.description ?? 'Hand the device and any accessories left with it back to the customer.'}
        isSaving={save.isPending}
        error={save.isError && !hasErrorCode(save.error, 'SIGNATURE_REQUIRED') ? save.error : null}
        onClose={() => (save.isPending ? undefined : setSigning(false))}
        onCollect={(sig) => save.mutate(sig)}
      />
    );
  }
  return (
    <Dialog isOpen onOpenChange={close} purpose={save.isPending ? 'required' : 'form'} width={520}>
      <DialogHeader
        title={covered ? `${ticket.numberLabel} is fully covered by deposits` : `${ticket.numberLabel} has ${money(owedMinor)} to pay`}
        onOpenChange={close}
      />
      <VStack gap={4} padding={6}>
        {covered ? (
          <Text>Check out to issue the invoice. Nothing more to pay; any deposit above the price is given back there.</Text>
        ) : allowUnpaid ? (
          <>
            <Banner status="warning" title={`${money(owedMinor)} hasn't been paid`} />
            <RadioList label="What now?" value={choice} onChange={(v) => setChoice(v as 'checkout' | 'later')}>
              <RadioListItem value="checkout" label="Check out now" />
              <RadioListItem value="later" label="Let the customer pay later" />
            </RadioList>
            {later ? (
              <VStack gap={3}>
                <Selector
                  label="Reason"
                  placeholder="Choose a reason"
                  value={reason}
                  onChange={(v) => setReason((v ?? '') as UnpaidReason | '')}
                  options={(Object.keys(UNPAID_REASON_LABELS) as UnpaidReason[]).map((r) => ({ value: r, label: UNPAID_REASON_LABELS[r] }))}
                />
                <TextArea label="Note" isOptional={reason !== 'OTHER'} isRequired={reason === 'OTHER'} value={note} onChange={setNote} maxLength={300} />
                <Text type="supporting" color="secondary">
                  {invoiceNumber ? `The debt is kept on ${invoiceNumber}.` : 'An unpaid invoice is issued so the debt is on record.'}
                </Text>
              </VStack>
            ) : null}
          </>
        ) : (
          <Text>Check out first. The customer can pay and you can mark it collected in one step.</Text>
        )}
        {save.isError && !hasErrorCode(save.error, 'SIGNATURE_REQUIRED') ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={save.isPending} onClick={onClose} />
          {later ? (
            <Button label={`Mark collected · ${money(owedMinor)} unpaid`} variant="primary" isLoading={save.isPending} isDisabled={!ok} onClick={submitLater} />
          ) : can('pos.sell') ? (
            <WriteButton label="Check out" variant="primary" onClick={checkOut} />
          ) : null}
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}
