'use client';

import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Icon } from '@astryxdesign/core/Icon';
import { Skeleton } from '@astryxdesign/core/Skeleton';
import { Heading, Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { useToast } from '@astryxdesign/core/Toast';
import { DocumentDuplicateIcon, LockClosedIcon } from '@heroicons/react/24/outline';
import { useEffect, useState, type ComponentType, type ReactNode, type SVGProps } from 'react';
import { useRouter } from 'next/navigation';
import { isApiRequestError } from '@/lib/api';
import { errorMessage } from '@/lib/errors';
import { noteErrorRequestId, openSupport } from '@/lib/support';
import { PageHelpButton } from '@/components/help/HelpUi';

/** h1 + one-line intro + optional actions on the right. */
export function PageIntro({
  title,
  description,
  actions,
  helpButton = true,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  /** Off for pages that place the "?" in their own header. */
  helpButton?: boolean;
}) {
  return (
    <VStack gap={1}>
      <HStack gap={2} vAlign="center" hAlign="between">
        <Heading level={1}>{title}</Heading>
        {/* Spec sprint7 §5.1: the "?" when a published article maps to this route (after the h1 in tab order). */}
        {helpButton ? <PageHelpButton /> : null}
      </HStack>
      {description ? <Text color="secondary">{description}</Text> : null}
      {actions}
    </VStack>
  );
}

/** Shown when a page is opened without the permission it needs. */
export function NoAccess() {
  return (
    <EmptyState
      headingLevel={1}
      icon={<Icon icon={LockClosedIcon} size="lg" color="secondary" />}
      title="You don't have access to this page"
      description="Ask an owner or manager if you need it."
      actions={<Button label="Back to dashboard" href="/" />}
    />
  );
}

/** In-page load failure with a retry. */
export function LoadError({
  error,
  onRetry,
  title = "We couldn't load this",
}: {
  error: unknown;
  onRetry: () => void;
  title?: string;
}) {
  return (
    <EmptyState
      headingLevel={2}
      icon={<Icon icon="error" size="lg" color="error" />}
      title={title}
      description={errorMessage(error)}
      actions={<Button label="Try again" variant="primary" onClick={onRetry} />}
    />
  );
}

/** Placeholder rows while a table loads. */
export function RowsSkeleton({ rows = 4, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <VStack gap={3} aria-busy="true" aria-label={label}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} index={i} height={40} />
      ))}
    </VStack>
  );
}

/**
 * Sprint 6 empty states (spec sprint6 §14): `first-use` (nothing exists yet: page icon, one primary action when the
 * user may do it) or `no-results` (filters or a search hide everything: compact, one Clear action).
 */
export function PageEmpty({
  kind,
  title,
  description,
  icon,
  action,
  headingLevel = 2,
}: {
  kind: 'first-use' | 'no-results';
  title: string;
  description?: string;
  icon?: ComponentType<SVGProps<SVGSVGElement>>;
  /** First use: the primary action (only when permitted and writable); no results: Clear filters / search. */
  action?: { label: string; onClick?: () => void; href?: string; variant?: 'primary' | 'secondary' | 'ghost' } | null;
  headingLevel?: 1 | 2 | 3;
}) {
  const button = action ? (
    <Button
      label={action.label}
      variant={action.variant ?? (kind === 'first-use' ? 'primary' : 'secondary')}
      onClick={action.onClick}
      href={action.href}
    />
  ) : undefined;
  return (
    <EmptyState
      headingLevel={headingLevel}
      isCompact={kind === 'no-results'}
      icon={icon && kind === 'first-use' ? <Icon icon={icon} size="lg" color="secondary" /> : undefined}
      title={title}
      description={description}
      actions={button}
    />
  );
}

/** The x-request-id of a failed request (G18), when the API sent one. */
export function requestIdOf(err: unknown): string | null {
  return isApiRequestError(err) ? err.requestId : null;
}

/** "Request ID: 7f3a…c21" + Copy (spec sprint6 §15.2). */
export function RequestId({ id }: { id: string }) {
  const showToast = useToast();
  return (
    <HStack gap={1} vAlign="center" hAlign="center">
      <Text type="supporting" color="secondary">
        Request ID:{' '}
        <Text type="code" color="secondary">
          {id}
        </Text>
      </Text>
      <IconButton
        label="Copy request ID"
        icon={<Icon icon={DocumentDuplicateIcon} size="sm" />}
        variant="ghost"
        size="sm"
        onClick={() => {
          void navigator.clipboard?.writeText(id).then(
            () => showToast({ body: 'Copied' }),
            () => showToast({ body: "Couldn't copy. Select the ID and copy it.", type: 'error' }),
          );
        }}
      />
    </HStack>
  );
}

/**
 * Page could not load (spec sprint6 §15.2): the API message (or the connection hint), Try again, the request id.
 * 429 on a read: "Too many requests". `extraActions` adds e.g. "Last 30 days" for REPORT_TIMEOUT.
 */
export function PageLoadError({
  error,
  onRetry,
  title,
  description,
  extraActions,
  headingLevel = 2,
}: {
  error: unknown;
  onRetry: () => void;
  title?: string;
  description?: string;
  extraActions?: ReactNode;
  headingLevel?: 1 | 2 | 3;
}) {
  const status = isApiRequestError(error) ? error.status : null;
  const id = requestIdOf(error);
  // Spec sprint7 §6 (U27): the request id travels with Contact support ("Last error").
  useEffect(() => noteErrorRequestId(id), [id]);
  const t = title ?? (status === 429 ? 'Too many requests' : "We couldn't load this page");
  const d =
    description ??
    (status === 429
      ? 'Wait a minute, then try again.'
      : status === 0 || status === null
        ? 'Check your connection and try again.'
        : errorMessage(error));
  return (
    <VStack gap={2}>
      <EmptyState
        headingLevel={headingLevel}
        icon={<Icon icon="error" size="lg" color="error" />}
        title={t}
        description={d}
        actions={
          <HStack gap={2} hAlign="center" wrap="wrap">
            <Button label="Try again" variant="primary" onClick={onRetry} />
            {extraActions}
            <ContactSupportButton requestId={id} />
          </HStack>
        }
      />
      {id ? <RequestId id={id} /> : null}
    </VStack>
  );
}

/** U27: "Contact support" beside Try again (topic Something's broken, request id in the message); hidden outside the app frame. */
function ContactSupportButton({ requestId }: { requestId: string | null }) {
  const router = useRouter();
  return (
    <Button
      label="Contact support"
      variant="ghost"
      onClick={() => {
        if (!openSupport({ topic: 'BROKEN', message: requestId ? `Request ID: ${requestId}\n\n` : undefined })) router.push('/?support=1');
      }}
    />
  );
}

/** True once `ms` have passed while `active` (skeletons only after 200 ms, spec sprint6 §15.1). */
export function useDelayedFlag(active: boolean, ms = 200): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) return;
    const t = window.setTimeout(() => setShown(true), ms);
    return () => {
      window.clearTimeout(t);
      setShown(false);
    };
  }, [active, ms]);
  return active && shown;
}
