'use client';

/*
 * Dashboard cards (spec sprint3 §11.8): "Updates to send" — click-to-chat / SMS-app tasks — with
 * Open WhatsApp / Open SMS and Dismiss; "Replies" count; the SMS allowance banner for O/M.
 */

import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { List, ListItem } from '@astryxdesign/core/List';
import { Heading, Text } from '@astryxdesign/core/Text';
import { Timestamp } from '@astryxdesign/core/Timestamp';
import { VStack } from '@astryxdesign/core/VStack';
import { useCan } from '@/components/RequirePermission';
import { UsageBanner } from '@/components/settings/NotificationsSettingsPage';
import { useSession } from '@/lib/shop-context';
import { useSmsUsage, useToSend } from '@/lib/sprint3-queries';
import { todayInZone } from '@/lib/timezone';
import { useMessageActions } from './MessageTimelineItem';

export function ToSendCard() {
  const can = useCan();
  const q = useToSend(can('tickets.view'));
  const { act, openManual } = useMessageActions(null);
  const items = q.data?.items ?? [];
  const canAct = can('tickets.edit');
  if (!q.data || (items.length === 0 && q.data.repliesCount === 0)) return null;
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby="to-send-title">
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <Heading level={2} id="to-send-title">
            {`Updates to send (${items.length})`}
          </Heading>
          {q.data.repliesCount > 0 ? (
            <Link href="/tickets?view=open">{`Replies (${q.data.repliesCount})`}</Link>
          ) : null}
        </HStack>
        {items.length === 0 ? (
          <Text color="secondary">Nothing waiting to be sent.</Text>
        ) : (
          <List hasDividers aria-label="Updates to send">
            {items.map(({ message: m, ticket, customerDisplayName }) => (
              <ListItem
                key={m.id}
                label={
                  <HStack gap={2} vAlign="center" wrap="wrap">
                    <Text weight="medium">{customerDisplayName.split(' ')[0]}</Text>
                    <Link href={`/tickets/${ticket.id}`}>{ticket.numberLabel}</Link>
                  </HStack>
                }
                description={
                  <HStack gap={2} vAlign="center" wrap="wrap">
                    <Text type="supporting" color="secondary">
                      {m.templateName ?? 'Custom message'}
                    </Text>
                    <Timestamp value={m.createdAt} format="relative" />
                  </HStack>
                }
                endContent={
                  canAct ? (
                    <HStack gap={2}>
                      {m.manualSendUrl ? (
                        <Button
                          label={m.channel === 'SMS' ? 'Open SMS' : 'Open WhatsApp'}
                          size="sm"
                          variant="primary"
                          onClick={() => openManual(m)}
                        />
                      ) : null}
                      <Button label="Dismiss" size="sm" variant="ghost" onClick={() => act.mutate({ id: m.id, action: 'dismiss' })} />
                    </HStack>
                  ) : undefined
                }
              />
            ))}
          </List>
        )}
      </VStack>
    </Card>
  );
}

/** O/M: "You've used 80%…" / "SMS allowance used up…" on the dashboard. */
export function DashboardUsageBanner() {
  const { shop } = useSession();
  const can = useCan();
  const usage = useSmsUsage(todayInZone(shop.timezone).slice(0, 7), can('notifications.manage') && shop.country !== 'PK');
  return usage.data ? <UsageBanner u={usage.data} /> : null;
}
