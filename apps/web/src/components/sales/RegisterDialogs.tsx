'use client';

/* Open register, Pay in / Pay out, Close register (spec sprint5 §4.1–§4.3). Every write sends the dialog's key. */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { InfoTip } from '@astryxdesign/core/InfoTip';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { RadioList, RadioListItem } from '@astryxdesign/core/RadioList';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Text } from '@astryxdesign/core/Text';
import { TextArea } from '@astryxdesign/core/TextArea';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { CheckCircleIcon, MinusCircleIcon, PlusCircleIcon } from '@heroicons/react/24/outline';
import {
  CASH_MOVEMENT_REASONS_BY_KIND,
  CASH_MOVEMENT_REASON_LABELS,
  type CashMovementKind,
  type CashMovementReason,
  type CloseCheckResponse,
  type DenominationCounts,
  type Register,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { MoneyInput, minorToText, parseMoneyText } from '@/components/ui/MoneyInput';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { useMoneyAttempt } from '@/lib/money-attempt';
import { closeCheck, closeRegisterSession, createCashMovement, drawerCheck, openRegisterSession } from '@/lib/sales-api';
import { overShortText } from '@/lib/sales-display';
import { useInvalidateMoney, useRegisterSession, useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatTime } from '@/lib/timezone';
import { DenominationCounter } from './DenominationCounter';
import { DialogFooter } from '@/components/inventory/fields';
import { WriteButton } from '@/components/billing/BillingBanner';

const st = (m: string | null | undefined) => (m ? { type: 'error' as const, message: m } : undefined);

// ---------- Open register (§4.1) ----------

export function OpenRegisterDialog({ register, onClose, onOpened }: { register: Register; onClose: () => void; onOpened?: () => void }) {
  const { shop } = useSession();
  const money = useMoney();
  const toast = useToast();
  const settings = useSalesSettings();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const left = register.lastClosedSession?.leftInDrawerMinor ?? null;
  const fallback = settings.data?.defaultOpeningFloatMinor ?? 0;
  const suggested = left ?? fallback;
  const [value, setValue] = useState(() => (suggested ? minorToText(suggested, shop.currency) : ''));
  const [touched, setTouched] = useState(false);
  const [counts, setCounts] = useState<DenominationCounts>({});
  const counted = Object.keys(counts).length > 0;
  // Prefill once settings arrive.
  if (!touched && !value && suggested) setValue(minorToText(suggested, shop.currency));
  const minor = parseMoneyText(value, shop.currency);
  const error = minor === undefined ? 'Enter an amount' : null;

  const open = useMutation({
    mutationFn: () => openRegisterSession(register.id, { openingFloatMinor: minor ?? 0, ...(counted ? { denominations: counts } : {}) }, attempt.key),
    onSuccess: () => {
      attempt.renew();
      void invalidate();
      toast({ body: `${register.name} is open · float ${money(minor ?? 0)}` });
      onOpened?.();
      onClose();
    },
    onError: (e) => {
      attempt.markFailed();
      if (hasErrorCode(e, 'REGISTER_SESSION_OPEN')) {
        void invalidate();
        toast({ body: `${register.name} was opened by someone else` });
        onOpened?.();
        onClose();
      }
    },
  });
  const submit = () => {
    if (!error && !open.isPending) open.mutate();
  };
  useHotkeys([{ keys: 'mod+enter', onPress: submit, allowInInputs: true }]);
  const description = left !== null ? `Left in the drawer at the last close: ${money(left)}` : fallback ? `Your default float: ${money(fallback)}` : undefined;

  return (
    <Dialog isOpen onOpenChange={(o) => !o && !open.isPending && onClose()} purpose={open.isPending ? 'required' : 'form'} width={480}>
      <DialogHeader title={`Open ${register.name}`} onOpenChange={(o) => !o && !open.isPending && onClose()} />
      <VStack gap={4} padding={6}>
        <MoneyInput
          label="Opening float"
          value={value}
          onChange={(v) => {
            setTouched(true);
            setValue(v);
            attempt.markChanged();
          }}
          currency={shop.currency}
          hasAutoFocus
          isReadOnly={counted}
          description={counted ? 'From the count' : description}
          error={touched ? error : null}
          onEnter={submit}
        />
        <DenominationCounter
          currency={shop.currency}
          counts={counts}
          onChange={(c, total) => {
            setCounts(c);
            setTouched(true);
            setValue(minorToText(total, shop.currency));
            attempt.markChanged();
          }}
        />
        {counted ? (
          <HStack>
            <Button label="Type an amount instead" variant="ghost" size="sm" onClick={() => setCounts({})} />
          </HStack>
        ) : null}
        {left !== null && minor !== null && minor !== undefined && minor !== left ? (
          <Banner status="info" title={`The last close left ${money(left)} in the drawer. You counted ${money(minor)}.`} />
        ) : null}
        {open.isError && !hasErrorCode(open.error, 'REGISTER_SESSION_OPEN') ? (
          <Banner
            status="error"
            title={hasErrorCode(open.error, 'REGISTER_ARCHIVED') ? 'This register was archived. Choose another one.' : errorMessage(open.error)}
          />
        ) : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={open.isPending} onClick={onClose} />
          <WriteButton label="Open register" variant="primary" isLoading={open.isPending} onClick={submit} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Pay in / Pay out (§4.2) ----------

export function CashMovementDialog({ kind, register, sessionId, onClose }: { kind: CashMovementKind; register: Pick<Register, 'name'>; sessionId: string; onClose: () => void }) {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const toast = useToast();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const [amount, setAmount] = useState('');
  const reasons = CASH_MOVEMENT_REASONS_BY_KIND[kind];
  const [reason, setReason] = useState<CashMovementReason>(reasons[0]!);
  const [note, setNote] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [warning, setWarning] = useState<string | null>(null);
  const minor = parseMoneyText(amount, shop.currency);
  const errors = {
    amount: !minor ? 'Enter an amount' : null,
    note: reason === 'OTHER' && note.trim().length < 3 ? 'Add a short note' : note.trim() && note.trim().length < 3 ? 'Use at least 3 characters' : null,
  };
  const pay = kind === 'PAY_IN' ? 'Pay in' : 'Pay out';

  const check = async (m: number) => {
    if (kind !== 'PAY_OUT') return;
    try {
      const r = await drawerCheck(sessionId, m);
      setWarning(
        r.exceedsExpectedCash
          ? can('reports.view') && r.expectedCashMinor !== undefined
            ? `The drawer should only hold ${money(r.expectedCashMinor)}`
            : 'This is more than the drawer is expected to hold'
          : null,
      );
    } catch {
      setWarning(null);
    }
  };

  const save = useMutation({
    mutationFn: () => createCashMovement(sessionId, { kind, amountMinor: minor!, reason, note: note.trim() || null }, attempt.key),
    onSuccess: () => {
      attempt.renew();
      void invalidate();
      toast({ body: `${kind === 'PAY_IN' ? 'Paid in' : 'Paid out'} ${money(minor!)} · ${CASH_MOVEMENT_REASON_LABELS[reason]}` });
      onClose();
    },
    onError: () => attempt.markFailed(),
  });
  const submit = () => {
    setSubmitted(true);
    if (!errors.amount && !errors.note && !save.isPending) save.mutate();
  };
  useHotkeys([{ keys: 'mod+enter', onPress: submit, allowInInputs: true }]);

  return (
    <Dialog isOpen onOpenChange={(o) => !o && !save.isPending && onClose()} purpose="form" width={440}>
      <DialogHeader title={`${pay} ${kind === 'PAY_IN' ? 'to' : 'of'} ${register.name}`} onOpenChange={(o) => !o && !save.isPending && onClose()} />
      <VStack gap={4} padding={6}>
        <MoneyInput
          label="Amount"
          value={amount}
          hasAutoFocus
          currency={shop.currency}
          onChange={(v) => {
            setAmount(v);
            attempt.markChanged();
            const m = parseMoneyText(v, shop.currency);
            if (m) void check(m);
          }}
          error={submitted ? errors.amount : null}
        />
        {warning ? <Banner status="warning" title={warning} /> : null}
        <RadioList label="Reason" value={reason} onChange={(v) => (setReason(v as CashMovementReason), attempt.markChanged())}>
          {reasons.map((r) => (
            <RadioListItem key={r} value={r} label={CASH_MOVEMENT_REASON_LABELS[r]} />
          ))}
        </RadioList>
        <TextInput
          label="Note"
          isOptional={reason !== 'OTHER'}
          isRequired={reason === 'OTHER'}
          placeholder="e.g. receipt number"
          value={note}
          onChange={(v) => (setNote(v), attempt.markChanged())}
          status={st(submitted ? errors.note : null)}
        />
        {save.isError ? <Banner status="error" title={errorMessage(save.error)} /> : null}
        <DialogFooter>
          <Button label="Cancel" variant="secondary" isDisabled={save.isPending} onClick={onClose} />
          <Button label={minor ? `${pay} ${money(minor)}` : pay} variant="primary" isLoading={save.isPending} onClick={submit} />
        </DialogFooter>
      </VStack>
    </Dialog>
  );
}

// ---------- Close register (§4.3) ----------

type CloseStep = 'count' | 'check' | 'done';

export function CloseRegisterDialog({
  register,
  sessionId,
  onClose,
  onOpenNew,
}: {
  register: Pick<Register, 'name'>;
  sessionId: string;
  onClose: () => void;
  onOpenNew?: () => void;
}) {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const toast = useToast();
  const invalidate = useInvalidateMoney();
  const attempt = useMoneyAttempt();
  const owner = can('reports.view');
  const session = useRegisterSession(owner ? sessionId : null);
  const full = session.data?.view === 'full' ? session.data : null;
  const [step, setStep] = useState<CloseStep>('count');
  const [counted, setCounted] = useState('');
  const [terminal, setTerminal] = useState('');
  const [counts, setCounts] = useState<DenominationCounts>({});
  const [result, setResult] = useState<CloseCheckResponse | null>(null);
  const [note, setNote] = useState('');
  const [left, setLeft] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [closed, setClosed] = useState<{ number: number; overShortMinor: number | null; leftMinor: number; id: string } | null>(null);
  const countedMinor = parseMoneyText(counted, shop.currency);
  const terminalMinor = parseMoneyText(terminal, shop.currency);
  const leftMinor = parseMoneyText(left, shop.currency);

  const checkM = useMutation({
    mutationFn: () => closeCheck(sessionId, { countedCashMinor: countedMinor!, cardTerminalTotalMinor: terminalMinor ?? null }, attempt.key),
    onSuccess: (r) => {
      setResult(r);
      setLeft(minorToText(r.defaultLeftInDrawerMinor, shop.currency));
      setStep('check');
      setSubmitted(false);
    },
  });
  const closeM = useMutation({
    mutationFn: () =>
      closeRegisterSession(
        sessionId,
        {
          countedCashMinor: countedMinor!,
          ...(Object.keys(counts).length ? { denominations: counts } : {}),
          cardTerminalTotalMinor: terminalMinor ?? null,
          leftInDrawerMinor: leftMinor ?? 0,
          note: note.trim() || null,
        },
        attempt.key,
      ),
    onSuccess: (r) => {
      attempt.renew();
      void invalidate();
      setClosed({ id: r.id, number: r.number, overShortMinor: result?.overShortMinor ?? null, leftMinor: leftMinor ?? 0 });
      setStep('done');
      toast({ body: `${register.name} closed` });
    },
    onError: () => attempt.markFailed(),
  });
  const busy = checkM.isPending || closeM.isPending;
  const noteError = result?.noteRequired && note.trim().length < 3 ? 'Add a note to close' : note.trim() && note.trim().length < 3 ? 'Use at least 3 characters' : null;
  const leftError = leftMinor === undefined ? 'Enter an amount' : leftMinor !== null && countedMinor != null && leftMinor > countedMinor ? "Can't be more than the counted cash" : null;

  const submitCount = () => {
    setSubmitted(true);
    if (countedMinor === null || countedMinor === undefined || terminalMinor === undefined || busy) return;
    checkM.mutate();
  };
  const submitClose = () => {
    setSubmitted(true);
    if (noteError || leftError || busy) return;
    closeM.mutate();
  };
  useHotkeys([{ keys: 'mod+enter', onPress: () => (step === 'count' ? submitCount() : step === 'check' ? submitClose() : undefined), allowInInputs: true }]);

  const close = (o: boolean) => !o && !busy && onClose();
  const os = result?.overShortMinor ?? 0;
  const osIcon = os === 0 ? CheckCircleIcon : os < 0 ? MinusCircleIcon : PlusCircleIcon;

  return (
    <Dialog isOpen onOpenChange={close} purpose={busy ? 'required' : 'form'} width={560}>
      <DialogHeader title={`Close ${register.name}`} onOpenChange={close} />
      <VStack gap={4} padding={6}>
        <Stepper activeStep={step === 'count' ? 0 : step === 'check' ? 1 : 2} density="compact" label="Close register steps">
          <Step step={0} label="Count" />
          <Step step={1} label="Check" />
          <Step step={2} label="Done" />
        </Stepper>

        {step === 'count' ? (
          <VStack gap={4}>
            {owner ? (
              <MetadataList orientation="horizontal">
                <MetadataListItem label="Expected cash">
                  <HStack gap={1} vAlign="center">
                    <Text weight="semibold" hasTabularNumbers>
                      {full ? money(full.expectedCashMinor) : '…'}
                    </Text>
                    <InfoTip label="How is this worked out?" content="Opening float + cash sales − cash refunds + pay-ins − pay-outs" />
                  </HStack>
                </MetadataListItem>
              </MetadataList>
            ) : (
              <HStack gap={1} vAlign="center">
                <Text>Count the cash in the drawer, then check it.</Text>
                <InfoTip
                  label="Why can't I see the expected amount?"
                  content="You'll see it after you enter your count. Counting first keeps the count honest."
                />
              </HStack>
            )}
            <MoneyInput
              label="Counted cash"
              value={counted}
              hasAutoFocus
              currency={shop.currency}
              isReadOnly={Object.keys(counts).length > 0}
              onChange={(v) => (setCounted(v), attempt.markChanged())}
              error={submitted && (countedMinor === null || countedMinor === undefined) ? 'Enter the counted cash' : null}
              onEnter={submitCount}
            />
            <DenominationCounter
              currency={shop.currency}
              counts={counts}
              onChange={(c, total) => {
                setCounts(c);
                setCounted(minorToText(total, shop.currency));
                attempt.markChanged();
              }}
            />
            <MoneyInput
              label="Card terminal total"
              isOptional
              value={terminal}
              currency={shop.currency}
              onChange={(v) => (setTerminal(v), attempt.markChanged())}
              description="The batch total printed by your card terminal. Leave empty to skip."
            />
            {checkM.isError ? <Banner status="error" title={errorMessage(checkM.error)} /> : null}
            <DialogFooter>
              <Button label="Cancel" variant="secondary" isDisabled={busy} onClick={onClose} />
              <Button label="Check count" variant="primary" isLoading={checkM.isPending} onClick={submitCount} />
            </DialogFooter>
          </VStack>
        ) : null}

        {step === 'check' && result ? (
          <VStack gap={4}>
            <MetadataList label={{ position: 'start', width: 160 }}>
              <MetadataListItem label="Expected">
                <Text hasTabularNumbers>{money(result.expectedCashMinor)}</Text>
              </MetadataListItem>
              <MetadataListItem label="Counted">
                <Text hasTabularNumbers>{money(result.countedCashMinor)}</Text>
              </MetadataListItem>
              <MetadataListItem label="Over / short">
                <HStack gap={1} vAlign="center">
                  <Icon icon={osIcon} size="sm" color={os === 0 ? 'success' : 'warning'} />
                  <Text weight="semibold" hasTabularNumbers>
                    {overShortText(os, money)}
                  </Text>
                </HStack>
              </MetadataListItem>
              {result.card.terminalTotalMinor !== null ? (
                <>
                  <MetadataListItem label="Card recorded">
                    <Text hasTabularNumbers>{money(result.card.recordedMinor)}</Text>
                  </MetadataListItem>
                  <MetadataListItem label="Terminal">
                    <Text hasTabularNumbers>{money(result.card.terminalTotalMinor)}</Text>
                  </MetadataListItem>
                  <MetadataListItem label="Difference">
                    <Text hasTabularNumbers>{overShortText(result.card.differenceMinor ?? 0, money).replace(/ (over|short)$/, '')}</Text>
                  </MetadataListItem>
                </>
              ) : null}
            </MetadataList>
            {result.noteRequired ? <Banner status="warning" title={`That's more than ${money(result.thresholdMinor)} out. Add a note to close.`} /> : null}
            <TextArea
              label="Note"
              placeholder="What happened?"
              isRequired={result.noteRequired}
              isOptional={!result.noteRequired}
              value={note}
              onChange={setNote}
              status={st(submitted ? noteError : null)}
            />
            <VStack gap={1}>
              <HStack>
                <Button label="Recount" variant="ghost" size="sm" isDisabled={busy} onClick={() => setStep('count')} />
              </HStack>
              <Text type="supporting" color="secondary">
                {`Every count is saved with the session.${result.attempts > 1 ? ` Counted ${result.attempts} times` : ''}`}
              </Text>
            </VStack>
            <MoneyInput
              label="Leave in the drawer for next time"
              value={left}
              currency={shop.currency}
              onChange={(v) => (setLeft(v), attempt.markChanged())}
              error={leftError}
            />
            {leftMinor !== null && leftMinor !== undefined && !leftError ? (
              <Text hasTabularNumbers>{`Cash to remove: ${money(result.countedCashMinor - leftMinor)}`}</Text>
            ) : null}
            {closeM.isError ? (
              <Banner
                status={hasErrorCode(closeM.error, 'REGISTER_SESSION_CLOSED') ? 'warning' : 'error'}
                title={hasErrorCode(closeM.error, 'CASH_VARIANCE_NOTE_REQUIRED') ? 'Add a note to close' : errorMessage(closeM.error)}
              />
            ) : null}
            <DialogFooter>
              <Button label="Back" variant="secondary" isDisabled={busy} onClick={() => setStep('count')} />
              <WriteButton action="register_close" label="Close register" variant="primary" isLoading={closeM.isPending} onClick={submitClose} />
            </DialogFooter>
          </VStack>
        ) : null}

        {step === 'done' && closed ? (
          <VStack gap={4}>
            <EmptyState
              headingLevel={2}
              icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
              title={`${register.name} closed`}
              description={`Session #${closed.number} · ${overShortText(closed.overShortMinor ?? 0, money)} · ${money(closed.leftMinor)} left in the drawer`}
            />
            <DialogFooter>
              <Button label="Done" variant="ghost" onClick={onClose} />
              {onOpenNew ? (
                <Button
                  label="Open a new session"
                  variant="secondary"
                  onClick={() => {
                    onClose();
                    onOpenNew();
                  }}
                />
              ) : null}
              <Link href={`/print/register-sessions/${closed.id}?format=THERMAL_80`} target="_blank">
                Print Z-report
              </Link>
            </DialogFooter>
          </VStack>
        ) : null}
      </VStack>
    </Dialog>
  );
}

export function sessionOpenedText(s: { openedAt: string; openedByName: string }, shop: { timezone: string; locale: string }): string {
  return `opened by ${s.openedByName} at ${formatTime(s.openedAt, shop)}`;
}
