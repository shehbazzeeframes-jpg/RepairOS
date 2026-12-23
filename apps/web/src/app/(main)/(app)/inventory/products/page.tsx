'use client';


import { Suspense } from 'react';
import { ProductListPage } from '@/components/inventory/ProductListPage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {

  return (
    <RequirePermission permission="inventory.view">
      <Suspense>
        <ProductListPage />
      </Suspense>
    </RequirePermission>
  );
}
