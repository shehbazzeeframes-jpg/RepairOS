'use client';


import { Suspense } from 'react';
import { SupplierListPage } from '@/components/inventory/SupplierPages';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {

  return (
    <RequirePermission permission="purchasing.manage">
      <Suspense>
        <SupplierListPage />
      </Suspense>
    </RequirePermission>
  );
}
