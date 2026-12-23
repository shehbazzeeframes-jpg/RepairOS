'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { StockCountPage } from '@/components/inventory/StockTakePages';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="inventory.adjust">
      <Suspense>
        <StockCountPage key={id} id={id} />
      </Suspense>
    </RequirePermission>
  );
}
