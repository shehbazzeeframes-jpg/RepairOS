'use client';

import { Suspense } from 'react';
import { RowsSkeleton } from '@/components/PageStates';
import { SecurityPage } from '@/components/security/SecurityPage';

/** `/profile/security` (spec sprint7 §9.1, U19): every signed-in user, also in read-only shops. */
export default function Page() {
  return (
    <Suspense fallback={<RowsSkeleton rows={3} label="Loading" />}>
      <SecurityPage />
    </Suspense>
  );
}
