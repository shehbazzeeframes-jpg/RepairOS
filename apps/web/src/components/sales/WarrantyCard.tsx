'use client';

/*
 * Warranty touchpoints (spec sprint5 §12): the ticket's Warranty card (its covered lines and their status) and, on a
 * warranty ticket, the original ticket's covered lines with "Add as warranty repair" (adds a no-charge line, E37).
 * Also the check-in "Covered by T-1042" card (§15.3) and the customer Devices tab warranty cell (§15.2).
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Card } from '@astryxdesign/core/Card';
import { Collapsible } from '@astryxdesign/core/Collapsible';
import { List, ListItem } from '@astryxdesign/core/List';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { HStack } from '@astryxdesign/core/HStack';
import { Table, pixel, proportional } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import type { TicketDetail, WarrantyLine } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useMoney } from '@/components/quote/QuotePanel';
import { useCan } from '@/components/RequirePermission';
import { errorMessage, hasErrorCode } from '@/lib/errors';
import { qk } from '@/lib/queries';
import { addWarrantyItem } from '@/lib/sales-api';
import { useSession } from '@/lib/shop-context';
import { useDeviceWarranty } from '@/lib/sales-queries';
import { formatShortDate } from '@/lib/timezone';
import { qk3 } from '@/lib/sprint3-queries';
import { WarrantyBadge, WarrantyText } from './Badges';
import { WriteButton } from '@/components/billing/BillingBanner';

function lineKey(l: WarrantyLine): string {
  return l.invoiceLineId ?? l.ticketItemId ?? l.description;
}

function WarrantyTable({ lines, label, action }: { lines: WarrantyLine[]; label: string; action?: (l: WarrantyLine) => React.ReactNode }) {
  const money = useMoney();
  return (
    <Table
      aria-label={label}
      density="compact"
      idKey="key"
      data={lines.map((l) => ({ ...l, key: lineKey(l) }))}
      columns={[
        {
          key: 'item',
          header: 'Item',
          width: proportional(1),
          renderCell: (l) => (
            <VStack gap={0.5}>
              <Text>{l.description}</Text>
              <Text type="supporting" color="secondary">
                {[l.invoiceNumberDisplay, l.ticketNumberLabel, money(l.priceMinor)].filter(Boolean).join(' · ')}
              </Text>
            </VStack>
          ),
        },
        {
          key: 'status',
          header: 'Warranty',
          width: pixel(220),
          renderCell: (l) => (
            <VStack gap={0.5}>
              <WarrantyBadge status={l.status} />
              <WarrantyText status={l.status} endsOn={l.endsOn} daysLeft={l.daysLeft} short />
              {l.basedOnCollection ? (
                <Text type="supporting" color="secondary">
                  From the collection date
                </Text>
              ) : null}
            </VStack>
          ),
        },
        ...(action ? [{ key: 'action', header: '', width: pixel(200), renderCell: (l: WarrantyLine & { key: string }) => action(l) }] : []),
      ]}
    />
  );
}

export function WarrantyCard({ ticket }: { ticket: TicketDetail }) {
  const { shop } = useSession();
  const can = useCan();
  const toast = useToast();
  const client = useQueryClient();
  const own = ticket.warranty ?? [];
  const covered = ticket.warrantyOf?.coveredLines ?? [];
  const canAdd = can('tickets.edit') && ticket.status.category !== 'CLOSED' && !!ticket.quote;
  const add = useMutation({
    mutationFn: (l: WarrantyLine) =>
      addWarrantyItem(ticket.id, {
        itemsVersion: ticket.quote!.itemsVersion,
        ...(l.invoiceLineId ? { fromInvoiceLineId: l.invoiceLineId } : { fromTicketItemId: l.ticketItemId! }),
      }),
    onSuccess: (_r, l) => {
      void client.invalidateQueries({ queryKey: qk3.items(shop.id, ticket.id) });
      void client.invalidateQueries({ queryKey: qk.ticket(shop.id, ticket.id) });
      toast({ body: `${l.description} added at no charge` });
    },
  });
  if (!own.length && !covered.length) return null;
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="card-warranty">
        <Heading level={2} id="card-warranty">
          Warranty
        </Heading>
        {covered.length && ticket.warrantyOf ? (
          <VStack gap={2}>
            <Text>{`Covered on ${ticket.warrantyOf.numberLabel}`}</Text>
            <WarrantyTable
              lines={covered}
              label={`Warranty lines from ${ticket.warrantyOf.numberLabel}`}
              action={(l) =>
                canAdd && l.status !== 'REFUNDED' && (l.invoiceLineId || l.ticketItemId) ? (
                  <HStack>
                    <WriteButton
                      label="Add as warranty repair"
                      size="sm"
                      variant="secondary"
                      isLoading={add.isPending && add.variables === l}
                      isDisabled={l.status === 'EXPIRED' && !can('pos.discount')}
                      tooltip={l.status === 'EXPIRED' && !can('pos.discount') ? 'Warranty ended. A manager can add it at no charge.' : undefined}
                      onClick={() => add.mutate(l)}
                    />
                  </HStack>
                ) : null
              }
            />
            {add.isError ? (
              <Banner
                status="error"
                title={hasErrorCode(add.error, 'STALE_RECORD') ? 'The quote changed. Try again.' : errorMessage(add.error)}
              />
            ) : null}
          </VStack>
        ) : null}
        {own.length ? <WarrantyTable lines={own} label="Warranty on this ticket" /> : null}
      </VStack>
    </Card>
  );
}

function LineItems({ lines }: { lines: WarrantyLine[] }) {
  return (
    <List hasDividers density="compact" edge="flush">
      {lines.map((l) => (
        <ListItem
          key={lineKey(l)}
          label={[l.description, l.invoiceNumberDisplay ?? l.ticketNumberLabel].filter(Boolean).join(' · ')}
          description={<WarrantyText status={l.status} endsOn={l.endsOn} daysLeft={l.daysLeft} basedOnCollection={l.basedOnCollection} short />}
          endContent={<WarrantyBadge status={l.status} />}
        />
      ))}
    </List>
  );
}

/** §15.3: above the issues on a warranty check-in. Never blocks: ended warranty is a warning only. */
export function CoveredByCard({ numberLabel, lines }: { numberLabel: string; lines: WarrantyLine[] }) {
  const { shop } = useSession();
  const active = lines.some((l) => l.status === 'ACTIVE');
  const lastEnd = lines.map((l) => l.endsOn).filter((d): d is string => !!d).sort().at(-1) ?? null;
  return (
    <Card variant="muted" padding={4}>
      <VStack gap={3} as="section" aria-labelledby="card-covered-by">
        <Heading level={2} id="card-covered-by">
          {`Covered by ${numberLabel}`}
        </Heading>
        {lines.length ? <LineItems lines={lines} /> : <Text color="secondary">No warranty on this ticket&apos;s work.</Text>}
        {!active ? (
          <Banner
            status="warning"
            title={lastEnd ? `Warranty ended ${formatShortDate(`${lastEnd}T12:00:00Z`, shop)}. You can still create it.` : 'No warranty on this work. You can still create it.'}
          />
        ) : null}
      </VStack>
    </Card>
  );
}

/** §15.2: the device's covered work on the customer Devices tab; expired lines fold into a Collapsible. */
export function DeviceWarranty({ deviceId }: { deviceId: string }) {
  const q = useDeviceWarranty(deviceId);
  if (q.isPending) return <Skeleton height={16} />;
  const items = q.data?.items ?? [];
  if (!items.length) return <Text color="secondary">—</Text>;
  const current = items.filter((l) => l.status === 'ACTIVE');
  const earlier = items.filter((l) => l.status !== 'ACTIVE');
  return (
    <VStack gap={1}>
      {current.length ? <LineItems lines={current} /> : null}
      {earlier.length ? (
        <Collapsible defaultIsOpen={false} trigger={<Text type="supporting">{`${earlier.length} earlier ${earlier.length === 1 ? 'repair' : 'repairs'} out of warranty`}</Text>}>
          <LineItems lines={earlier} />
        </Collapsible>
      ) : null}
    </VStack>
  );
}
