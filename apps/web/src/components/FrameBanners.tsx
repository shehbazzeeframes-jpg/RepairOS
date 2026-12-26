'use client';

/*
 * Sprint 7 frame banners (spec sprint7 §0.5, §9.10, §10.2): Announcement (slot 3) and Email verification (slot 4).
 * At most two of Billing / Announcement / Email verify show at once; the email banner yields (U31) and its gates still
 * explain themselves. None takes focus; the frame's polite live region announces them.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Link } from '@astryxdesign/core/Link';
import { Text } from '@astryxdesign/core/Text';
import { useToast } from '@astryxdesign/core/Toast';
import { VStack } from '@astryxdesign/core/VStack';
import { ANNOUNCEMENT_PATHS, type ChangelogEntry, type MeResponse } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import { apiFetch, isApiRequestError } from '@/lib/api';
import { emailVerified, sendVerificationEmail } from '@/lib/account-security';
import { bannerDismissKey, dismissBanner, useBannerDismissed, useBilling } from '@/lib/billing';
import { activeAnnouncements, useChangelog } from '@/lib/help';
import { meQueryKey } from '@/lib/me';
import { useSession } from '@/lib/shop-context';
import { apiPath } from '@/lib/sprint3-queries';
import { todayInZone } from '@/lib/timezone';
import { useHelpUi } from './help/HelpUi';

/** "Sunday 29 Dec, 03:00–03:30 GMT" in the shop's zone. */
export function announcementWindow(e: Pick<ChangelogEntry, 'startsAt' | 'endsAt'>, locale: string, timeZone: string): string {
  if (!e.startsAt || !e.endsAt) return '';
  const s = new Date(e.startsAt);
  const end = new Date(e.endsAt);
  const day = new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'short', timeZone }).format(s);
  const t = (d: Date, zone: boolean) =>
    new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone, ...(zone ? { timeZoneName: 'short' } : {}) }).format(d);
  return `${day}, ${t(s, false)}–${t(end, true)}`;
}

function useNow(intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    // The window is checked every minute so a banner appears and leaves on time without a reload (§10.2).
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(t);
  }, [intervalMs]);
  return now;
}

export function useActiveAnnouncements(): ChangelogEntry[] {
  const { me } = useSession();
  const changelog = useChangelog();
  const now = useNow();
  return changelog.data ? activeAnnouncements(changelog.data.entries, me.role, me.dismissedAnnouncementIds ?? [], now) : [];
}

export function AnnouncementBanner({ entries }: { entries: ChangelogEntry[] }) {
  const { shop } = useSession();
  const qc = useQueryClient();
  const ui = useHelpUi();
  const dismiss = useMutation({
    mutationFn: (id: string) => apiFetch(apiPath(ANNOUNCEMENT_PATHS.dismiss, { id }), z.unknown(), { method: 'POST' }),
    onMutate: (id) => {
      const prev = qc.getQueryData<MeResponse | null>(meQueryKey);
      if (prev) qc.setQueryData<MeResponse>(meQueryKey, { ...prev, dismissedAnnouncementIds: [...(prev.dismissedAnnouncementIds ?? []), id] });
      return { prev };
    },
    onError: (_e, _id, ctx) => {
      if (ctx?.prev) qc.setQueryData(meQueryKey, ctx.prev);
    },
  });
  const e = entries[0];
  if (!e) return null;
  const more = entries.length - 1;
  return (
    <Banner
      status={e.severity === 'warning' ? 'warning' : 'info'}
      title={e.title}
      description={
        <VStack gap={1}>
          <Text>{`${announcementWindow(e, shop.locale, shop.timezone)}. ${e.summary}`}</Text>
          {more > 0 ? (
            <Link href="#" type="supporting" onClick={(ev) => { ev.preventDefault(); ui?.openWhatsNew(); }}>
              {`+${more} more announcement${more === 1 ? '' : 's'}`}
            </Link>
          ) : null}
        </VStack>
      }
      endContent={e.body ? <Button label="Details" size="sm" variant="ghost" onClick={() => ui?.openWhatsNew(e.id)} /> : undefined}
      isDismissable
      onDismiss={() => dismiss.mutate(e.id)}
    />
  );
}

export function EmailVerifyBanner() {
  const { me, shop } = useSession();
  const today = todayInZone(shop.timezone);
  const dismissKey = bannerDismissKey(me.user.id, 'user', 'email-verify');
  const dismissed = useBannerDismissed(dismissKey, today);
  if (emailVerified(me) || dismissed) return null;
  return (
    <Banner
      status="info"
      title="Verify your email"
      description={`We sent a link to ${me.user.email}. Verify it to subscribe and invite staff.`}
      endContent={<ResendEmailButton />}
      isDismissable
      onDismiss={() => dismissBanner(dismissKey, today)}
    />
  );
}

/** "Resend email": `isLoading`, then "Sent" for 60 s; 429 → toast (§9.10). */
export function ResendEmailButton() {
  const { me } = useSession();
  const showToast = useToast();
  const [sentAt, setSentAt] = useState<number | null>(null);
  useEffect(() => {
    if (!sentAt) return;
    const t = window.setTimeout(() => setSentAt(null), 60_000);
    return () => window.clearTimeout(t);
  }, [sentAt]);
  const send = useMutation({
    mutationFn: () => sendVerificationEmail(me.user.email),
    onSuccess: () => setSentAt(Date.now()),
    onError: (e) =>
      showToast({ body: isApiRequestError(e) && e.status === 429 ? 'Wait a minute before sending another email.' : "Couldn't send the email. Try again.", type: 'error' }),
  });
  return <Button label={sentAt ? 'Sent' : 'Resend email'} size="sm" variant="secondary" isLoading={send.isPending} isDisabled={!!sentAt} onClick={() => send.mutate()} />;
}

/** Whether the frame's billing banner is showing (mirrors BillingBanner's own rule). */
export function useBillingBannerShown(): boolean {
  const { me, shop } = useSession();
  const billing = useBilling();
  const today = todayInZone(shop.timezone);
  const banner = billing?.banner ?? null;
  const dismissed = useBannerDismissed(bannerDismissKey(me.user.id, shop.id, `${banner?.kind ?? 'none'}:${banner?.date ?? ''}`), today);
  return !!banner && !(banner.dismiss && dismissed);
}
