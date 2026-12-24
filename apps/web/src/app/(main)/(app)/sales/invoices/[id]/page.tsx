'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { InvoiceDetailPage } from '@/components/sales/InvoicePages';
import { SalesFrame } from '@/components/sales/SalesFrame';

/** `/sales/invoices/[id]` (spec sprint5 §10). */
export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <SalesFrame tab="invoices" isDetailPage>
      <Suspense>
        <InvoiceDetailPage id={id} />
      </Suspense>
    </SalesFrame>
  );
}
