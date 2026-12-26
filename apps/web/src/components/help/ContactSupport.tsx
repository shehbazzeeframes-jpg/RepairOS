'use client';

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Code } from '@astryxdesign/core/Code';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { useHotkeys } from '@astryxdesign/core/hooks';
import { Icon } from '@astryxdesign/core/Icon';
import { List, ListItem } from '@astryxdesign/core/List';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { Text } from '@astryxdesign/core/Text';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { VStack } from '@astryxdesign/core/VStack';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  ROLE_LABELS,
  SUPPORT_MESSAGE_MAX,
  SUPPORT_REQUESTS_PATH,
  SUPPORT_TOPIC_LABELS,
  SupportRequestInput,
  SupportTopic,
} from '@repairos/contracts';
import { useMutation } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { z } from 'zod';
import { DialogFooter } from '@/components/inventory/fields';
import { FormSelector, FormTextArea } from '@/components/form';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { useBilling } from '@/lib/billing';
import { countryLabel } from '@/lib/markets';
import { useOnline } from '@/lib/online';
import { useSession } from '@/lib/shop-context';
import {
  appVersion,
  billingLine,
  browserLabel,
  lastNotedErrorRequestId,
  pathOnly,
  retryAtLabel,
  supportContext,
} from '@/lib/support';
import { countLabel } from '@/lib/plural';

const TOPIC_OPTIONS = SupportTopic.options.map((t) => ({
  value: t,
  label: SUPPORT_TOPIC_LABELS[t],
}));
const PLACEHOLDERS: Partial<Record<SupportTopic, string>> = {
  BROKEN: 'What did you do, and what happened?',
  IDEA: 'What would help your shop?',
};
const FormSchema = SupportRequestInput.pick({ topic: true, message: true });
type FormValues = z.input<typeof FormSchema>;

/** The support address from the build (`NEXT_PUBLIC_SUPPORT_EMAIL`); null when unset. */
export function supportEmail(): string | null {
  return process.env.NEXT_PUBLIC_SUPPORT_EMAIL || null;
}

export interface ContactSupportDialogProps {
  isOpen: boolean;
  onClose: () => void;
  defaultTopic?: SupportTopic;
  /** The page the user was on (defaults to the current path). Never includes the query string. */
  path?: string;
}

/**
 * Contact support (CS1, G22, spec §6): `Dialog purpose form width 560`. Any member, also in read-only shops (the API
 * allow-lists the route), so it uses only the offline rule, not `useCanWrite()`.
 */
export function ContactSupportDialog({
  isOpen,
  onClose,
  defaultTopic = 'QUESTION',
  path,
}: ContactSupportDialogProps) {
  if (!isOpen) return null;
  return <ContactSupportBody onClose={onClose} defaultTopic={defaultTopic} path={path} />;
}

function ContactSupportBody({
  onClose,
  defaultTopic,
  path,
}: {
  onClose: () => void;
  defaultTopic: SupportTopic;
  path?: string;
}) {
  const { me, shop } = useSession();
  const billing = useBilling();
  const online = useOnline();
  const pathname = usePathname();
  const email = supportEmail();
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const pagePath = pathOnly(path ?? pathname ?? '/');
  const { control, handleSubmit } = useForm<FormValues, unknown, z.output<typeof FormSchema>>({
    resolver: zodResolver(FormSchema),
    defaultValues: { topic: defaultTopic, message: '' },
  });
  const topic = useWatch({ control, name: 'topic' });
  const message = useWatch({ control, name: 'message' }) ?? '';

  const send = useMutation({
    mutationFn: (values: z.output<typeof FormSchema>) =>
      apiFetch(SUPPORT_REQUESTS_PATH, z.unknown(), {
        method: 'POST',
        json: {
          ...values,
          context: supportContext(pagePath, navigator.userAgent),
        } satisfies SupportRequestInput,
      }),
  });
  const sent = send.isSuccess;

  useEffect(() => {
    if (!sent) return;
    const heading = document.getElementById('support-sent')?.querySelector<HTMLElement>('h2');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus();
  }, [sent]);

  const submit = handleSubmit((values) => {
    if (online && !send.isPending) send.mutate(values);
  });
  useHotkeys([
    { keys: 'mod+enter', onPress: () => void submit(), isDisabled: sent, allowInInputs: true },
  ]);

  const requestClose = (open: boolean) => {
    if (open || send.isPending) return;
    if (!sent && message.trim().length > 0) setConfirmDiscard(true);
    else onClose();
  };

  const err = send.error;
  const rate = isApiRequestError(err) && err.status === 429;
  const retryAt = rate ? retryAtLabel(err.retryAfterSeconds, shop.locale) : null;
  const orEmail = email ? `, or email ${email}` : '';
  const nearLimit = message.length > SUPPORT_MESSAGE_MAX - 100;

  return (
    <Dialog isOpen onOpenChange={requestClose} purpose="form" width={560}>
      <DialogHeader title="Contact support" onOpenChange={requestClose} />
      {sent ? (
        <VStack gap={4} padding={6} id="support-sent">
          <EmptyState
            headingLevel={2}
            icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
            title="Thanks. We'll reply by email."
            description="We've emailed you a copy."
            actions={<Button label="Close" variant="primary" onClick={onClose} />}
          />
        </VStack>
      ) : (
        <form onSubmit={submit} noValidate aria-label="Contact support">
          <VStack gap={4} padding={6}>
            {rate ? (
              <Banner
                status="warning"
                title="You've sent 5 messages this hour"
                description={
                  retryAt
                    ? `Try again after ${retryAt}${orEmail}.`
                    : `Try again in a few minutes${orEmail}.`
                }
              />
            ) : err ? (
              <Banner
                status="error"
                title="Your message wasn't sent"
                description={
                  email ? `Try again, or email ${email}.` : 'Try again in a few minutes.'
                }
              />
            ) : null}
            <FormSelector
              control={control}
              name="topic"
              label="Topic"
              options={TOPIC_OPTIONS}
              isDisabled={send.isPending}
            />
            {topic === 'IMPORT_HELP' ? (
              <Banner status="info" title="Send us your export by email" collapsible={false}>
                <VStack gap={2}>
                  <List density="compact">
                    <ListItem label="Your customer list (CSV or Excel)" />
                    <ListItem label="The repairs in your shop now, if you want to bring them across" />
                    <ListItem label="Which system it came from (RepairDesk, RepairShopr, a spreadsheet…)" />
                  </List>
                  <Text>
                    Reply to our email with the files. Don&apos;t paste customer details into this
                    form. We convert the files to the RepairOS template, and you check and import
                    them yourself.
                  </Text>
                </VStack>
              </Banner>
            ) : null}
            <FormTextArea
              control={control}
              name="message"
              label="Message"
              rows={6}
              maxLength={SUPPORT_MESSAGE_MAX}
              placeholder={PLACEHOLDERS[topic as SupportTopic] ?? 'How can we help?'}
              isReadOnly={send.isPending}
              hasAutoFocus
            />
            {/* TextArea shows the count (maxLength); a polite announcement only near the limit (spec §6). */}
            <VisuallyHidden aria-live="polite">
              {nearLimit
                ? `${countLabel(SUPPORT_MESSAGE_MAX - message.length, 'character', 'en-US')} left`
                : ''}
            </VisuallyHidden>
            <Text>
              We&apos;ll reply to <Text weight="semibold">{me.user.email}</Text>.
            </Text>
            <Banner
              status="info"
              title="We'll include some details to help us"
              collapsible={{ defaultIsOpen: false }}
            >
              <MetadataList label={{ position: 'start', width: 120 }}>
                <MetadataListItem label="Shop">
                  <Text>
                    {shop.name} (id <Code>{shop.id}</Code>)
                  </Text>
                </MetadataListItem>
                <MetadataListItem label="Your role">
                  {me.role ? ROLE_LABELS[me.role] : 'None'}
                </MetadataListItem>
                <MetadataListItem label="Country">{countryLabel(shop.country)}</MetadataListItem>
                <MetadataListItem label="App version">
                  <Code>{appVersion()}</Code>
                </MetadataListItem>
                <MetadataListItem label="Page">
                  <Code>{pagePath}</Code>
                </MetadataListItem>
                <MetadataListItem label="Browser">
                  {browserLabel(typeof navigator === 'undefined' ? '' : navigator.userAgent)}
                </MetadataListItem>
                <MetadataListItem label="Billing">{billingLine(billing)}</MetadataListItem>
                <MetadataListItem label="Last error">
                  {lastNotedErrorRequestId() ? (
                    <Code>{`Request ID ${lastNotedErrorRequestId()}`}</Code>
                  ) : (
                    'None'
                  )}
                </MetadataListItem>
              </MetadataList>
            </Banner>
            <Text type="supporting" color="secondary">
              To send screenshots, reply to our email.
            </Text>
            <DialogFooter>
              <Button
                label="Cancel"
                variant="ghost"
                isDisabled={send.isPending}
                onClick={() => requestClose(false)}
              />
              <Button
                type="submit"
                label={send.isPending ? 'Sending…' : 'Send'}
                variant="primary"
                isLoading={send.isPending}
                isDisabled={!online}
                tooltip={online ? undefined : "You're offline"}
              />
            </DialogFooter>
          </VStack>
        </form>
      )}
      <AlertDialog
        isOpen={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard your message?"
        description="What you've written will be lost."
        actionLabel="Discard"
        cancelLabel="Keep writing"
        onAction={onClose}
      />
    </Dialog>
  );
}

/**
 * Opens Contact support while the URL has `?support=1` (U13: the help center's signed-in "Contact support" links to
 * `/?support=1`). `&topic=` picks the topic. Closing removes the params, so Back doesn't reopen it.
 */
export function SupportFromQuery() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const isOpen = params.get('support') === '1';
  const topic = SupportTopic.safeParse(params.get('topic'));
  const close = () => {
    const next = new URLSearchParams(params.toString());
    next.delete('support');
    next.delete('topic');
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  };
  return (
    <ContactSupportDialog
      isOpen={isOpen}
      defaultTopic={topic.success ? topic.data : 'QUESTION'}
      onClose={close}
    />
  );
}
