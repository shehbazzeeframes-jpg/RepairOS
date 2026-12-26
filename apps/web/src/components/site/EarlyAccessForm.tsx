'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Field } from '@astryxdesign/core/Field';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { SegmentedControl, SegmentedControlItem } from '@astryxdesign/core/SegmentedControl';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { zodResolver } from '@hookform/resolvers/zod';
import { CheckCircleIcon } from '@heroicons/react/24/outline';
import {
  EARLY_ACCESS_COUNTRY_LABELS,
  EARLY_ACCESS_STAFF_LABELS,
  EarlyAccessCountry,
  EarlyAccessRequestInput,
  EarlyAccessStaffCount,
  SITE_REGION_TO_PRICE_REGION,
} from '@repairos/contracts';
import { useEffect, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { AuthLayout } from '@/components/AuthLayout';
import { FormSelector, FormTextInput, applyApiIssues, errorStatus } from '@/components/form';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { useSiteSession } from '@/lib/site-session';

const COUNTRY_OPTIONS = EarlyAccessCountry.options.map((c) => ({
  value: c,
  label: EARLY_ACCESS_COUNTRY_LABELS[c],
}));
const FIELDS = ['name', 'shopName', 'email', 'country', 'currentTool', 'staffCount'] as const;

type FormValues = z.input<typeof EarlyAccessRequestInput>;

/** Early access `/early-access` (PB1.6, G29, spec §3.2): no account, a honeypot instead of a captcha (U29). */
export function EarlyAccessForm() {
  const { region, config } = useSiteSession();
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<'rate' | 'failed' | null>(null);
  const {
    control,
    handleSubmit,
    setError: setFieldError,
    formState,
  } = useForm<FormValues, unknown, EarlyAccessRequestInput>({
    resolver: zodResolver(EarlyAccessRequestInput),
    defaultValues: {
      name: '',
      shopName: '',
      email: '',
      country: SITE_REGION_TO_PRICE_REGION[region],
      currentTool: '',
      website: '',
    },
  });

  // Focus moves to the success heading (spec §3.2).
  useEffect(() => {
    if (!sent) return;
    const heading = document.getElementById('early-access-sent')?.querySelector<HTMLElement>('h2');
    heading?.setAttribute('tabindex', '-1');
    heading?.focus();
  }, [sent]);

  const onSubmit = handleSubmit(async (values) => {
    setError(null);
    try {
      await apiFetch('/api/early-access', z.unknown(), {
        method: 'POST',
        json: {
          ...values,
          currentTool: values.currentTool || undefined,
          website: values.website || undefined,
        },
      });
      setSent(true);
    } catch (err) {
      if (isApiRequestError(err) && err.status === 429) setError('rate');
      else if (
        isApiRequestError(err) &&
        err.status === 400 &&
        applyApiIssues(err.body, FIELDS, setFieldError)
      )
        return;
      else setError('failed');
    }
  });

  const support = config.supportEmail;
  if (sent) {
    return (
      <AuthLayout title="Request early access" width={560}>
        <VStack id="early-access-sent">
          <EmptyState
            headingLevel={2}
            icon={<Icon icon={CheckCircleIcon} size="lg" color="success" />}
            title="Thanks, we'll be in touch."
            description="We read every request. If you have a pilot code already, you can sign up now."
            actions={<Button label="Back to home" variant="ghost" href="/" />}
          />
        </VStack>
      </AuthLayout>
    );
  }
  return (
    <AuthLayout
      title="Request early access"
      subtitle="We're onboarding a small group of repair shops first. Tell us about yours and we'll be in touch."
      width={560}
      footer={
        <Text color="secondary">
          Have a pilot code? <Link href="/sign-up">Sign up</Link>
        </Text>
      }
    >
      <form onSubmit={onSubmit} noValidate aria-label="Request early access">
        <FormLayout defaultOptionality="required">
          {error === 'rate' ? (
            <Banner
              status="warning"
              title="You've sent a few requests already. Try again in an hour."
            />
          ) : null}
          {error === 'failed' ? (
            <Banner
              status="error"
              title="Could not send your request"
              description={
                support ? `Try again, or email ${support}.` : 'Try again in a few minutes.'
              }
            />
          ) : null}
          <FormTextInput
            control={control}
            name="name"
            label="Your name"
            autoComplete="name"
            hasAutoFocus
          />
          <FormTextInput
            control={control}
            name="shopName"
            label="Shop name"
            autoComplete="organization"
          />
          <FormTextInput
            control={control}
            name="email"
            label="Email"
            type="email"
            autoComplete="email"
          />
          <FormSelector
            control={control}
            name="country"
            label="Country"
            options={COUNTRY_OPTIONS}
          />
          <FormTextInput
            control={control}
            name="currentTool"
            label="What do you use today?"
            placeholder="RepairDesk, a spreadsheet, paper…"
            isOptional
          />
          <Controller
            control={control}
            name="staffCount"
            render={({ field, fieldState }) => (
              <Field
                label="How many staff?"
                inputID="staff-count"
                isGroupLabel
                statusVariant="detached"
                status={
                  fieldState.error
                    ? { type: 'error', message: 'Choose how many staff you have' }
                    : undefined
                }
              >
                <SegmentedControl
                  id="staff-count"
                  label="How many staff?"
                  layout="fill"
                  value={field.value ?? ''}
                  onChange={field.onChange}
                >
                  {EarlyAccessStaffCount.options.map((c) => (
                    <SegmentedControlItem key={c} value={c} label={EARLY_ACCESS_STAFF_LABELS[c]} />
                  ))}
                </SegmentedControl>
              </Field>
            )}
          />
          <VStack aria-hidden="true" data-honeypot>
            <Controller
              control={control}
              name="website"
              render={({ field }) => (
                <TextInput
                  label="Leave this empty"
                  value={field.value ?? ''}
                  onChange={field.onChange}
                  htmlName="website"
                  autoComplete="off"
                  tabIndex={-1}
                  status={errorStatus(undefined)}
                />
              )}
            />
          </VStack>
          <Button
            type="submit"
            label={formState.isSubmitting ? 'Sending…' : 'Request access'}
            variant="primary"
            size="lg"
            width="100%"
            isLoading={formState.isSubmitting}
          />
          <Text type="supporting" color="secondary">
            We&apos;ll only use your email to contact you about RepairOS.{' '}
            <Link href="/legal/privacy">Privacy policy</Link>
          </Text>
        </FormLayout>
      </form>
    </AuthLayout>
  );
}
