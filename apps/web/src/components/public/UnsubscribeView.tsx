'use client';

/* Email unsubscribe page /u/[token] (OP1.5): shows what it does; one button; idempotent. */

import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { Layout } from '@astryxdesign/core/Layout';
import { Spinner } from '@astryxdesign/core/Spinner';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon, LinkSlashIcon } from '@heroicons/react/24/outline';
import { PUBLIC_PATHS, UnsubscribeInfo } from '@repairos/contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api';
import { errorCode } from '@/lib/errors';
import { apiPath } from '@/lib/sprint3-queries';

export function UnsubscribeView({ token }: { token: string }) {
  const path = apiPath(PUBLIC_PATHS.unsubscribe, { token });
  const info = useQuery({ queryKey: ['public', 'unsubscribe', token], queryFn: () => apiFetch(path, UnsubscribeInfo), retry: false });
  const unsub = useMutation({ mutationFn: () => apiFetch(path, UnsubscribeInfo, { method: 'POST' }) });
  const done = unsub.data?.unsubscribed || info.data?.unsubscribed;
  return (
    <Layout height="auto" contentWidth={480}>
      <VStack padding={4} gap={5}>
        {info.isPending ? (
          <Spinner label="Loading" />
        ) : info.isError ? (
          <EmptyState
            headingLevel={1}
            icon={<Icon icon={LinkSlashIcon} size="lg" color="secondary" />}
            title={errorCode(info.error) === 'RATE_LIMITED' ? 'Too many requests' : 'This link is no longer valid'}
            description={errorCode(info.error) === 'RATE_LIMITED' ? 'Please wait a minute, then refresh this page.' : 'Ask the shop for help.'}
          />
        ) : done ? (
          <EmptyState
            headingLevel={1}
            icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
            title="You're unsubscribed"
            description={`${(unsub.data ?? info.data).shopName} won't email you repair updates any more. You can still call them about your repair.`}
          />
        ) : (
          <VStack gap={4}>
            <Heading level={1}>Stop repair emails?</Heading>
            <Text>{`You won't get repair update emails from ${info.data.shopName}. Texts and WhatsApp messages aren't affected.`}</Text>
            {unsub.isError ? <Text color="secondary">Couldn&apos;t unsubscribe. Check your connection and try again.</Text> : null}
            <Button label="Unsubscribe" variant="primary" size="lg" width="100%" isLoading={unsub.isPending} onClick={() => unsub.mutate()} />
          </VStack>
        )}
      </VStack>
    </Layout>
  );
}
