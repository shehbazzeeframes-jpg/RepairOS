'use client';

import { useParams } from 'next/navigation';
import { SessionPage } from '@/components/sales/RegisterPage';
import { SalesFrame } from '@/components/sales/SalesFrame';

/** `/sales/register/sessions/[id]` (spec sprint5 §4.8). */
export default function Page() {
  const { id } = useParams<{ id: string }>();
  return (
    <SalesFrame tab="register" isDetailPage>
      <SessionPage id={id} />
    </SalesFrame>
  );
}
