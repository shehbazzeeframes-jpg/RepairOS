'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { ReceivePage } from '@/components/inventory/ReceivePage';
import { RequirePermission } from '@/components/RequirePermission';

export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="purchasing.manage" anyOf={['purchasing.receive']}>
      <Suspense>
        <ReceivePage key={id} id={id} />
      </Suspense>
    </RequirePermission>
  );
}
