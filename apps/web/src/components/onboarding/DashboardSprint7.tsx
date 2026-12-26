'use client';

/*
 * Dashboard additions (spec sprint7 §7.1, §9.7): the owner's welcome dialog (once per shop) and the owner 2FA prompt
 * (under Getting started, "Remind me in 14 days"). Both are personal, so they show in read-only shops too.
 */

import { Banner } from '@astryxdesign/core/Banner';
import { Button } from '@astryxdesign/core/Button';
import { Dialog, DialogHeader } from '@astryxdesign/core/Dialog';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ShieldExclamationIcon } from '@heroicons/react/24/outline';
import type { MeResponse } from '@repairos/contracts';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { dismissTwoFactorPrompt, showTwoFactorPrompt } from '@/lib/account-security';
import { activeMembership, flagOn, isOwner } from '@/lib/flags';
import type { HelpVideo } from '@repairos/contracts';
import { helpHref } from '@/lib/help';
import { meQueryKey } from '@/lib/me';
import { markTourOpened, markWelcomeSeen } from '@/lib/onboarding';
import { qk } from '@/lib/queries';
import { useSession } from '@/lib/shop-context';
import { VideoSlot } from '../help/VideoSlot';

/** The tour video (P14): `provider: 'none'` until the product owner records it; a one-line change then. */
/** The tour plays on its help article (in-app slots open /help in a new tab: CSP frame-src is /help only, U10). */
export const TOUR_ARTICLE = 'getting-started-in-15-minutes';
export const TOUR_VIDEO: HelpVideo = { provider: 'none', title: 'A 3-minute tour of RepairOS', durationSec: 180 };

/** Owner and `welcomeSeenAt` null (contract asks 1, 12). Never for managers, front desk or technicians. */
export function shouldShowWelcome(me: Pick<MeResponse, 'memberships' | 'activeShop'>): boolean {
  const m = activeMembership(me);
  // Only when the API sends both fields: `welcomeSeenAt: null` means never seen.
  return m?.isOwner === true && m.welcomeSeenAt === null;
}

export function WelcomeDialog({ onClose, onStartSetup }: { onClose: () => void; onStartSetup: () => void }) {
  const { me, shop } = useSession();
  const qc = useQueryClient();
  const seen = useMutation({
    mutationFn: markWelcomeSeen,
    onMutate: () => {
      const prev = qc.getQueryData<MeResponse | null>(meQueryKey);
      const shopId = prev?.activeShop?.id;
      if (prev && shopId) {
        const at = new Date().toISOString();
        qc.setQueryData<MeResponse>(meQueryKey, { ...prev, memberships: prev.memberships.map((m) => (m.shopId === shopId ? { ...m, welcomeSeenAt: m.welcomeSeenAt ?? at } : m)) });
      }
    },
  });
  const tour = useMutation({ mutationFn: markTourOpened, onSettled: () => qc.invalidateQueries({ queryKey: qk.dashboard(shop.id) }) });
  // Every close sets welcomeSeenAt; it never reopens on its own.
  const close = (then?: () => void) => {
    if (!activeMembership(me)?.welcomeSeenAt) seen.mutate();
    onClose();
    then?.();
  };
  const first = me.user.name.split(' ')[0] ?? me.user.name;
  return (
    <Dialog isOpen onOpenChange={(o) => !o && close()} purpose="info" width={640}>
      <DialogHeader title={`Welcome to RepairOS, ${first}`} onOpenChange={(o) => !o && close()} />
      <VStack gap={4} padding={6}>
        <Text>Here&apos;s a 3-minute tour of the counter, the ticket list and checkout. You can find it any time under Help.</Text>
        <VideoSlot
          video={TOUR_VIDEO}
          isEnabled={flagOn(me, 'help.videos')}
          onPlay={() => tour.mutate()}
          watchHref={`${helpHref(TOUR_ARTICLE, shop.country, '&play=1')}#video`}
        />
        <Text type="supporting" color="secondary">
          Next: a short checklist to get ready for your first customer. Each step can be skipped.
        </Text>
        <HStack gap={2} hAlign="end" wrap="wrap">
          <Button label="Show me around later" variant="secondary" onClick={() => close()} />
          <Button label="Start setup" variant="primary" onClick={() => close(onStartSetup)} />
        </HStack>
      </VStack>
    </Dialog>
  );
}

export function TwoFactorPrompt() {
  const { me } = useSession();
  const qc = useQueryClient();
  const dismiss = useMutation({
    mutationFn: dismissTwoFactorPrompt,
    onMutate: () => {
      const prev = qc.getQueryData<MeResponse | null>(meQueryKey);
      if (prev) qc.setQueryData<MeResponse>(meQueryKey, { ...prev, user: { ...prev.user, twoFactorPromptDismissedAt: new Date().toISOString() } });
      return { prev };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) qc.setQueryData(meQueryKey, ctx.prev);
    },
  });
  if (!isOwner(me) || !showTwoFactorPrompt(me)) return null;
  return (
    <Banner
      status="info"
      icon={<Icon icon={ShieldExclamationIcon} />}
      title="Protect your shop: turn on two-step verification"
      description="A code from your phone stops anyone who learns your password from getting in."
      endContent={<Button label="Turn on" size="sm" variant="primary" href="/profile/security?enable=1" />}
      isDismissable
      dismissLabel="Remind me in 14 days"
      onDismiss={() => dismiss.mutate()}
    />
  );
}
