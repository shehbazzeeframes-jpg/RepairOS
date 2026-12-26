'use client';

/*
 * 2FA dialogs (spec sprint7 §9.3–9.5): enrolment (form-wizard-dialog: Password → Scan → Verify → Backup codes), new
 * backup codes and turning 2FA off. The codes step is `purpose="required"` with an "I've saved them" tick (U32).
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { CheckboxInput } from '@astryxdesign/core/CheckboxInput';
import { Code } from '@astryxdesign/core/Code';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Layout, LayoutContent, LayoutFooter, LayoutHeader } from '@astryxdesign/core/Layout';
import { Step, Stepper } from '@astryxdesign/core/Stepper';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { DocumentDuplicateIcon } from '@heroicons/react/24/outline';
import { zodResolver } from '@hookform/resolvers/zod';
import { ACCOUNT_SECURITY_COPY, TwoFactorBackupCodesInput } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { z } from 'zod';
import { FormTextInput } from '@/components/form';
import {
  disableTwoFactor,
  enableTwoFactor,
  formatClock,
  failureCode,
  groupKey,
  isCodeFieldError,
  lockedUntil,
  regenerateBackupCodes,
  securityErrorCopy,
  tooManyCopy,
  totpSecret,
  verifyTotp,
} from '@/lib/account-security';
import { isApiRequestError } from '@/lib/api';
import { meQueryKey } from '@/lib/me';
import { BackupCodesBlock, OneTimeCodeField, TotpQrCode } from './SecurityParts';

const STEPS = ['Password', 'Scan', 'Verify', 'Backup codes'] as const;

function Footer({ children }: { children: ReactNode }) {
  return (
    <LayoutFooter>
      <HStack gap={2} hAlign="end" wrap="wrap">
        {children}
      </HStack>
    </LayoutFooter>
  );
}

/** Step 4 of enrolment and the result of "Get new backup codes": can't be closed until the tick. */
function SavedCodes({ codes, email, title, onDone }: { codes: string[]; email: string; title: ReactNode; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  return (
    <>
      <LayoutContent>
        <VStack gap={4}>
          {title}
          <Text>
            Save these {codes.length} backup codes. Each works once if you can&apos;t use your phone. <Text weight="semibold">We won&apos;t show them again.</Text>
          </Text>
          <BackupCodesBlock codes={codes} email={email} />
          <CheckboxInput label="I've saved my backup codes" value={saved} onChange={setSaved} isRequired />
        </VStack>
      </LayoutContent>
      <Footer>
        <Button label="Done" variant="primary" isDisabled={!saved} tooltip={saved ? undefined : 'Tick the box once you\u2019ve saved the codes'} onClick={onDone} />
      </Footer>
    </>
  );
}

export function EnrolTwoFactorDialog({ email, onClose }: { email: string; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useToast();
  const [step, setStep] = useState(0);
  const [password, setPassword] = useState('');
  const [secret, setSecret] = useState<{ uri: string; codes: string[] } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [locked, setLocked] = useState<Date | null>(null);
  const [alreadyOn, setAlreadyOn] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // Focus the step's first field or heading on each step change (§9.3 accessibility).
    if (step === 1 || step === 3) headingRef.current?.focus();
    if (step === 2) codeRef.current?.focus();
  }, [step]);

  const enable = useMutation({
    mutationFn: () => enableTwoFactor(password),
    onSuccess: (r) => {
      setSecret({ uri: r.totpURI, codes: r.backupCodes });
      setPassword('');
      setError(null);
      setStep(1);
    },
    onError: (e) => {
      // Review B1: 409 while 2FA is already on (another tab or device turned it on). Show that, refresh the page.
      if (failureCode(e) === 'CONFLICT') {
        setPassword('');
        void qc.invalidateQueries({ queryKey: meQueryKey });
        return setAlreadyOn(true);
      }
      setError(securityErrorCopy(e, 'password'));
    },
  });
  const verify = useMutation({
    mutationFn: (c: string) => verifyTotp(c),
    onSuccess: () => {
      setError(null);
      setStep(3);
      void qc.invalidateQueries({ queryKey: meQueryKey });
    },
    onError: (e) => {
      const until = lockedUntil(e);
      if (until) setLocked(until);
      else setError("That code didn't work. Check the time on your phone is set automatically.");
      setCode('');
      codeRef.current?.focus();
    },
  });

  const required = step === 3;
  const close = (open: boolean) => {
    if (open || required) return;
    onClose();
  };
  const key = secret ? totpSecret(secret.uri) : null;

  return (
    <Dialog isOpen onOpenChange={close} purpose={required ? 'required' : 'form'} width={520}>
      <Layout
        height="fill"
        padding={4}
        header={
          <>
            {required ? (
              <DialogHeader title="Turn on two-step verification" hasDivider={false} />
            ) : (
              <DialogHeader title="Turn on two-step verification" onOpenChange={close} hasDivider={false} />
            )}
            <LayoutHeader hasDivider={false}>
              <Stepper activeStep={step} label="Setup steps" density="compact" horizontalOptions={{ minimumStepWidth: 96, collapsedVariant: 'withLabel' }}>
                {STEPS.map((label, i) => (
                  <Step key={label} step={i} label={label} />
                ))}
              </Stepper>
            </LayoutHeader>
          </>
        }
        content={
          step === 3 && secret ? (
            <SavedCodes
              codes={secret.codes}
              email={email}
              title={
                <VStack gap={3}>
                  <Heading level={2} ref={headingRef} tabIndex={-1}>
                    Save your backup codes
                  </Heading>
                  <Banner status="success" title="Two-step verification is on" />
                </VStack>
              }
              onDone={() => {
                showToast({ body: 'Two-step verification is on' });
                onClose();
              }}
            />
          ) : (
            <>
              <LayoutContent>
                {step === 0 && alreadyOn ? (
                  <Banner
                    status="info"
                    title="Two-step verification is already on"
                    description="It was turned on from another tab or device. To set it up again, turn it off first. You can get new backup codes at any time."
                  />
                ) : null}
                {step === 0 && !alreadyOn ? (
                  <form
                    id="enrol-password"
                    noValidate
                    aria-label="Confirm your password"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!password) return setError('Enter your password.');
                      enable.mutate();
                    }}
                  >
                    <VStack gap={3}>
                      <TextInput
                        type="password"
                        label="Your password"
                        autoComplete="current-password"
                        hasAutoFocus
                        value={password}
                        onChange={(v) => {
                          setPassword(v);
                          setError(null);
                        }}
                        status={error ? { type: 'error', message: error } : undefined}
                      />
                      <Text type="supporting" color="secondary">
                        To keep your account safe, confirm it&apos;s you.
                      </Text>
                    </VStack>
                  </form>
                ) : null}
                {step === 1 && secret ? (
                  <VStack gap={3}>
                    <Heading level={2} ref={headingRef} tabIndex={-1}>
                      Scan the QR code
                    </Heading>
                    <Text>Scan this QR code with your authenticator app.</Text>
                    <TotpQrCode uri={secret.uri} />
                    <Text type="supporting" color="secondary">
                      Can&apos;t scan it? Enter this key instead:
                    </Text>
                    {key ? (
                      <HStack gap={2} vAlign="center">
                        <Code>{groupKey(key)}</Code>
                        <IconButton
                          label="Copy setup key"
                          variant="ghost"
                          size="sm"
                          icon={<Icon icon={DocumentDuplicateIcon} size="sm" />}
                          onClick={() =>
                            void navigator.clipboard?.writeText(key).then(
                              () => showToast({ body: 'Copied' }),
                              () => showToast({ body: "Couldn't copy. Select the key and copy it.", type: 'error' }),
                            )
                          }
                        />
                      </HStack>
                    ) : null}
                    <Text type="supporting" color="secondary">
                      Account: RepairOS ({email}) · Time-based, 6 digits
                    </Text>
                  </VStack>
                ) : null}
                {step === 2 ? (
                  <VStack gap={3}>
                    {locked ? (
                      <Banner status="warning" title="Too many wrong codes" description={`Two-step sign-in is locked for 15 minutes. Try again after ${formatClock(locked)}.`} />
                    ) : null}
                    <OneTimeCodeField
                      mode="totp"
                      label="6-digit code from the app"
                      inputRef={codeRef}
                      value={code}
                      onChange={(v) => {
                        setCode(v);
                        setError(null);
                      }}
                      onComplete={(c) => !verify.isPending && verify.mutate(c)}
                      error={error}
                      isDisabled={!!locked}
                      description="The code changes every 30 seconds."
                    />
                  </VStack>
                ) : null}
              </LayoutContent>
              <Footer>
                {step === 0 ? (
                  <Button label={alreadyOn ? 'Done' : 'Cancel'} variant={alreadyOn ? 'primary' : 'ghost'} onClick={onClose} />
                ) : (
                  <Button label="Back" variant="ghost" onClick={() => setStep(step - 1 === 0 ? 1 : step - 1)} isDisabled={step === 1} />
                )}
                {step === 0 && !alreadyOn ? <Button label={enable.isPending ? 'Checking…' : 'Continue'} variant="primary" type="submit" form="enrol-password" isLoading={enable.isPending} /> : null}
                {step === 1 ? <Button label="Next" variant="primary" onClick={() => setStep(2)} /> : null}
                {step === 2 ? (
                  <Button
                    label={verify.isPending ? 'Checking…' : 'Verify'}
                    variant="primary"
                    isLoading={verify.isPending}
                    isDisabled={!!locked}
                    onClick={() => (code.length === 6 ? verify.mutate(code) : setError('Enter the 6-digit code.'))}
                  />
                ) : null}
              </Footer>
            </>
          )
        }
      />
    </Dialog>
  );
}

/** Review B1: the password and a current authenticator code (the shared contract; backup codes are refused). */
const NewCodesForm = TwoFactorBackupCodesInput.extend({ password: z.string().min(1, 'Enter your password.').max(128) });
type NewCodesValues = z.input<typeof NewCodesForm>;

export function NewBackupCodesDialog({ email, onClose }: { email: string; onClose: () => void }) {
  const qc = useQueryClient();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [locked, setLocked] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const { control, handleSubmit, setError, setValue, setFocus, clearErrors } = useForm<NewCodesValues, unknown, TwoFactorBackupCodesInput>({
    resolver: zodResolver(NewCodesForm),
    defaultValues: { password: '', code: '' },
  });
  const run = useMutation({
    mutationFn: (v: TwoFactorBackupCodesInput) => regenerateBackupCodes(v),
    onSuccess: (r) => {
      setCodes(r.backupCodes);
      void qc.invalidateQueries({ queryKey: meQueryKey });
    },
    onError: (e) => {
      // 5 wrong codes (here, on disable or at sign-in) lock two-step codes for 15 minutes: 429 with Retry-After.
      if (isApiRequestError(e) && e.status === 429) return setLocked(tooManyCopy(e, 'codes'));
      if (isCodeFieldError(e)) {
        setValue('code', '');
        setError('code', { message: "That code isn't right. Enter the current code from your app." });
        return setFocus('code');
      }
      const text = securityErrorCopy(e, 'password');
      if (text === ACCOUNT_SECURITY_COPY.INVALID_PASSWORD) {
        setError('password', { message: text });
        return setFocus('password');
      }
      setFormError(text);
    },
  });
  const submit = handleSubmit((v) => {
    setFormError(null);
    run.mutate(v);
  });
  const close = (open: boolean) => !open && !codes && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose={codes ? 'required' : 'form'} width={520}>
      <Layout
        height="fill"
        padding={4}
        header={codes ? <DialogHeader title="Get new backup codes" /> : <DialogHeader title="Get new backup codes" onOpenChange={close} />}
        content={
          codes ? (
            <SavedCodes codes={codes} email={email} title={<Banner status="success" title="New backup codes created" description="Your old codes no longer work." />} onDone={onClose} />
          ) : (
            <>
              <LayoutContent>
                <form id="new-codes" noValidate aria-label="Get new backup codes" onSubmit={(e) => void submit(e)}>
                  <VStack gap={3}>
                    <Text>Your old backup codes stop working as soon as you get new ones.</Text>
                    {locked ? <Banner status="warning" title={locked} /> : null}
                    {formError ? <Banner status="error" title={formError} /> : null}
                    <FormTextInput
                      control={control}
                      name="password"
                      type="password"
                      label="Your password"
                      autoComplete="current-password"
                      hasAutoFocus
                      onEnter={() => void submit()}
                    />
                    <Controller
                      control={control}
                      name="code"
                      render={({ field, fieldState }) => (
                        <OneTimeCodeField
                          mode="totp"
                          label="6-digit code from your authenticator app"
                          description="A backup code can't be used here."
                          inputRef={field.ref}
                          value={field.value}
                          onChange={(v) => {
                            field.onChange(v);
                            clearErrors('code');
                          }}
                          error={fieldState.error?.message ?? null}
                          isDisabled={!!locked}
                          onEnter={() => {
                            if (!locked) void submit();
                          }}
                        />
                      )}
                    />
                  </VStack>
                </form>
              </LayoutContent>
              <Footer>
                <Button label="Cancel" variant="ghost" onClick={onClose} />
                <Button label="Get new codes" variant="primary" type="submit" form="new-codes" isLoading={run.isPending} isDisabled={!!locked} />
              </Footer>
            </>
          )
        }
      />
    </Dialog>
  );
}

export function TurnOffTwoFactorDialog({ isOwner, onClose }: { isOwner: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useToast();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [useBackup, setUseBackup] = useState(false);
  const [error, setError] = useState<{ field: 'password' | 'code'; text: string } | null>(null);
  const [locked, setLocked] = useState<Date | null>(null);
  const run = useMutation({
    mutationFn: () => disableTwoFactor(password, code),
    onSuccess: () => {
      showToast({ body: 'Two-step verification is off' });
      void qc.invalidateQueries({ queryKey: meQueryKey });
      onClose();
    },
    onError: (e) => {
      const until = lockedUntil(e);
      if (until) return setLocked(until);
      const text = securityErrorCopy(e, useBackup ? 'backup' : 'totp');
      setError({ field: text === "That password isn't right." ? 'password' : 'code', text });
    },
  });
  const close = (open: boolean) => !open && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose="form" width={480}>
      <Layout
        height="fill"
        padding={4}
        header={<DialogHeader title="Turn off two-step verification?" onOpenChange={close} />}
        content={
          <>
            <LayoutContent>
              <form
                id="turn-off-2fa"
                noValidate
                aria-label="Turn off two-step verification"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!password) return setError({ field: 'password', text: 'Enter your password.' });
                  if (!code) return setError({ field: 'code', text: 'Enter a code.' });
                  run.mutate();
                }}
              >
                <VStack gap={3}>
                  <Text>Your account will be protected by your password only.</Text>
                  {isOwner ? <Banner status="warning" title="Owners can see billing, exports and every customer. We recommend keeping it on." /> : null}
                  {locked ? <Banner status="warning" title="Too many wrong codes" description={`Two-step sign-in is locked for 15 minutes. Try again after ${formatClock(locked)}.`} /> : null}
                  <TextInput
                    type="password"
                    label="Your password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(v) => {
                      setPassword(v);
                      setError(null);
                    }}
                    status={error?.field === 'password' ? { type: 'error', message: error.text } : undefined}
                  />
                  <OneTimeCodeField
                    mode={useBackup ? 'backup' : 'totp'}
                    value={code}
                    onChange={(v) => {
                      setCode(v);
                      setError(null);
                    }}
                    error={error?.field === 'code' ? error.text : null}
                    isDisabled={!!locked}
                  />
                  <HStack>
                    <Button
                      label={useBackup ? 'Use your authenticator app' : 'Use a backup code instead'}
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setUseBackup(!useBackup);
                        setCode('');
                        setError(null);
                      }}
                    />
                  </HStack>
                </VStack>
              </form>
            </LayoutContent>
            <Footer>
              <Button label="Keep it on" variant="secondary" onClick={onClose} />
              <Button label="Turn off" variant="destructive" type="submit" form="turn-off-2fa" isLoading={run.isPending} isDisabled={!!locked} />
            </Footer>
          </>
        }
      />
    </Dialog>
  );
}
