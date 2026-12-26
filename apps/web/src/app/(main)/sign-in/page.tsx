'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { AuthLayout } from '@/components/AuthLayout';
import { AuthHelpLinks } from '@/components/site/AuthHelpLinks';
import { FormTextInput } from '@/components/form';
import { FullPageLoader } from '@/components/FullPageLoader';
import { OneTimeCodeField } from '@/components/security/SecurityParts';
import { formatClock, lockedUntil, securityErrorCopy, verifyBackupCode, verifyTotp } from '@/lib/account-security';
import { authClient, authErrorMessage } from '@/lib/auth-client';
import { SignInForm } from '@/lib/auth-schemas';
import { useInviteContext } from '@/lib/invite-context';
import { meQueryKey } from '@/lib/me';
import { safeNextPath } from '@/lib/redirects';
import { useSessionGate } from '@/lib/session-gate';
import { noteBackupCodeUsed } from '@/lib/sign-in-notes';

const SUPPORT_EMAIL = process.env.NEXT_PUBLIC_SUPPORT_EMAIL || '';

/**
 * Spec sprint7 §3.4 (U30): the 2FA step replaces the password form in the same card, so a back press never resends
 * the password. Auto-submits at 6 digits; "Trust this device" is unticked (G3).
 */
function TwoFactorStep({ onDone, onBack, onExpired }: { onDone: (usedBackup: boolean) => Promise<void>; onBack: () => void; onExpired: () => void }) {
  const [useBackup, setUseBackup] = useState(false);
  const [code, setCode] = useState('');
  const [trust, setTrust] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState<Date | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);

  const submit = async (value: string) => {
    if (busy || locked) return;
    if (!value) return setError(useBackup ? 'Enter a backup code.' : 'Enter the 6-digit code.');
    setBusy(true);
    setError(null);
    try {
      if (useBackup) await verifyBackupCode(value, trust);
      else await verifyTotp(value, trust);
      await onDone(useBackup);
    } catch (e) {
      const until = lockedUntil(e);
      if (until) setLocked(until);
      else if (e && typeof e === 'object' && 'status' in e && (e as { status: number }).status === 401) return onExpired();
      else setError(securityErrorCopy(e, useBackup ? 'backup' : 'totp'));
      setCode('');
      field.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      noValidate
      aria-label="Enter your code"
      onSubmit={(e) => {
        e.preventDefault();
        void submit(code);
      }}
    >
      <FormLayout>
        {locked ? <Banner status="warning" title="Too many wrong codes" description={`Two-step sign-in is locked for 15 minutes. Try again after ${formatClock(locked)}.`} /> : null}
        <OneTimeCodeField
          mode={useBackup ? 'backup' : 'totp'}
          inputRef={field}
          hasAutoFocus
          value={code}
          onChange={(v) => {
            setCode(v);
            setError(null);
          }}
          onComplete={(c) => void submit(c)}
          error={error}
          isDisabled={!!locked || busy}
        />
        <CheckboxInput
          label="Trust this device for 30 days"
          description="Don't tick this on a shared counter computer or tablet."
          value={trust}
          onChange={setTrust}
          isDisabled={!!locked}
        />
        <Button type="submit" label={busy ? 'Checking…' : 'Verify'} variant="primary" size="lg" width="100%" isLoading={busy} isDisabled={!!locked} />
        <HStack gap={2} hAlign="between" wrap="wrap">
          <Button
            label={useBackup ? 'Use your authenticator app' : 'Use a backup code instead'}
            variant="ghost"
            size="sm"
            isDisabled={!!locked}
            onClick={() => {
              setUseBackup(!useBackup);
              setCode('');
              setError(null);
              window.setTimeout(() => field.current?.focus(), 0);
            }}
          />
          <Button label="Back to sign in" variant="ghost" size="sm" onClick={onBack} />
        </HStack>
        <Text type="supporting" color="secondary">
          Lost your phone and backup codes?{' '}
          {SUPPORT_EMAIL ? <Link href={`mailto:${SUPPORT_EMAIL}`}>Contact support</Link> : 'Contact support from the help center.'}
        </Text>
      </FormLayout>
    </form>
  );
}

function SignIn() {
  const invite = useInviteContext();
  useSessionGate('guest', { invite: invite.token });
  const router = useRouter();
  const params = useSearchParams();
  const queryClient = useQueryClient();
  const [apiError, setApiError] = useState<string | null>(null);
  const [stage, setStage] = useState<'password' | 'code'>('password');
  const [expired, setExpired] = useState(false);
  const signedOut = params.get('signedOut') === '1';
  const verifyError = params.get('verifyError') === '1';
  const passwordReset = params.get('passwordReset') === '1';
  const next = safeNextPath(params.get('next'));
  const {
    control,
    handleSubmit,
    getValues,
    setValue,
    formState: { isSubmitting },
  } = useForm<SignInForm>({
    resolver: zodResolver(SignInForm),
    defaultValues: { email: '', password: '' },
  });

  // Prefill (editable) with the invited email once the preview loads.
  useEffect(() => {
    if (invite.email && !getValues('email')) setValue('email', invite.email);
  }, [invite.email, getValues, setValue]);

  const finish = async () => {
    queryClient.removeQueries({ queryKey: ['shop'] });
    await queryClient.invalidateQueries({ queryKey: meQueryKey });
    router.replace(invite.returnTo ?? next ?? '/');
  };

  const onSubmit = handleSubmit(async (values) => {
    setApiError(null);
    setExpired(false);
    const { data, error } = await authClient.signIn.email({
      email: values.email,
      password: values.password,
    });
    if (error) {
      setApiError(authErrorMessage(error));
      return;
    }
    if (data && typeof data === 'object' && 'twoFactorRedirect' in data && data.twoFactorRedirect) {
      setValue('password', '');
      setStage('code');
      return;
    }
    await finish();
  });

  const signUpHref = invite.token ? `/sign-up?invite=${invite.token}` : '/sign-up';

  if (stage === 'code') {
    return (
      <AuthLayout title="Enter your code" subtitle="Open your authenticator app and enter the 6-digit code for RepairOS.">
        <TwoFactorStep
          onDone={async (usedBackup) => {
            if (usedBackup) noteBackupCodeUsed();
            await finish();
          }}
          onBack={() => {
            void authClient.signOut().catch(() => undefined);
            setStage('password');
          }}
          onExpired={() => {
            setExpired(true);
            setStage('password');
          }}
        />
      </AuthLayout>
    );
  }

  return (
    <AuthLayout
      title="Sign in"
      subtitle={
        invite.shopName ? `Sign in to join ${invite.shopName}.` : 'Welcome back to your shop.'
      }
      footer={
        <VStack gap={3} hAlign="center">
          <Text color="secondary">
            New to RepairOS? <Link href={signUpHref}>Create an account</Link>
          </Text>
          <AuthHelpLinks />
        </VStack>
      }
    >
      <form onSubmit={onSubmit} noValidate aria-label="Sign in">
        <FormLayout defaultOptionality="required">
          {signedOut || expired ? <Banner status="info" title={expired ? 'Sign in again to continue.' : 'You were signed out.'} description={expired ? undefined : 'Sign in again to continue.'} /> : null}
          {passwordReset ? <Banner status="info" title="Password changed. You were signed out of other devices." /> : null}
          {verifyError ? <Banner status="warning" title="This verification link has expired" description="Sign in, then use Resend email on the banner to get a new link." /> : null}
          {apiError ? (
            <Banner status="error" title="Could not sign you in" description={apiError} />
          ) : null}
          <FormTextInput
            control={control}
            name="email"
            label="Email"
            type="email"
            autoComplete="email"
            placeholder="you@yourshop.com"
            hasAutoFocus
          />
          <FormTextInput
            control={control}
            name="password"
            label="Password"
            type="password"
            autoComplete="current-password"
          />
          <HStack hAlign="end">
            <Link href="/forgot-password" type="supporting">
              Forgot password?
            </Link>
          </HStack>
          <Button
            type="submit"
            label={isSubmitting ? 'Signing in…' : 'Sign in'}
            variant="primary"
            size="lg"
            width="100%"
            isLoading={isSubmitting}
          />
        </FormLayout>
      </form>
    </AuthLayout>
  );
}

export default function SignInPage() {
  return (
    <Suspense fallback={<FullPageLoader />}>
      <SignIn />
    </Suspense>
  );
}
