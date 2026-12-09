'use client';

import { RequirePermission } from '@/components/RequirePermission';
import { PrintingSettingsPage } from '@/components/settings/PrintingSettingsPage';

export default function PrintingSettingsRoute() {
  return (
    <RequirePermission permission="settings.view">
      <PrintingSettingsPage />
    </RequirePermission>
  );
}
