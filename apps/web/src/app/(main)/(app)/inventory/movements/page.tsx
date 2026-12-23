'use client';


import { Suspense } from 'react';
import { MovementsPage } from '@/components/inventory/MovementsPage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {

  return (
    <RequirePermission permission="inventory.view">
      <Suspense>
        <MovementsPage />
      </Suspense>
    </RequirePermission>
  );
}
