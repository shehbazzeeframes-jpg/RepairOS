'use client';


import { Suspense } from 'react';
import { PurchaseOrderListPage } from '@/components/inventory/PurchaseOrderPages';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {

  return (
    <RequirePermission permission="purchasing.manage" anyOf={['purchasing.receive']}>
      <Suspense>
        <PurchaseOrderListPage />
      </Suspense>
    </RequirePermission>
  );
}
