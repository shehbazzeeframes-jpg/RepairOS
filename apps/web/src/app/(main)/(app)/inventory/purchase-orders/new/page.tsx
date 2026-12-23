'use client';


import { Suspense } from 'react';
import { PurchaseOrderEditPage } from '@/components/inventory/PurchaseOrderEditPage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {

  return (
    <RequirePermission permission="purchasing.manage">
      <Suspense>
        <PurchaseOrderEditPage id={null} />
      </Suspense>
    </RequirePermission>
  );
}
