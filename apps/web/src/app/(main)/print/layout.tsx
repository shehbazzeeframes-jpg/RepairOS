'use client';

import { Layout, LayoutContent } from '@astryxdesign/core/Layout';
import type { ReactNode } from 'react';
import { ErrorState } from '@/components/ErrorState';
import { FullPageLoader } from '@/components/FullPageLoader';
import { useSessionGate } from '@/lib/session-gate';
import { SessionProvider } from '@/lib/shop-context';

/** Print previews: signed in, no app shell (spec sprint3 §7.2). */
export default function PrintLayout({ children }: { children: ReactNode }) {
  const gate = useSessionGate('app');
  if (gate.status === 'error') return <ErrorState message={gate.error.message} onRetry={gate.retry} />;
  if (gate.status === 'loading' || !gate.me?.activeShop) return <FullPageLoader />;
  return (
    <SessionProvider value={{ me: gate.me, shop: gate.me.activeShop }}>
      {/* No app shell here, so the page supplies its own main landmark (axe: landmark-one-main, region). */}
      <Layout height="auto" content={<LayoutContent role="main" label="Print preview">{children}</LayoutContent>} />
    </SessionProvider>
  );
}
