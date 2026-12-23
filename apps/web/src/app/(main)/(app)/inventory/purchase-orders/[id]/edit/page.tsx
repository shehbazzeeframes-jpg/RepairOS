'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { PurchaseOrderEditPage } from '@/components/inventory/PurchaseOrderEditPage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="purchasing.manage">
      <Suspense>
        <PurchaseOrderEditPage key={id} id={id} />
      </Suspense>
    </RequirePermission>
  );
}
