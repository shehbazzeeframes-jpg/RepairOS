'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { FormLayout } from '@astryxdesign/core/FormLayout';
import { HStack } from '@astryxdesign/core/HStack';
import { Link } from '@astryxdesign/core/Link';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { zodResolver } from '@hookform/resolvers/zod';
import {
  PILOT_CODE_PATTERN,
  SITE_ERROR_CODES,
  normalizePilotCode,
  type PilotCodeCheckResponse,
} from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { AuthLayout } from '@/components/AuthLayout';
import { FormTextInput } from '@/components/form';
import { FullPageLoader } from '@/components/FullPageLoader';
import { supportEmail } from '@/components/help/ContactSupport';
import { authClient, authErrorMessage } from '@/lib/auth-client';
import { PASSWORD_MIN, SignUpForm } from '@/lib/auth-schemas';
import { useInviteContext } from '@/lib/invite-context';
import { meQueryKey } from '@/lib/me';
import { useSessionGate } from '@/lib/session-gate';
import {
  checkPilotCode,
  codeProblemOf,
  useSignupConfig,
  welcomeDescription,
  type CodeProblem,
} from '@/lib/signup';

interface CheckedCode {
  code: string;
  terms: PilotCodeCheckResponse;
}

const PASSWORD_DESCRIPTION = `At least ${PASSWORD_MIN} characters. Avoid common passwords and your shop name.`;

function focusCodeField() {
  window.setTimeout(() => {
    const input = document.querySelector<HTMLInputElement>('input[name="pilotCode"]');
    input?.focus();
    input?.select();
  }, 0);
}

function focusWelcome() {
  window.setTimeout(() => document.getElementById('pilot-welcome')?.focus(), 0);
}

/**
 * `/sign-up` (PB1, spec §3.1). Code mode: step 1 checks the pilot code, step 2 is the Sprint 1 form on the same card,
 * and the code travels with the sign-up (`pilotCode`). Open mode: the form only; a `?code=` link works as a promo
 * code. Invited users skip all of it (PB1.4).
 */
function SignUp() {
  const invite = useInviteContext();
  useSessionGate('guest', { invite: invite.token });
  const params = useSearchParams();
  const linkCode = normalizePilotCode(params.get('code') ?? '');
  const isInvite = Boolean(invite.token);
  const config = useSignupConfig(!isInvite);
  const mode = isInvite ? 'open' : config.isError ? 'open' : (config.data?.mode ?? null);
  const earlyAccess = !isInvite && config.data?.earlyAccess === true;
  const support = config.data?.supportEmail ?? supportEmail();

  const [codeInput, setCodeInput] = useState(linkCode);
  const [checked, setChecked] = useState<CheckedCode | null>(null);
  const [problem, setProblem] = useState<CodeProblem | null>(null);
  const [rateLocked, setRateLocked] = useState(false);
  const [promoInvalid, setPromoInvalid] = useState(false);
  const [forceCodeStep, setForceCodeStep] = useState(false);

  const check = useMutation({
    mutationFn: (code: string) => checkPilotCode({ code }),
    onSuccess: (terms, code) => {
      setProblem(null);
      setChecked({ code, terms });
      setForceCodeStep(false);
      focusWelcome();
    },
    onError: (err) => {
      const p = codeProblemOf(err);
      setProblem(p);
      if (p === 'rate') setRateLocked(true);
      focusCodeField();
    },
  });

  // `?code=` is checked once on load (one request): valid lands on step 2; in open mode it's a silent promo check.
  const autoChecked = useRef(false);
  useEffect(() => {
    if (autoChecked.current || isInvite || mode === null || !PILOT_CODE_PATTERN.test(linkCode))
      return;
    autoChecked.current = true;
    checkPilotCode({ code: linkCode }).then(
      (terms) => {
        setChecked({ code: linkCode, terms });
        if (mode === 'code') focusWelcome();
      },
      (err) => {
        if (mode === 'open') setPromoInvalid(codeProblemOf(err) === 'invalid');
        else {
          const p = codeProblemOf(err);
          setProblem(p);
          if (p === 'rate') setRateLocked(true);
        }
      },
    );
  }, [isInvite, mode, linkCode]);

  if (invite.isLoading || (!isInvite && config.isPending)) return <FullPageLoader />;
  const signInHref = invite.token ? `/sign-in?invite=${invite.token}` : '/sign-in';
  const footer = (
    <VStack gap={1} hAlign="center">
      {mode === 'code' && earlyAccess && !checked ? (
        <Text color="secondary">
          No code? <Link href="/early-access">Request early access</Link>
        </Text>
      ) : null}
      <Text color="secondary">
        Already have an account? <Link href={signInHref}>Sign in</Link>
      </Text>
    </VStack>
  );

  const onCodeStep = mode === 'code' && (!checked || forceCodeStep);
  if (onCodeStep) {
    const submitCode = () => {
      const code = normalizePilotCode(codeInput);
      if (!PILOT_CODE_PATTERN.test(code)) {
        setProblem('invalid');
        focusCodeField();
        return;
      }
      check.mutate(code);
    };
    const fieldError =
      problem === 'invalid'
        ? "This code isn't valid. Check the link or contact us."
        : problem === 'rate'
          ? 'Too many tries. Try again in an hour.'
          : undefined;
    return (
      <AuthLayout
        title="Create your account"
        subtitle="RepairOS is in a private pilot. Enter the code we sent you."
        footer={footer}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitCode();
          }}
          noValidate
          aria-label="Pilot code"
        >
          <FormLayout defaultOptionality="required">
            {problem === 'network' ? (
              <Banner
                status="error"
                title="Could not check the code"
                description="Check your connection and try again."
              />
            ) : null}
            <TextInput
              label="Pilot code"
              htmlName="pilotCode"
              value={codeInput}
              onChange={(v) => {
                setCodeInput(normalizePilotCode(v));
                if (problem === 'invalid') setProblem(null);
              }}
              autoComplete="off"
              autoCapitalize="characters"
              hasSpellCheck={false}
              hasAutoCorrect={false}
              placeholder="ABCD-1234"
              description="It's in the email or message we sent you."
              status={fieldError ? { type: 'error', message: fieldError } : undefined}
              statusVariant="detached"
              hasAutoFocus
            />
            {problem === 'invalid' && support ? (
              <Text type="supporting">
                <Link href={`mailto:${support}`}>Contact us</Link> if your code doesn&apos;t work.
              </Text>
            ) : null}
            <Button
              type="submit"
              label={check.isPending ? 'Checking…' : 'Continue'}
              variant="primary"
              size="lg"
              width="100%"
              isLoading={check.isPending}
              isDisabled={rateLocked}
            />
          </FormLayout>
        </form>
      </AuthLayout>
    );
  }

  return (
    <AccountStep
      invite={invite}
      checked={mode === 'code' || !promoInvalid ? checked : null}
      promoInvalid={mode === 'open' && promoInvalid}
      isCodeMode={mode === 'code'}
      footer={footer}
      onChangeCode={() => {
        setForceCodeStep(true);
        focusCodeField();
      }}
      onCodeRejected={() => {
        setProblem('invalid');
        setChecked(null);
        setForceCodeStep(true);
        focusCodeField();
      }}
    />
  );
}

function AccountStep({
  invite,
  checked,
  promoInvalid,
  isCodeMode,
  footer,
  onChangeCode,
  onCodeRejected,
}: {
  invite: ReturnType<typeof useInviteContext>;
  checked: CheckedCode | null;
  promoInvalid: boolean;
  isCodeMode: boolean;
  footer: React.ReactNode;
  onChangeCode: () => void;
  onCodeRejected: () => void;
}) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [apiError, setApiError] = useState<string | null>(null);
  const {
    control,
    handleSubmit,
    setValue,
    setError,
    formState: { isSubmitting },
  } = useForm<SignUpForm>({
    resolver: zodResolver(SignUpForm),
    defaultValues: { name: '', email: '', password: '' },
  });
  const lockedEmail = invite.email;

  // The account must use the invited email, so it is prefilled and read-only.
  useEffect(() => {
    if (lockedEmail) setValue('email', lockedEmail);
  }, [lockedEmail, setValue]);

  const onSubmit = handleSubmit(async (values) => {
    setApiError(null);
    const body = {
      name: values.name,
      email: lockedEmail ?? values.email,
      password: values.password,
      // Contract ask 4: the checked code travels with the Better Auth sign-up body.
      ...(checked && !invite.token ? { pilotCode: checked.code } : {}),
      // A pending invite for the same email stands in for a pilot code (SIGNUP_MODE=code).
      ...(invite.token ? { inviteToken: invite.token } : {}),
    };
    const { error } = await authClient.signUp.email(
      body as Parameters<typeof authClient.signUp.email>[0],
    );
    if (error) {
      if (error.code === SITE_ERROR_CODES.pilotCodeInvalid) {
        onCodeRejected();
        return;
      }
      if (error.code === 'PASSWORD_TOO_WEAK') {
        setError('password', { message: 'Choose a less common password.' }, { shouldFocus: true });
        return;
      }
      setApiError(authErrorMessage(error));
      return;
    }
    // SEC-06: sign-up never signs in (the answer is the same for a new and an existing email), so sign in now.
    const signIn = await authClient.signIn.email({ email: body.email, password: body.password });
    if (signIn.error) {
      setApiError(
        "We couldn't sign you in. If you already have an account with this email, sign in or reset your password.",
      );
      return;
    }
    queryClient.removeQueries({ queryKey: ['shop'] });
    await queryClient.invalidateQueries({ queryKey: meQueryKey });
    router.replace(invite.returnTo ?? '/onboarding');
  });

  const subtitle = invite.shopName
    ? `Joining ${invite.shopName}. Create your account to accept the invite.`
    : checked || isCodeMode
      ? undefined
      : 'Start your 14-day free trial. No card needed.';

  return (
    <AuthLayout title="Create your account" subtitle={subtitle} footer={footer}>
      <form onSubmit={onSubmit} noValidate aria-label="Create your account">
        <FormLayout defaultOptionality="required">
          {checked ? (
            <VStack gap={2}>
              <VStack id="pilot-welcome" tabIndex={-1} aria-live="polite">
                <Banner
                  status="success"
                  title="Welcome to the RepairOS pilot"
                  description={welcomeDescription(checked.terms)}
                />
              </VStack>
              {isCodeMode ? (
                <HStack gap={1} vAlign="center">
                  <Text type="supporting">{`Code ${checked.code} ·`}</Text>
                  <Button
                    label="Change"
                    variant="ghost"
                    size="sm"
                    onClick={onChangeCode}
                    aria-label={`Change code ${checked.code}`}
                  />
                </HStack>
              ) : null}
            </VStack>
          ) : null}
          {promoInvalid ? (
            <Banner
              status="warning"
              title="This code isn't valid, but you can still start a free trial."
              isDismissable
              dismissLabel="Dismiss"
            />
          ) : null}
          {apiError ? (
            <Banner status="error" title="Could not create your account" description={apiError} />
          ) : null}
          <FormTextInput
            control={control}
            name="name"
            label="Your name"
            autoComplete="name"
            placeholder="Alex Morgan"
            hasAutoFocus={!checked}
          />
          <FormTextInput
            control={control}
            name="email"
            label="Work email"
            type="email"
            autoComplete="email"
            placeholder="you@yourshop.com"
            isReadOnly={lockedEmail !== null}
            description={lockedEmail ? 'The invite is for this email.' : undefined}
          />
          <FormTextInput
            control={control}
            name="password"
            label="Password"
            type="password"
            autoComplete="new-password"
            description={PASSWORD_DESCRIPTION}
          />
          <Button
            type="submit"
            label={isSubmitting ? 'Creating account…' : 'Create account'}
            variant="primary"
            size="lg"
            width="100%"
            isLoading={isSubmitting}
          />
          <Text type="supporting" justify="center">
            By creating an account you agree to the{' '}
            <Link href="/legal/terms" target="_blank">
              Terms of Service
            </Link>{' '}
            and{' '}
            <Link href="/legal/privacy" target="_blank">
              Privacy policy
            </Link>
            .
          </Text>
        </FormLayout>
      </form>
    </AuthLayout>
  );
}

export default function SignUpPage() {
  return (
    <Suspense fallback={<FullPageLoader />}>
      <SignUp />
    </Suspense>
  );
}
