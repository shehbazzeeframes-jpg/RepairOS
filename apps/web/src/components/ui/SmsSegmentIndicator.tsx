import { Badge } from '@astryxdesign/core/Badge';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { VStack } from '@astryxdesign/core/VStack';
import { ExclamationTriangleIcon } from '@heroicons/react/24/outline';

export type SmsEncoding = 'GSM7' | 'UCS2';

/** TM1.5: a warning above 2 segments; a template above 4 can't be saved. */
export const SMS_WARN_ABOVE_SEGMENTS = 2;
export const SMS_MAX_SEGMENTS = 4;

export interface SmsSegmentIndicatorProps {
  /** From the contracts' `countSmsSegments()` on the rendered text (links included). */
  characters: number;
  segments: number;
  encoding: SmsEncoding;
  /** Characters that forced Unicode (smart quotes, emoji, Urdu), shown so they can be replaced. */
  unicodeCharacters?: readonly string[];
  maxSegments?: number;
  /** Where this counts against the allowance: manual sends show "uses 2 of your 300". */
  allowance?: { remaining: number; total: number } | null;
}

const ENCODING_LABEL: Record<SmsEncoding, string> = { GSM7: 'GSM-7', UCS2: 'Unicode' };
const PER_PART: Record<SmsEncoding, { single: number; multi: number }> = {
  GSM7: { single: 160, multi: 153 },
  UCS2: { single: 70, multi: 67 },
};

export function smsSegmentTone(segments: number, max = SMS_MAX_SEGMENTS) {
  if (segments > max) return 'error' as const;
  if (segments > SMS_WARN_ABOVE_SEGMENTS) return 'warning' as const;
  return 'neutral' as const;
}

/** "142 characters · 1 SMS · GSM-7" with the segment count as a Badge (a count). Counts come from props. */
export function SmsSegmentIndicator({
  characters,
  segments,
  encoding,
  unicodeCharacters = [],
  maxSegments = SMS_MAX_SEGMENTS,
  allowance,
}: SmsSegmentIndicatorProps) {
  const tone = smsSegmentTone(segments, maxSegments);
  const per = PER_PART[encoding];
  const rule = `${ENCODING_LABEL[encoding]}: ${per.single} characters in one SMS, ${per.multi} per part when longer.`;
  return (
    <VStack gap={1}>
      <HStack gap={2} vAlign="center" wrap="wrap">
        <Badge
          variant={tone}
          label={segments === 1 ? '1 SMS' : `${segments} SMS`}
          icon={tone === 'neutral' ? undefined : <Icon icon={ExclamationTriangleIcon} />}
        />
        <Tooltip content={rule}>
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {`${characters} characters · ${ENCODING_LABEL[encoding]}`}
          </Text>
        </Tooltip>
        {allowance ? (
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {`Uses ${segments} of ${allowance.remaining} left this month`}
          </Text>
        ) : null}
      </HStack>
      {tone === 'error' ? (
        <Text type="supporting">{`Too long: ${segments} parts. Keep SMS to ${maxSegments} parts or fewer.`}</Text>
      ) : tone === 'warning' ? (
        <Text type="supporting">{`Sent as ${segments} parts; each part counts towards your SMS allowance.`}</Text>
      ) : null}
      {encoding === 'UCS2' && unicodeCharacters.length > 0 ? (
        <Text type="supporting">
          {`These characters make it Unicode (70 per part): ${unicodeCharacters.map((c) => `“${c}”`).join(' ')}`}
        </Text>
      ) : null}
    </VStack>
  );
}
