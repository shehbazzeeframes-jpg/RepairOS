'use client';

import { Suspense } from 'react';
import { PosPage } from '@/components/sales/PosPage';
import { SalesFrame } from '@/components/sales/SalesFrame';

/** `/sales` — New sale (spec sprint5 §5). */
export default function Page() {
  return (
    <SalesFrame tab="new">
      <title>New sale · Sales · RepairOS</title>
      <Suspense>
        <PosPage />
      </Suspense>
    </SalesFrame>
  );
}
