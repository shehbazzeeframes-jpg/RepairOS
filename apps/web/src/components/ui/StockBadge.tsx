import { Badge } from '@astryxdesign/core/Badge';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import {
  ArchiveBoxIcon,
  ArrowTrendingDownIcon,
  CheckCircleIcon,
  ClockIcon,
  ExclamationTriangleIcon,
  InboxArrowDownIcon,
  PaperAirplaneIcon,
  PencilSquareIcon,
  TruckIcon,
  XCircleIcon,
  XMarkIcon,
} from '@heroicons/react/16/solid';
import type { CurrencyCode, PurchaseOrderStatus, StockStatus } from '@repairos/contracts';
import type { ComponentType, SVGProps } from 'react';
import { formatMoney } from '@/lib/format';
import { PO_STATUS_VARIANT, onHandText, poStatusLabel, stockBadge, type StockBadgeKind } from '@/lib/stock-display';

type Svg = ComponentType<SVGProps<SVGSVGElement>>;

const STOCK_ICON: Record<StockBadgeKind, Svg | null> = {
  low: ArrowTrendingDownIcon,
  out: XCircleIcon,
  negative: ExclamationTriangleIcon,
  untracked: null,
};

/** Stock status badge (spec §0.3): icon and text, never colour only. Nothing for In stock (D3). */
export function StockBadge({ status, id }: { status: StockStatus; id?: string }) {
  const b = stockBadge(status);
  if (!b) return null;
  const icon = STOCK_ICON[b.kind];
  return (
    <Badge id={id} variant={b.variant} label={b.label} icon={icon ? <Icon icon={icon} size="xsm" /> : undefined} />
  );
}

export function CoveredBadge({ poNumber }: { poNumber: string }) {
  return <Badge variant="info" label={`Covered by ${poNumber}`} icon={<Icon icon={TruckIcon} size="xsm" />} />;
}

export function ArchivedBadge() {
  return <Badge label="Archived" icon={<Icon icon={ArchiveBoxIcon} size="xsm" />} />;
}

/** "3" / "0" / "−1" with tabular figures; "—" when untracked. */
export function OnHandText({
  onHand,
  type = 'body',
  describedBy,
}: {
  onHand: number | null | undefined;
  type?: 'body' | 'large';
  describedBy?: string;
}) {
  return (
    <Text type={type} hasTabularNumbers weight={type === 'large' ? 'semibold' : 'medium'} aria-describedby={describedBy}>
      {onHandText(onHand)}
    </Text>
  );
}

/** On hand + badge (+ covered) in one cell. */
export function StockCell({
  onHand,
  status,
  coveredByPoNumber,
}: {
  onHand: number | null;
  status: StockStatus;
  coveredByPoNumber?: string | null;
}) {
  return (
    <HStack gap={2} vAlign="center" hAlign="end" wrap="wrap">
      <OnHandText onHand={onHand} />
      <StockBadge status={status} />
      {coveredByPoNumber ? <CoveredBadge poNumber={coveredByPoNumber} /> : null}
    </HStack>
  );
}

const PO_ICON: Record<PurchaseOrderStatus, Svg> = {
  DRAFT: PencilSquareIcon,
  ORDERED: PaperAirplaneIcon,
  PARTIALLY_RECEIVED: InboxArrowDownIcon,
  RECEIVED: CheckCircleIcon,
  CANCELLED: XMarkIcon,
};

/** PO status badge (spec §0.3). */
export function PoStatusBadge({ status, closedShort }: { status: PurchaseOrderStatus; closedShort?: boolean }) {
  return (
    <HStack gap={1} vAlign="center">
      <Badge variant={PO_STATUS_VARIANT[status]} label={poStatusLabel(status)} icon={<Icon icon={PO_ICON[status]} size="xsm" />} />
      {status === 'RECEIVED' && closedShort ? (
        <Text type="supporting" color="secondary">
          Closed short
        </Text>
      ) : null}
    </HStack>
  );
}

export function OverdueText() {
  return (
    <HStack gap={1} vAlign="center">
      <Icon icon={ClockIcon} size="xsm" color="warning" />
      <Text type="supporting" color="secondary">
        Overdue
      </Text>
    </HStack>
  );
}

/**
 * Cost amount (spec §0.1): renders only when the cost field is **present** in the DTO (stripping is server-side,
 * C18). `undefined` renders nothing; `null` renders the "unknown" text.
 */
export function CostText({
  amountMinor,
  currency,
  locale,
  unknownText = 'Unknown',
  suffix,
  type = 'body',
}: {
  amountMinor: number | null | undefined;
  currency: CurrencyCode;
  locale: string;
  unknownText?: string;
  suffix?: string;
  type?: 'body' | 'supporting';
}) {
  if (amountMinor === undefined) return null;
  if (amountMinor === null)
    return (
      <Text type={type} color="secondary">
        {unknownText}
      </Text>
    );
  const text = formatMoney(Math.round(amountMinor), { currency, locale });
  return (
    <Text type={type} hasTabularNumbers color={type === 'supporting' ? 'secondary' : undefined}>
      {suffix ? `${text} ${suffix}` : text}
    </Text>
  );
}
