'use client';

import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { PriceListPage } from '@/components/settings/PriceListPage';

function Inner() {
  const search = useSearchParams();
  return <PriceListPage initialTab={search.get('tab')} />;
}

/** `/settings/price-list?tab=services|parts`; the page itself checks pricelist.manage / inventory.manage. */
export default function PriceListRoute() {
  return (
    <Suspense>
      <Inner />
    </Suspense>
  );
}
