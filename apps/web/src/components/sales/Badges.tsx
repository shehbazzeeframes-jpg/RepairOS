'use client';

/* Sprint 5 badges and small status pieces (spec sprint5 §0.1, §0.3): icon AND text, never colour alone. */

import { Badge } from '@astryxdesign/core/Badge';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { InfoTip } from '@astryxdesign/core/InfoTip';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import {
  ArrowUturnLeftIcon,
  BanknotesIcon,
  CheckCircleIcon,
  ClockIcon,
  ExclamationCircleIcon,
  NoSymbolIcon,
  ShieldCheckIcon,
  ShieldExclamationIcon,
} from '@heroicons/react/24/outline';
import type { InvoiceStatus, RegisterSessionRef, TicketPaymentState, WarrantyStatus } from '@repairos/contracts';
import { useMoney } from '@/components/quote/QuotePanel';
import { INVOICE_STATUS_VARIANT, WARRANTY_BADGE, invoiceStatusLabel, paymentStateLabel, sessionStatusText, warrantyText } from '@/lib/sales-display';
import { useSession } from '@/lib/shop-context';

const INVOICE_ICON: Record<InvoiceStatus, typeof CheckCircleIcon> = {
  PAID: CheckCircleIcon,
  PARTIALLY_PAID: ClockIcon,
  UNPAID: ExclamationCircleIcon,
  PARTIALLY_REFUNDED: ArrowUturnLeftIcon,
  REFUNDED: ArrowUturnLeftIcon,
  VOID: NoSymbolIcon,
};

export function InvoiceStatusBadge({ status, totalMinor }: { status: InvoiceStatus; totalMinor?: number }) {
  const noCharge = status === 'PAID' && totalMinor === 0;
  return (
    <Badge
      variant={noCharge ? 'neutral' : INVOICE_STATUS_VARIANT[status]}
      label={invoiceStatusLabel(status, totalMinor)}
      icon={<Icon icon={INVOICE_ICON[status]} size="xsm" />}
    />
  );
}

const STATE: Record<Exclude<TicketPaymentState, 'NONE'>, { variant: 'info' | 'success' | 'warning' | 'neutral'; icon: typeof CheckCircleIcon }> = {
  DEPOSIT: { variant: 'info', icon: BanknotesIcon },
  PAID: { variant: 'success', icon: CheckCircleIcon },
  BALANCE_DUE: { variant: 'warning', icon: ExclamationCircleIcon },
  REFUNDED: { variant: 'neutral', icon: ArrowUturnLeftIcon },
};

/** §0.3: nothing for NONE (lists show "—" via `emptyText`). */
export function PaymentStateBadge({
  state,
  depositMinor,
  balanceDueMinor,
  emptyText,
}: {
  state: TicketPaymentState;
  depositMinor?: number | null;
  balanceDueMinor?: number | null;
  emptyText?: string;
}) {
  const money = useMoney();
  const label = paymentStateLabel(state, { depositMinor, balanceDueMinor }, money);
  if (state === 'NONE' || !label) return emptyText ? <Text color="secondary">{emptyText}</Text> : null;
  const s = STATE[state];
  return <Badge variant={s.variant} label={label} icon={<Icon icon={s.icon} size="xsm" />} />;
}

export function WarrantyBadge({ status }: { status: WarrantyStatus }) {
  if (status === 'NONE') return null;
  const b = WARRANTY_BADGE[status];
  const icon = status === 'ACTIVE' ? ShieldCheckIcon : status === 'EXPIRED' ? ShieldExclamationIcon : ArrowUturnLeftIcon;
  return <Badge variant={b.variant} label={b.label} icon={<Icon icon={icon} size="xsm" />} />;
}

export function WarrantyText({
  status,
  endsOn,
  daysLeft,
  basedOnCollection,
  short,
}: {
  status: WarrantyStatus;
  endsOn: string | null;
  daysLeft: number | null;
  basedOnCollection?: boolean;
  short?: boolean;
}) {
  const { shop } = useSession();
  return (
    <VStack gap={0.5}>
      <Text type={short ? 'supporting' : 'body'} color={short ? 'secondary' : undefined}>
        {warrantyText({ status, endsOn, daysLeft }, shop.locale, short)}
      </Text>
      {basedOnCollection ? (
        <Text type="supporting" color="secondary">
          based on collection date
        </Text>
      ) : null}
    </VStack>
  );
}

/** `StatusDot` + "Open since 09:02 · Sara" / warning "Open since yesterday 09:02" + InfoTip / "Closed". */
export function SessionStatus({ session }: { session: Pick<RegisterSessionRef, 'openedAt' | 'openedByName' | 'isStale'> | null }) {
  const { shop } = useSession();
  const text = sessionStatusText(session, shop);
  return (
    <HStack gap={1.5} vAlign="center">
      <StatusDot variant={!session ? 'neutral' : session.isStale ? 'warning' : 'success'} label={session ? (session.isStale ? 'Open a long time' : 'Open') : 'Closed'} />
      <Text>{text}</Text>
      {session?.isStale ? <InfoTip label="Why is this a warning?" content="Registers aren't closed automatically. Close it to print the Z-report." /> : null}
    </HStack>
  );
}

/** "Change $20.00" in display type, announced once (§6.7). */
export function ChangeDue({ amountMinor, label = 'Change' }: { amountMinor: number; label?: string }) {
  const money = useMoney();
  if (amountMinor <= 0) return null;
  return (
    <VStack gap={0.5}>
      <Text type="display-2" weight="bold" hasTabularNumbers aria-hidden>
        {`${label} ${money(amountMinor)}`}
      </Text>
      <VisuallyHidden>
        <Text role="status" aria-live="assertive">{`${label} ${money(amountMinor)}`}</Text>
      </VisuallyHidden>
    </VStack>
  );
}
