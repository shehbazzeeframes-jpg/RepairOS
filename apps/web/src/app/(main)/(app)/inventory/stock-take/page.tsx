'use client';


import { Suspense } from 'react';
import { StockTakeListPage } from '@/components/inventory/StockTakePages';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {

  return (
    <RequirePermission permission="inventory.adjust">
      <Suspense>
        <StockTakeListPage />
      </Suspense>
    </RequirePermission>
  );
}
