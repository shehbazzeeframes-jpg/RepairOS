'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { ProductLabelsPrint } from '@/components/print/InventoryPrint';
import { RequirePermission } from '@/components/RequirePermission';

function Inner() {
  const sp = useSearchParams();
  return <ProductLabelsPrint jobKey={sp.get('job')} />;
}

/** `/print/products/labels?job={key}` (spec sprint4 §11.1): the job lives in sessionStorage, never in the URL. */
export default function ProductLabelsPrintPage() {
  return (
    <RequirePermission permission="inventory.view">
      <Suspense>
        <Inner />
      </Suspense>
    </RequirePermission>
  );
}
