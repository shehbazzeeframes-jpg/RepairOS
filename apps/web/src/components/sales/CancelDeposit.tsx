'use client';

/*
 * Cancel with deposits (spec sprint5 §8.5): the Deposits section of the ticket Cancel dialog. The deposit is given back
 * to how it was paid; with `pos.refund` the split can be changed. The dialog sends `depositRefund` on the Sprint 2
 * cancel body with an Idempotency-Key (kept across retries).
 */

import { Button } from '@astryxdesign/core/Button';
import { List, ListItem } from '@astryxdesign/core/List';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import type { CancelDepositRefundInput, OtherPaymentMethod, TicketPaymentSummary } from '@repairos/contracts';
import { useMemo, useState, type ReactNode } from 'react';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { useMoneyAttempt } from '@/lib/money-attempt';
import { useRegister } from '@/lib/register';
import { useSalesSettings } from '@/lib/sales-queries';
import { useSession } from '@/lib/shop-context';
import { formatShortDate } from '@/lib/timezone';
import { giveBackText, paidOf, toGiveBackInput, type TenderDraft } from '@/lib/tenders';
import { RequireSession } from './RegisterBar';
import { TenderPanel } from './TenderPanel';

/** The original deposits as give-back tenders (OTHER matched to an active method by label). */
export function depositGiveBack(p: TicketPaymentSummary, methods: readonly OtherPaymentMethod[]): TenderDraft[] {
  let rest = p.depositNetMinor;
  const out: TenderDraft[] = [];
  for (const d of [...p.deposits].reverse()) {
    if (rest <= 0) break;
    const a = Math.min(rest, d.amountMinor);
    rest -= a;
    const other = d.method === 'OTHER' ? methods.find((m) => m.label === d.label) : undefined;
    if (d.method === 'CARD') out.push({ method: 'CARD', amountMinor: a, cardLast4: d.last4, reference: null });
    else if (other) out.push({ method: 'OTHER', otherMethodId: other.id, label: other.label, amountMinor: a, reference: null });
    else out.push({ method: 'CASH', amountMinor: a, tenderedMinor: a, roundingMinor: 0, changeMinor: 0 });
  }
  if (rest > 0) out.push({ method: 'CASH', amountMinor: rest, tenderedMinor: rest, roundingMinor: 0, changeMinor: 0 });
  return out;
}

export interface CancelDepositState {
  /** Null when there's nothing to refund. */
  section: ReactNode;
  depositMinor: number;
  depositRefund: CancelDepositRefundInput | undefined;
  /** Ready to send (session open and the split covers the deposit). */
  isReady: boolean;
  idempotencyKey: string;
  markFailed: (err?: unknown) => void;
}

export function useCancelDeposit(payment: TicketPaymentSummary | undefined): CancelDepositState {
  const { shop } = useSession();
  const money = useMoney();
  const can = useCan();
  const deposit = payment?.depositNetMinor ?? 0;
  const reg = useRegister(deposit > 0);
  const settings = useSalesSettings(deposit > 0);
  const attempt = useMoneyAttempt();
  const methods = useMemo(() => settings.data?.otherPaymentMethods ?? [], [settings.data]);
  const defaults = useMemo(() => (payment ? depositGiveBack(payment, methods) : []), [payment, methods]);
  const [edited, setEdited] = useState<TenderDraft[] | null>(null);
  const tenders = edited ?? defaults;
  const sessionId = reg.register?.openSession?.id ?? null;
  if (!payment || deposit <= 0)
    return { section: null, depositMinor: 0, depositRefund: undefined, isReady: true, idempotencyKey: attempt.key, markFailed: attempt.markFailed };
  const left = deposit - paidOf(tenders);
  const section = (
    <VStack gap={2} as="section" aria-label="Deposits">
      <Heading level={3}>{`Deposits paid: ${money(deposit)}`}</Heading>
      <List density="compact" aria-label="Deposits paid">
        {payment.deposits.map((d) => (
          <ListItem key={d.paymentId} label={`${formatShortDate(d.at, shop)} · ${d.method === 'CARD' && d.last4 ? `Card …${d.last4}` : (d.label ?? 'Cash')} ${money(d.amountMinor)}`} />
        ))}
      </List>
      <Text>The deposit is refunded to how it was paid.</Text>
      {edited === null ? (
        <List density="compact" listStyle="disc" aria-label="How it's refunded">
          {tenders.map((t, i) => (
            <ListItem key={i} label={giveBackText(t, money)} />
          ))}
        </List>
      ) : (
        <TenderPanel
          mode="giveBack"
          remainingMinor={Math.max(0, left)}
          tenders={tenders}
          onAdd={(t) => (setEdited((x) => [...(x ?? []), t]), attempt.markChanged())}
          onRemove={(i) => (setEdited((x) => (x ?? []).filter((_, j) => j !== i)), attempt.markChanged())}
          methods={methods}
          cashRoundingUnitMinor={null}
        />
      )}
      {edited === null && can('pos.refund') ? (
        <Button label="Change how it's refunded" variant="ghost" size="sm" onClick={() => setEdited([])} />
      ) : null}
      <Text type="supporting" color="secondary">
        To keep the deposit as a fee, don&apos;t cancel: add a &quot;Diagnostic fee&quot; line, check out and mark it collected.
      </Text>
      <RequireSession register={reg.register} />
    </VStack>
  );
  return {
    section,
    depositMinor: deposit,
    depositRefund: sessionId && left === 0 ? { sessionId, tenders: tenders.map(toGiveBackInput) } : undefined,
    isReady: !!sessionId && left === 0,
    idempotencyKey: attempt.key,
    markFailed: attempt.markFailed,
  };
}
