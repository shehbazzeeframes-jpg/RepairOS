'use client';

import { useParams, useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { SalesPrintPreview } from '@/components/sales/SalesPrint';

function Inner() {
  const { id } = useParams<{ id: string }>();
  const q = useSearchParams();
  return <SalesPrintPreview kind="register_session" id={id} format={q.get('format')} live={q.get('live') === '1'} />;
}

/** `/print/register-sessions/[id]?format=THERMAL_80|FULL_PAGE` (spec sprint5 §13.1). Permissions follow the API's print-data. */
export default function Page() {
  return (
    <Suspense>
      <Inner />
    </Suspense>
  );
}
