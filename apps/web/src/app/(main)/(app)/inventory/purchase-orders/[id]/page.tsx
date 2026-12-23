'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { PurchaseOrderDetailPage } from '@/components/inventory/PurchaseOrderPages';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="purchasing.manage" anyOf={['purchasing.receive']}>
      <Suspense>
        <PurchaseOrderDetailPage key={id} id={id} />
      </Suspense>
    </RequirePermission>
  );
}
