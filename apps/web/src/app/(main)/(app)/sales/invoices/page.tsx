'use client';

import { Suspense } from 'react';
import { InvoiceListPage } from '@/components/sales/InvoicePages';
import { SalesFrame } from '@/components/sales/SalesFrame';

/** `/sales/invoices` (spec sprint5 §9). */
export default function Page() {
  return (
    <SalesFrame tab="invoices">
      <title>Invoices · Sales · RepairOS</title>
      <Suspense>
        <InvoiceListPage />
      </Suspense>
    </SalesFrame>
  );
}
