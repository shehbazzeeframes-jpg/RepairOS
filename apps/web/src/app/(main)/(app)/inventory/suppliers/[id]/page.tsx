'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { SupplierDetailPage } from '@/components/inventory/SupplierPages';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="purchasing.manage">
      <Suspense>
        <SupplierDetailPage key={id} id={id} />
      </Suspense>
    </RequirePermission>
  );
}
