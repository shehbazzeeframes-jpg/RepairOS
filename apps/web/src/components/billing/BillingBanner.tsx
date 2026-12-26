'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { StatusDot } from '@astryxdesign/core/StatusDot';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { useState, type ReactNode } from 'react';
import {
  READ_ONLY_DIALOG_TITLE,
  bannerCopy,
  bannerDismissKey,
  billingStatusText,
  dismissBanner,
  dismissUntil,
  isReadOnlyError,
  useBannerDismissed,
  useBilling,
  useCanWrite,
  type StatusInput,
} from '@/lib/billing';
import { goTo, openPortal } from '@/lib/billing-api';
import { errorMessage } from '@/lib/errors';
import { useSession } from '@/lib/shop-context';
import { openSupport } from '@/lib/support';
import { todayInZone } from '@/lib/timezone';

/** "Update card": opens the provider portal (owner) in the same tab (D21). */
function PortalButton({ label, size = 'sm', variant = 'primary' }: { label: string; size?: 'sm' | 'md'; variant?: 'primary' | 'secondary' }) {
  const [busy, setBusy] = useState(false);
  const showToast = useToast();
  return (
    <Button
      label={busy ? 'Opening Stripe…' : label}
      size={size}
      variant={variant}
      isLoading={busy}
      onClick={() => {
        setBusy(true);
        openPortal()
          .then((r) => goTo(r.url))
          .catch((err) => {
            setBusy(false);
            showToast({ body: errorMessage(err), type: 'error' });
          });
      }}
    />
  );
}

export { PortalButton };

/** The frame's billing banner (spec sprint6 §7): one at a time, chosen by the API, copy by viewer. */
export function BillingBanner() {
  const { me, shop } = useSession();
  const billing = useBilling();
  const today = todayInZone(shop.timezone);
  const banner = billing?.banner ?? null;
  const key = bannerDismissKey(me.user.id, shop.id, `${banner?.kind ?? 'none'}:${banner?.date ?? ''}`);
  const dismissed = useBannerDismissed(key, today);
  if (!billing || !banner || (banner.dismiss && dismissed)) return null;
  const copy = bannerCopy(banner, billing.isOwnerBilling, shop.locale);
  let end: ReactNode = undefined;
  if (copy.action?.kind === 'portal') end = <PortalButton label={copy.action.label} />;
  else if (copy.action)
    end = <Button label={copy.action.label} size="sm" variant={copy.action.kind === 'resume' ? 'secondary' : 'primary'} href={copy.action.href} />;
  // Spec sprint7 U27: the owner's read-only banner also offers Contact support.
  if (billing.mode === 'READ_ONLY' && billing.isOwnerBilling) {
    end = (
      <HStack gap={2}>
        {end}
        <Button label="Contact support" size="sm" variant="ghost" onClick={() => openSupport({ topic: 'BILLING' })} />
      </HStack>
    );
  }
  return (
    <Banner
      status={copy.status}
      title={copy.title}
      description={copy.description || undefined}
      endContent={end}
      isDismissable={!!banner.dismiss}
      onDismiss={banner.dismiss ? () => dismissBanner(key, dismissUntil(banner.dismiss!, today)) : undefined}
    />
  );
}

/** Dot + words (spec sprint6 §0.3); the dot's label repeats the words (colour is never the only signal). */
export function BillingStatusText({ status, size = 'md' }: { status: StatusInput; size?: 'md' | 'lg' }) {
  const { shop } = useSession();
  const { variant, text } = billingStatusText(status, shop.locale);
  return (
    <HStack gap={2} vAlign="center">
      <StatusDot variant={variant} label={text} />
      <Text type={size === 'lg' ? 'large' : undefined} weight={size === 'lg' ? 'semibold' : undefined}>
        {text}
      </Text>
    </HStack>
  );
}

/**
 * A write button (spec sprint6 §8.2): in read-only (or offline) it stays visible and focusable, disabled, with the
 * tooltip that names the fix (D13). `action` = an allow-listed write that stays enabled (Close register, …).
 */
export function WriteButton(props: React.ComponentProps<typeof Button> & { action?: Parameters<typeof useCanWrite>[0] }) {
  const { action, isDisabled, tooltip, ...rest } = props;
  const w = useCanWrite(action);
  return <Button {...rest} isDisabled={isDisabled || !w.canWrite} tooltip={w.canWrite ? tooltip : w.tooltip} />;
}

/**
 * ES1 / D13 exception: an empty state's first-use action is shown only when the user can write now (read-only or
 * offline: no button, the frame banner already explains why).
 */
export function EmptyStateAction(props: React.ComponentProps<typeof Button>) {
  const w = useCanWrite();
  if (!w.canWrite) return null;
  return <Button {...props} />;
}

/**
 * §8.3: a dialog whose save got 402 SHOP_READ_ONLY keeps its input and shows this at the top; owners get a link to
 * billing in a new tab so the cart and the dialog survive.
 */
export function ReadOnlyDialogBanner({ error }: { error: unknown }) {
  const billing = useBilling();
  if (!isReadOnlyError(error)) return null;
  return (
    <Banner
      status="warning"
      title={READ_ONLY_DIALOG_TITLE}
      description={
        <VStack gap={2}>
          <Text>{errorMessage(error)}</Text>
          {billing?.isOwnerBilling ? (
            <HStack>
              <Button label="Open billing in a new tab" size="sm" variant="secondary" href="/settings/billing" target="_blank" />
            </HStack>
          ) : null}
        </VStack>
      }
    />
  );
}
