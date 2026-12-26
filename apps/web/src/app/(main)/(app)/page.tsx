import type { Metadata } from 'next';
import { Suspense } from 'react';
import { Dashboard } from '@/components/Dashboard';
import { SupportFromQuery } from '@/components/help/ContactSupport';

export const metadata: Metadata = { title: 'Dashboard' };

export default function DashboardPage() {
  return (
    <>
      <Dashboard />
      {/* `/?support=1` (U13): the help center's "Contact support" for signed-in users. */}
      <Suspense fallback={null}>
        <SupportFromQuery />
      </Suspense>
    </>
  );
}
