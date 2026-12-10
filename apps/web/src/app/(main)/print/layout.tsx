'use client';

import { Layout } from '@astryxdesign/core/Layout';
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
      <Layout height="auto">{children}</Layout>
    </SessionProvider>
  );
}
