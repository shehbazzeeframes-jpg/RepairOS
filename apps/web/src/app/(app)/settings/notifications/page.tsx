'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { RequirePermission } from '@/components/RequirePermission';
import { NotificationsSettingsPage } from '@/components/settings/NotificationsSettingsPage';

function Inner() {
  const search = useSearchParams();
  return <NotificationsSettingsPage initialTab={search.get('tab')} />;
}

/** `/settings/notifications?tab=channels|templates|quiet-hours|usage|log|unmatched` */
export default function NotificationsSettingsRoute() {
  return (
    <RequirePermission permission="notifications.manage">
      <Suspense>
        <Inner />
      </Suspense>
    </RequirePermission>
  );
}
