'use client';

/*
 * TenderPanel (spec sprint5 §6.2): Pay with Cash / Card / each Other method, the amount form for the method, and the
 * list of tenders added. `mode="take"` takes money (cash shows Cash received, quick amounts and change);
 * `mode="giveBack"` gives money back (deposit return, refunds: amount only, card refunds on the terminal).
 * Display previews use `computeChange` / `cashRound`; the server stores the truth.
 */

import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { List, ListItem } from '@astryxdesign/core/List';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { ToggleButton, ToggleButtonGroup } from '@astryxdesign/core/ToggleButton';
import { VStack } from '@astryxdesign/core/VStack';
import { CreditCardIcon, TrashIcon } from '@heroicons/react/24/outline';
import { quickCashAmounts, type OtherPaymentMethod } from '@repairos/contracts';
import { useRef, useState } from 'react';
import { useMoney } from '@/components/quote/QuotePanel';
import { MoneyInput, minorToText, parseMoneyText } from '@/components/ui/MoneyInput';
import { useSession } from '@/lib/shop-context';
import {
  amountError,
  cashDue,
  cashTender,
  giveBackText,
  last4Error,
  referenceError,
  signedMoney,
  tenderText,
  type TenderDraft,
} from '@/lib/tenders';

type Method = 'CASH' | 'CARD' | `OTHER:${string}` | 'OTHER_MORE';

export interface TenderPanelProps {
  mode: 'take' | 'giveBack';
  /** What is still to cover (take: remaining; giveBack: what is left to give back). */
  remainingMinor: number;
  tenders: readonly TenderDraft[];
  onAdd: (t: TenderDraft) => void;
  onRemove?: (index: number) => void;
  methods: readonly OtherPaymentMethod[];
  cashRoundingUnitMinor: number | null;
  isDisabled?: boolean;
  /** Overrides the add buttons' label (deposit: "Take deposit $40.00"). */
  addLabel?: (amountMinor: number, method: 'CASH' | 'CARD' | 'OTHER') => string;
  /** Show the tenders list (default true). */
  showList?: boolean;
  /** Card amount may not exceed the rest; cash in take mode may (change). */
  title?: string;
  /** Focus Cash received on mount (payment dialog). */
  hasAutoFocus?: boolean;
  /** Tender rows marked as a problem (e.g. "More than the new total"). */
  rowProblem?: (t: TenderDraft, index: number) => string | null;
  /** Hide quick amounts (deposits default to the amount). */
  hasQuickAmounts?: boolean;
}

export function TenderPanel({
  mode,
  remainingMinor,
  tenders,
  onAdd,
  onRemove,
  methods,
  cashRoundingUnitMinor,
  isDisabled,
  addLabel,
  showList = true,
  title,
  hasAutoFocus,
  rowProblem,
  hasQuickAmounts = true,
}: TenderPanelProps) {
  const { shop } = useSession();
  const money = useMoney();
  const currency = shop.currency;
  const active = methods.filter((m) => m.active);
  const inline = active.length > 4 ? active.slice(0, 3) : active;
  const more = active.length > 4 ? active.slice(3) : [];
  const [method, setMethod] = useState<Method>('CASH');
  const [moreId, setMoreId] = useState<string>(more[0]?.id ?? '');
  const [cash, setCash] = useState('');
  const [amount, setAmount] = useState('');
  const [last4, setLast4] = useState('');
  const [reference, setReference] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [refError, setRefError] = useState<string | null>(null);
  const [l4Error, setLast4Error] = useState<string | null>(null);
  const cashRef = useRef<HTMLInputElement>(null);
  const take = mode === 'take';
  const due = take ? cashDue(remainingMinor, cashRoundingUnitMinor) : { dueMinor: remainingMinor, roundingMinor: 0 };
  const covered = remainingMinor <= 0;

  // Card/other amount defaults to the rest when the method or the rest changes.
  // (Adjusted during render, not in an effect: https://react.dev/learn/you-might-not-need-an-effect.)
  const resetKey = `${remainingMinor}|${method}|${currency}`;
  const [seenKey, setSeenKey] = useState(resetKey);
  if (seenKey !== resetKey) {
    setSeenKey(resetKey);
    setAmount(remainingMinor > 0 ? minorToText(remainingMinor, currency) : '');
    setError(null);
  }

  const otherFor = (m: Method): OtherPaymentMethod | undefined =>
    m === 'OTHER_MORE' ? more.find((x) => x.id === moreId) : m.startsWith('OTHER:') ? active.find((x) => `OTHER:${x.id}` === m) : undefined;

  const reset = () => {
    setCash('');
    setLast4('');
    setReference('');
    setError(null);
    setRefError(null);
  };

  const addCash = (tenderedMinor: number) => {
    if (!take) {
      const e = amountError(tenderedMinor, remainingMinor, money);
      if (e) return setError(e);
      onAdd({ method: 'CASH', amountMinor: tenderedMinor, tenderedMinor, roundingMinor: 0, changeMinor: 0 });
      return reset();
    }
    const r = cashTender(tenderedMinor, remainingMinor, cashRoundingUnitMinor, money);
    if (!r.ok) return setError(r.message);
    onAdd(r.tender);
    reset();
  };

  const submitCash = () => {
    if (covered) return;
    const typed = take ? cash : amount;
    const m = parseMoneyText(typed, currency);
    if (m === undefined) return setError('Enter an amount');
    addCash(m === null ? due.dueMinor : m);
  };

  const submitOther = () => {
    const m = parseMoneyText(amount, currency);
    const e = amountError(m, remainingMinor, money);
    if (e) return setError(e);
    const r = referenceError(reference);
    if (r) {
      setRefError(r);
      if (r.startsWith("Don't")) setReference('');
      return;
    }
    if (method === 'CARD') {
      const l = last4Error(last4);
      if (l) {
        setLast4Error(l);
        return;
      }
      onAdd({ method: 'CARD', amountMinor: m!, cardLast4: last4.trim() || null, reference: reference.trim() || null });
    } else {
      const o = otherFor(method);
      if (!o) return setError('Choose a method');
      onAdd({ method: 'OTHER', otherMethodId: o.id, label: o.label, amountMinor: m!, reference: reference.trim() || null });
    }
    reset();
  };
  const cashMinor = parseMoneyText(cash, currency);
  const cashPreview = (() => {
    if (!take || cashMinor === null || cashMinor === undefined || cashMinor <= 0 || covered) return null;
    const r = cashTender(cashMinor, remainingMinor, cashRoundingUnitMinor, money);
    if (!r.ok) return r.message;
    return r.tender.amountMinor < remainingMinor ? `Pays ${money(r.tender.amountMinor)} of ${money(remainingMinor)}` : `Change ${money(r.tender.changeMinor)}`;
  })();
  const quick = take && hasQuickAmounts ? quickCashAmounts(due.dueMinor, currency) : [];
  const amountMinor = parseMoneyText(amount, currency) ?? 0;
  const label = (m: 'CASH' | 'CARD' | 'OTHER', fallback: string) => (addLabel ? addLabel(m === 'CASH' && take ? due.dueMinor : amountMinor, m) : fallback);
  const other = otherFor(method);

  return (
    <VStack gap={4} as="section" aria-label={title ?? (take ? 'Payment' : 'Money back')}>
      {title ? <Text weight="semibold">{title}</Text> : null}
      <SegmentedControl
        label="Pay with"
        size="sm"
        value={method}
        isDisabled={isDisabled || covered}
        onChange={(v) => {
          setMethod(v as Method);
          setRefError(null);
          setLast4Error(null);
        }}
      >
        <SegmentedControlItem value="CASH" label="Cash" />
        <SegmentedControlItem value="CARD" label="Card" />
        {inline.map((m) => (
          <SegmentedControlItem key={m.id} value={`OTHER:${m.id}`} label={m.label} />
        ))}
        {more.length ? <SegmentedControlItem value="OTHER_MORE" label="Other…" /> : null}
      </SegmentedControl>
      {method === 'OTHER_MORE' ? (
        <Selector label="Other method" value={moreId} onChange={(v) => setMoreId(v ?? '')} options={more.map((m) => ({ value: m.id, label: m.label }))} />
      ) : null}

      {covered ? (
        <Text color="secondary">{take ? 'Paid in full.' : 'Everything is given back.'}</Text>
      ) : method === 'CASH' ? (
        <VStack gap={3}>
          {take ? (
            <>
              {due.roundingMinor ? (
                <Text>{`Due in cash ${money(due.dueMinor)} (rounded ${signedMoney(due.roundingMinor, money)})`}</Text>
              ) : null}
              <MoneyInput
                label="Cash received"
                value={cash}
                onChange={(v) => {
                  setCash(v);
                  setError(null);
                }}
                currency={currency}
                inputRef={cashRef}
                hasAutoFocus={hasAutoFocus}
                isDisabled={isDisabled}
                placeholder={minorToText(due.dueMinor, currency)}
                description="Press Enter with an empty field for the exact amount."
                error={error}
                onEnter={submitCash}
              />
              {quick.length ? (
                <ToggleButtonGroup
                  label="Quick amounts"
                  size="sm"
                  value={null}
                  isDisabled={isDisabled}
                  onChange={(v) => {
                    if (typeof v === 'string') addCash(Number(v));
                  }}
                >
                  {quick.map((q, i) => (
                    <ToggleButton key={q} value={String(q)} label={i === 0 ? `Exact ${money(q)}` : money(q)}>
                      {i === 0 ? `Exact ${money(q)}` : money(q)}
                    </ToggleButton>
                  ))}
                </ToggleButtonGroup>
              ) : null}
              {cashPreview ? (
                <Text aria-live="polite" hasTabularNumbers>
                  {cashPreview}
                </Text>
              ) : null}
              <HStack>
                <Button label={label('CASH', 'Add cash')} size="sm" isDisabled={isDisabled} onClick={submitCash} />
              </HStack>
            </>
          ) : (
            <>
              <MoneyInput
                label="Amount"
                value={amount}
                onChange={(v) => {
                  setAmount(v);
                  setError(null);
                }}
                currency={currency}
                error={error}
                isDisabled={isDisabled}
                description={`Take ${money(amountMinor || remainingMinor)} from the drawer`}
                onEnter={submitCash}
              />
              <HStack>
                <Button label={label('CASH', 'Add cash')} size="sm" isDisabled={isDisabled} onClick={submitCash} />
              </HStack>
            </>
          )}
        </VStack>
      ) : (
        <VStack gap={3}>
          {method === 'CARD' ? (
            <HStack gap={2} vAlign="center">
              <Icon icon={CreditCardIcon} size="sm" color="secondary" />
              <Text color="secondary">{take ? 'Charge the card on your terminal first, then record it here.' : 'Refund the card on your terminal.'}</Text>
            </HStack>
          ) : null}
          <MoneyInput
            label="Amount"
            value={amount}
            onChange={(v) => {
              setAmount(v);
              setError(null);
            }}
            currency={currency}
            error={error}
            isDisabled={isDisabled}
            onEnter={submitOther}
          />
          {method === 'CARD' ? (
            <TextInput
              label="Last 4 digits"
              isOptional
              inputMode="numeric"
              value={last4}
              onChange={(v) => {
                setLast4(v.replace(/\D/g, '').slice(0, 4));
                setLast4Error(null);
              }}
              status={l4Error ? { type: 'error', message: l4Error } : undefined}
              isDisabled={isDisabled}
            />
          ) : null}
          <TextInput
            label={method === 'CARD' ? 'Reference or approval code' : 'Reference'}
            isOptional
            placeholder={method === 'CARD' ? undefined : 'e.g. JazzCash transaction ID'}
            value={reference}
            onChange={(v) => {
              const e = referenceError(v);
              if (e && e.startsWith("Don't")) {
                setReference('');
                setRefError(e);
                return;
              }
              setReference(v);
              setRefError(null);
            }}
            status={refError ? { type: 'error', message: refError } : undefined}
            isDisabled={isDisabled}
          />
          <HStack>
            <Button
              label={label(method === 'CARD' ? 'CARD' : 'OTHER', method === 'CARD' ? (take ? 'Add card payment' : 'Add card refund') : `Add ${other?.label ?? 'other'} payment`)}
              size="sm"
              isDisabled={isDisabled}
              onClick={submitOther}
            />
          </HStack>
        </VStack>
      )}

      {showList && tenders.length ? (
        <List hasDividers density="compact" aria-label={take ? 'Payments added' : 'Money back'}>
          {tenders.map((t, i) => {
            const p = rowProblem?.(t, i) ?? null;
            const text = take ? tenderText(t, money) : giveBackText({ ...t, cardLast4: t.method === 'CARD' ? t.cardLast4 : null, label: t.method === 'OTHER' ? t.label : undefined }, money);
            return (
              <ListItem
                key={i}
                label={text}
                description={p ?? undefined}
                endContent={
                  onRemove ? (
                    <IconButton
                      label={`Remove ${text.split(' · ')[0]!.toLowerCase()} ${money(t.amountMinor)}`}
                      icon={<Icon icon={TrashIcon} />}
                      size="sm"
                      variant="ghost"
                      isDisabled={isDisabled}
                      onClick={() => onRemove(i)}
                    />
                  ) : undefined
                }
              />
            );
          })}
        </List>
      ) : null}
    </VStack>
  );
}
