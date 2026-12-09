'use client';

/* Repair-update state per channel on the customer header (spec sprint3 §11.5, OP1/OP2). */

import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import { CheckIcon, ExclamationTriangleIcon } from '@heroicons/react/24/outline';
import type { CountryCode, CustomerDetail } from '@repairos/contracts';

export function optOutItems(
  c: Pick<CustomerDetail, 'serviceOptOutSms' | 'serviceOptOutEmail' | 'serviceOptOutWhatsapp' | 'email'>,
  country: CountryCode,
): { label: string; isOff: boolean }[] {
  const out: { label: string; isOff: boolean }[] = [];
  if (country !== 'PK') out.push({ label: `SMS updates: ${c.serviceOptOutSms ? 'Off – opted out' : 'On'}`, isOff: c.serviceOptOutSms });
  out.push({ label: `WhatsApp updates: ${c.serviceOptOutWhatsapp ? 'Off – opted out' : 'On'}`, isOff: c.serviceOptOutWhatsapp });
  if (c.email) out.push({ label: `Email updates: ${c.serviceOptOutEmail ? 'Off – unsubscribed' : 'On'}`, isOff: c.serviceOptOutEmail });
  return out;
}

export function OptOutState({ customer, country }: { customer: CustomerDetail; country: CountryCode }) {
  return (
    <HStack gap={3} wrap="wrap" aria-label="Repair updates" role="list">
      {optOutItems(customer, country).map((i) => (
        <HStack key={i.label} gap={1} vAlign="center" role="listitem">
          <Icon icon={i.isOff ? ExclamationTriangleIcon : CheckIcon} size="sm" color={i.isOff ? 'warning' : 'secondary'} />
          <Text type="supporting" color={i.isOff ? undefined : 'secondary'}>
            {i.label}
          </Text>
        </HStack>
      ))}
    </HStack>
  );
}
