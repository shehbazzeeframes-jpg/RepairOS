'use client';

import { useParams } from 'next/navigation';
import { CreditNotePage } from '@/components/sales/InvoicePages';
import { SalesFrame } from '@/components/sales/SalesFrame';

/** `/sales/credit-notes/[id]` (spec sprint5 §11.3). */
export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <SalesFrame tab="invoices" isDetailPage>
      <CreditNotePage id={id} />
    </SalesFrame>
  );
}
