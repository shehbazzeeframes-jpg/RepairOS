'use client';

/*
 * Profile → Security (spec sprint7 §9.1–9.9, U19): Two-step verification, Password and Sessions. Personal, not a shop
 * write: works in read-only shops (no WriteButton); offline disables the actions with the offline tooltip.
 */

import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Badge } from '@astryxdesign/core/Badge';
import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Link } from '@astryxdesign/core/Link';
import { MetadataList, MetadataListItem } from '@astryxdesign/core/MetadataList';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { Table, pixel, proportional, type TableColumn } from '@astryxdesign/core/Table';
import { Heading, Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Timestamp } from '@astryxdesign/core/Timestamp';
import { useToast } from '@/lib/toast';
import { VStack } from '@astryxdesign/core/VStack';
import { VisuallyHidden } from '@astryxdesign/core/VisuallyHidden';
import { useMediaQuery } from '@astryxdesign/core/hooks';
import { ComputerDesktopIcon, DevicePhoneMobileIcon, DeviceTabletIcon, ExclamationTriangleIcon, QuestionMarkCircleIcon } from '@heroicons/react/24/outline';
import { BACKUP_CODE_COUNT, PASSWORD_RULES_DESCRIPTION, type SessionListItem } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import { PageIntro, RowsSkeleton, LoadError } from '@/components/PageStates';
import {
  changePassword,
  failureCode,
  lowBackupCodes,
  revokeOtherSessions,
  revokeSession,
  securityErrorCopy,
  sessionName,
  sessionsQueryKey,
  sortSessions,
  tooManyCopy,
  useSessions,
} from '@/lib/account-security';
import { isApiRequestError } from '@/lib/api';
import { isOwner as isOwnerOf } from '@/lib/flags';
import { useOnline } from '@/lib/online';
import { useSession } from '@/lib/shop-context';
import { openSupport } from '@/lib/support';
import { NewBackupCodesDialog, EnrolTwoFactorDialog, TurnOffTwoFactorDialog } from './TwoFactorDialogs';
import { countLabel } from '@/lib/plural';

const SESSION_LIMIT = 50;

/** §1.1: `/profile` becomes two tabs (links). */
export function ProfileTabs() {
  const pathname = usePathname();
  const value = pathname.startsWith('/profile/security') ? 'security' : 'profile';
  return (
    <TabList value={value} onChange={() => undefined} hasDivider>
      <Tab value="profile" label="Profile" href="/profile" />
      <Tab value="security" label="Security" href="/profile/security" />
    </TabList>
  );
}

function SectionCard({ id, title, children, end }: { id: string; title: string; children: ReactNode; end?: ReactNode }) {
  return (
    <Card padding={5}>
      <VStack gap={4} as="section" aria-labelledby={id}>
        <HStack gap={3} hAlign="between" vAlign="center" wrap="wrap">
          <Heading level={2} id={id}>
            {title}
          </Heading>
          {end}
        </HStack>
        {children}
      </VStack>
    </Card>
  );
}

function TwoFactorSection() {
  const { me } = useSession();
  const online = useOnline();
  const params = useSearchParams();
  const router = useRouter();
  const enabled = me.user.twoFactorEnabled === true;
  const owner = isOwnerOf(me);
  const [dialog, setDialog] = useState<'enrol' | 'codes' | 'off' | null>(() => (params.get('enable') === '1' && !enabled ? 'enrol' : null));
  const left = me.user.backupCodesLeft ?? null;
  const offline = online ? undefined : "You're offline";

  // `?enable=1` (checklist, owner prompt, user menu) opens enrolment once, then leaves the URL clean.
  useEffect(() => {
    if (params.get('enable') === '1') router.replace('/profile/security', { scroll: false });
  }, [params, router]);

  return (
    <SectionCard id="sec-2fa" title="Two-step verification">
      {enabled ? (
        <VStack gap={3}>
          <HStack gap={2} vAlign="center">
            <StatusDot variant="success" label="On" />
            <Text weight="semibold">On</Text>
          </HStack>
          {lowBackupCodes(left) ? (
            <Banner
              status="warning"
              title={`Only ${countLabel(left ?? 0, 'backup code')} left`}
              description="Get new ones so you can still sign in if you lose your phone."
              endContent={<Button label="Get new backup codes" size="sm" variant="secondary" isDisabled={!online} tooltip={offline} onClick={() => setDialog('codes')} />}
            />
          ) : null}
          {left !== null ? (
            <MetadataList>
              <MetadataListItem label="Backup codes">{`${left} of ${BACKUP_CODE_COUNT} left`}</MetadataListItem>
            </MetadataList>
          ) : null}
          <HStack gap={2} wrap="wrap">
            <Button label="Get new backup codes" variant="secondary" isDisabled={!online} tooltip={offline} onClick={() => setDialog('codes')} />
            <Button label="Turn off" variant="ghost" isDisabled={!online} tooltip={offline} onClick={() => setDialog('off')} />
          </HStack>
          <Text type="supporting" color="secondary">
            Lost your phone? Use a backup code to sign in, then turn this off and on again with your new phone. No backup codes either?{' '}
            <Link href="#" onClick={(e) => { e.preventDefault(); openSupport({ topic: 'QUESTION' }); }}>
              Contact support
            </Link>
            .
          </Text>
        </VStack>
      ) : (
        <VStack gap={3}>
          <Text>Protect your account with a 6-digit code from an app on your phone, like Google Authenticator, Microsoft Authenticator or 1Password.</Text>
          <Text type="supporting" color="secondary">
            You&apos;ll enter a code when you sign in on a new browser.
          </Text>
          {owner ? (
            <HStack gap={2} vAlign="center">
              <Icon icon={ExclamationTriangleIcon} size="sm" color="warning" />
              <Text type="supporting" color="secondary">
                Owners can see billing, exports and every customer. We strongly recommend it.
              </Text>
            </HStack>
          ) : null}
          <HStack>
            <Button label="Turn on two-step verification" variant="primary" isDisabled={!online} tooltip={offline} onClick={() => setDialog('enrol')} />
          </HStack>
        </VStack>
      )}
      {dialog === 'enrol' ? <EnrolTwoFactorDialog email={me.user.email} onClose={() => setDialog(null)} /> : null}
      {dialog === 'codes' ? <NewBackupCodesDialog email={me.user.email} onClose={() => setDialog(null)} /> : null}
      {dialog === 'off' ? <TurnOffTwoFactorDialog isOwner={owner} onClose={() => setDialog(null)} /> : null}
    </SectionCard>
  );
}

function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const showToast = useToast();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<{ field: 'current' | 'next' | 'form'; text: string } | null>(null);
  const run = useMutation({
    mutationFn: () => changePassword(current, next),
    onSuccess: () => {
      showToast({ body: 'Password changed. Other sessions were signed out.' });
      void qc.invalidateQueries({ queryKey: sessionsQueryKey });
      onClose();
    },
    onError: (e) => {
      const code = failureCode(e);
      if (code === 'PASSWORD_TOO_WEAK' || code === 'PASSWORD_TOO_SHORT') setError({ field: 'next', text: code === 'PASSWORD_TOO_SHORT' ? 'Use at least 10 characters.' : 'Choose a less common password.' });
      else if (code === 'INVALID_PASSWORD' || code === 'INVALID_EMAIL_OR_PASSWORD' || (e instanceof Error && 'status' in e && (e as { status: number }).status === 400))
        setError({ field: 'current', text: "That password isn't right." });
      else if (isApiRequestError(e) && e.status === 429) setError({ field: 'form', text: tooManyCopy(e, 'attempts') });
      else setError({ field: 'form', text: securityErrorCopy(e) });
    },
  });
  const close = (open: boolean) => !open && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose="form" width={480}>
      <DialogHeader title="Change password" onOpenChange={close} />
      <form
        noValidate
        aria-label="Change password"
        onSubmit={(e) => {
          e.preventDefault();
          if (!current) return setError({ field: 'current', text: 'Enter your current password.' });
          if (next.length < 10) return setError({ field: 'next', text: 'Use at least 10 characters.' });
          run.mutate();
        }}
      >
        <VStack gap={4} padding={6}>
          {error?.field === 'form' ? <Banner status="error" title="Your password wasn't changed" description={error.text} /> : null}
          <TextInput
            type="password"
            label="Current password"
            autoComplete="current-password"
            hasAutoFocus
            value={current}
            onChange={(v) => {
              setCurrent(v);
              setError(null);
            }}
            status={error?.field === 'current' ? { type: 'error', message: error.text } : undefined}
          />
          <TextInput
            type="password"
            label="New password"
            autoComplete="new-password"
            description={PASSWORD_RULES_DESCRIPTION}
            value={next}
            onChange={(v) => {
              setNext(v);
              setError(null);
            }}
            status={error?.field === 'next' ? { type: 'error', message: error.text } : undefined}
          />
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="ghost" onClick={onClose} />
            <Button label="Change password" variant="primary" type="submit" isLoading={run.isPending} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

function PasswordSection() {
  const online = useOnline();
  const [open, setOpen] = useState(false);
  return (
    <SectionCard id="sec-password" title="Password">
      <Text>Changing your password signs you out everywhere else.</Text>
      <HStack>
        <Button label="Change password" variant="secondary" isDisabled={!online} tooltip={online ? undefined : "You're offline"} onClick={() => setOpen(true)} />
      </HStack>
      {open ? <ChangePasswordDialog onClose={() => setOpen(false)} /> : null}
    </SectionCard>
  );
}

const DEVICE_ICON = { desktop: ComputerDesktopIcon, tablet: DeviceTabletIcon, phone: DevicePhoneMobileIcon, unknown: QuestionMarkCircleIcon } as const;

/** §9.8 fresh-session rule (403 SESSION_NOT_FRESH): the same action again, with the password in its body. */
function ConfirmPasswordDialog({ submit, onClose }: { submit: (password: string) => Promise<unknown>; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const run = useMutation({ mutationFn: () => submit(password), onError: (e) => setError(securityErrorCopy(e, 'password')) });
  const close = (open: boolean) => !open && onClose();
  return (
    <Dialog isOpen onOpenChange={close} purpose="form" width={420}>
      <DialogHeader title="Confirm your password" onOpenChange={close} />
      <form
        noValidate
        aria-label="Confirm your password"
        onSubmit={(e) => {
          e.preventDefault();
          if (!password) return setError('Enter your password.');
          run.mutate();
        }}
      >
        <VStack gap={4} padding={6}>
          <Text>For your security, enter your password to sign out other sessions.</Text>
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
          <HStack gap={2} hAlign="end">
            <Button label="Cancel" variant="ghost" onClick={onClose} />
            <Button label="Confirm" variant="primary" type="submit" isLoading={run.isPending} />
          </HStack>
        </VStack>
      </form>
    </Dialog>
  );
}

/** Below this the sessions table uses its 1024 layout (§9.8). */
const SESSIONS_NARROW_QUERY = '(max-width: 1180px)';

type PendingAction = ({ kind: 'one'; session: SessionListItem } | { kind: 'others'; count: number }) & { password?: string };

function SessionsSection() {
  const { shop } = useSession();
  const qc = useQueryClient();
  const showToast = useToast();
  const online = useOnline();
  // §9.8: desktop shows Device · Location · Signed in · Last active · action; at 1024 the IP (Location, U33) moves
  // under the device name and "Signed in" hides. Below 1180 px the five columns don't fit (BUG-S7QA-05).
  const isNarrow = useMediaQuery(SESSIONS_NARROW_QUERY);
  const sessions = useSessions();
  const [showAll, setShowAll] = useState(false);
  const [confirmOthers, setConfirmOthers] = useState(false);
  const [needsFresh, setNeedsFresh] = useState<PendingAction | null>(null);

  const run = useMutation({
    mutationFn: (a: PendingAction) => (a.kind === 'one' ? revokeSession(a.session.id, a.password) : revokeOtherSessions(a.password)),
    onMutate: async (a) => {
      // Sign out one: optimistic, the row disappears (§9.8).
      if (a.kind !== 'one') return {};
      await qc.cancelQueries({ queryKey: sessionsQueryKey });
      const prev = qc.getQueryData<{ items: SessionListItem[] }>(sessionsQueryKey);
      if (prev) qc.setQueryData(sessionsQueryKey, { items: prev.items.filter((s) => s.id !== a.session.id) });
      return { prev };
    },
    onSuccess: (r, a) => {
      setConfirmOthers(false);
      if (a.kind === 'one') showToast({ body: `Signed out ${sessionName(a.session)}` });
      else {
        const count = r && typeof r === 'object' && 'revoked' in r ? (r as { revoked: number }).revoked : a.count;
        showToast({ body: `Signed out of ${countLabel(count, 'other session')}` });
      }
    },
    onError: (e, a, ctx) => {
      if (ctx && 'prev' in ctx && ctx.prev) qc.setQueryData(sessionsQueryKey, ctx.prev);
      setConfirmOthers(false);
      const code = failureCode(e);
      const limited = isApiRequestError(e) && e.status === 429;
      // With a password, the confirm dialog shows the error itself (review S7: 429 "Too many wrong passwords…").
      if (a.password !== undefined && (code === 'PASSWORD_INCORRECT' || code === 'SESSION_NOT_FRESH' || limited)) return;
      if (code === 'SESSION_NOT_FRESH') setNeedsFresh(a);
      else showToast({ body: limited ? tooManyCopy(e, 'passwords') : securityErrorCopy(e), type: 'error' });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: sessionsQueryKey }),
  });

  const items = sessions.data ? sortSessions(sessions.data.items) : [];
  const others = items.filter((s) => !s.isCurrent).length;
  const shown = showAll ? items : items.slice(0, SESSION_LIMIT);
  const total = sessions.data?.items.length ?? 0;
  const offline = online ? undefined : "You're offline";

  const columns: TableColumn<SessionListItem>[] = [
    {
      key: 'device',
      header: 'Device',
      width: proportional(2, { minWidth: 220 }),
      renderCell: (s) => (
        <HStack gap={2} vAlign="center">
          <Icon icon={DEVICE_ICON[s.deviceKind]} size="sm" color="secondary" />
          <VStack gap={0.5}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <Text>{sessionName(s)}</Text>
              {s.isCurrent ? <Badge variant="info" label="This device" /> : null}
            </HStack>
            {isNarrow && s.ipAddress ? (
              <Text type="supporting" color="secondary">
                {s.ipAddress}
              </Text>
            ) : null}
          </VStack>
        </HStack>
      ),
    },
    ...(isNarrow
      ? []
      : [
          {
            key: 'location',
            header: 'Location',
            width: proportional(1, { minWidth: 128 }),
            renderCell: (s: SessionListItem) => (s.ipAddress ? <Text hasTabularNumbers>{s.ipAddress}</Text> : <Text color="secondary">Unknown</Text>),
          },
          { key: 'created', header: 'Signed in', width: pixel(184), renderCell: (s: SessionListItem) => <Timestamp value={s.createdAt} format="date_time" timezoneID={shop.timezone} /> },
        ]),
    { key: 'last', header: 'Last active', width: pixel(140), renderCell: (s) => <Timestamp value={s.lastActiveAt} format="relative" isLive /> },
    {
      key: 'action',
      header: <VisuallyHidden>Actions</VisuallyHidden>,
      // Fits the whole "Sign out" sm button plus the cell padding (BUG-S7QA-05: it was cut to "Sign o…").
      width: pixel(120),
      renderCell: (s) =>
        s.isCurrent ? null : (
          <Button
            label="Sign out"
            size="sm"
            variant="ghost"
            aria-label={`Sign out ${sessionName(s)}, last active ${relative(s.lastActiveAt)}`}
            isDisabled={!online}
            tooltip={offline}
            onClick={() => run.mutate({ kind: 'one', session: s })}
          />
        ),
    },
  ];

  return (
    <SectionCard
      id="sec-sessions"
      title="Sessions"
      end={others > 0 ? <Button label="Sign out of all other sessions" variant="secondary" isDisabled={!online} tooltip={offline} onClick={() => setConfirmOthers(true)} /> : null}
    >
      <Text type="supporting" color="secondary">
        Where you&apos;re signed in. Sign out of any device you don&apos;t recognise or don&apos;t use any more.
      </Text>
      {sessions.isPending ? (
        <RowsSkeleton rows={3} label="Loading your sessions" />
      ) : sessions.isError ? (
        <LoadError error={sessions.error} onRetry={() => void sessions.refetch()} title="We couldn't load your sessions" />
      ) : (
        <>
          <Table aria-label="Your sessions" data={shown} idKey="id" columns={columns} density="compact" />
          {others === 0 ? <Text color="secondary">This is your only active session.</Text> : null}
          {!showAll && total > SESSION_LIMIT ? (
            <HStack>
              <Button label={`Show all (${total})`} variant="ghost" onClick={() => setShowAll(true)} />
            </HStack>
          ) : null}
        </>
      )}
      <AlertDialog
        isOpen={confirmOthers}
        onOpenChange={setConfirmOthers}
        title={`Sign out of ${countLabel(others, 'other session')}?`}
        description="Anyone using RepairOS on those devices will need to sign in again."
        actionLabel="Sign out others"
        isActionLoading={run.isPending}
        onAction={() => run.mutate({ kind: 'others', count: others })}
      />
      {needsFresh ? (
        <ConfirmPasswordDialog
          onClose={() => setNeedsFresh(null)}
          submit={(password) => run.mutateAsync({ ...needsFresh, password }).then(() => setNeedsFresh(null))}
        />
      ) : null}
    </SectionCard>
  );
}

function relative(iso: string): string {
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${countLabel(mins, 'minute')} ago`;
  const h = Math.round(mins / 60);
  if (h < 24) return `${countLabel(h, 'hour')} ago`;
  const d = Math.round(h / 24);
  return `${countLabel(d, 'day')} ago`;
}

export function SecurityPage() {
  const { me } = useSession();
  const isNarrow = useMediaQuery(SESSIONS_NARROW_QUERY);
  return (
    <VStack gap={5}>
      <title>Security · RepairOS</title>
      <PageIntro title="Security" description={`${me.user.name} · ${me.user.email}`} />
      <ProfileTabs />
      <VStack gap={5} width="100%" maxWidth={640}>
        <TwoFactorSection />
        <PasswordSection />
      </VStack>
      {/* The sessions table needs more than the 640 settings column for its five desktop columns (§9.8, BUG-S7QA-05). */}
      <VStack width="100%" maxWidth={isNarrow ? 640 : 960}>
        <SessionsSection />
      </VStack>
    </VStack>
  );
}
