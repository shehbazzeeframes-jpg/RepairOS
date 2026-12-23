'use client';

import { InventorySettingsPage } from '@/components/settings/InventorySettingsPage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  return (
    <RequirePermission permission="settings.view">
      <InventorySettingsPage />
    </RequirePermission>
  );
}
