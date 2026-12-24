'use client';

import { RequirePermission } from '@/components/RequirePermission';
import { SalesSettingsPage } from '@/components/settings/SalesSettingsPage';

export default function SalesSettingsRoute() {
  return (
    <RequirePermission permission="settings.view">
      <SalesSettingsPage />
    </RequirePermission>
  );
}
