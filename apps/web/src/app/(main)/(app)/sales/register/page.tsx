'use client';

import { RegisterPage } from '@/components/sales/RegisterPage';
import { SalesFrame } from '@/components/sales/SalesFrame';

/** `/sales/register` (spec sprint5 §4.4). */
export default function Page() {
  return (
    <SalesFrame tab="register">
      <title>Register · Sales · RepairOS</title>
      <RegisterPage />
    </SalesFrame>
  );
}
