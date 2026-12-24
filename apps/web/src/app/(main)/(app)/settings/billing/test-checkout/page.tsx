import { Suspense } from 'react';
import { FakeCheckoutPage } from '@/components/billing/FakeProviderPages';

export default function TestCheckoutPage() {
  return (
    <Suspense>
      <FakeCheckoutPage />
    </Suspense>
  );
}
