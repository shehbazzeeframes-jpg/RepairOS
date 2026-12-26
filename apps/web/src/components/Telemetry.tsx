'use client';

import type { MeResponse } from '@repairos/contracts';
import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { startAnalytics, trackPageView } from '@/lib/analytics';
import { startBrowserSentry } from '@/lib/sentry-browser';

/**
 * Sprint 7 §6.3: starts Sentry (browser) and PostHog for the signed-in app, with ids only. Renders nothing; both are
 * no-ops without their build-time keys. Mounted by the (app) layout only, so public, print-only and marketing pages
 * never load either SDK.
 */
export function Telemetry({ me }: { me: MeResponse }) {
  const pathname = usePathname();
  const userId = me.user.id;
  const shopId = me.activeShop?.id ?? '';
  const role = me.role ?? null;
  // PB4.4: the owner's "Share anonymous usage data" switch (default on during the pilot) once the API sends it.
  const shareUsageData = (me.activeShop as { shareUsageData?: boolean } | null)?.shareUsageData !== false;

  useEffect(() => {
    if (!shopId) return;
    void startBrowserSentry({ userId, shopId, role });
    void startAnalytics({ userId, shopId, shareUsageData });
  }, [userId, shopId, role, shareUsageData]);

  useEffect(() => {
    if (pathname) trackPageView(pathname);
  }, [pathname]);

  return null;
}
