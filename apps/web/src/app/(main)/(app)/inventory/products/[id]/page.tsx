'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { ProductDetailPage } from '@/components/inventory/ProductDetailPage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="inventory.view">
      <Suspense>
        <ProductDetailPage key={id} id={id} />
      </Suspense>
    </RequirePermission>
  );
}
