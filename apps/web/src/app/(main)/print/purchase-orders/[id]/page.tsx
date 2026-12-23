'use client';

import { useParams } from 'next/navigation';
import { PurchaseOrderPrint } from '@/components/print/InventoryPrint';
import { RequirePermission } from '@/components/RequirePermission';

/** `/print/purchase-orders/[id]` (spec sprint4 §13.5). */
export default function PurchaseOrderPrintPage() {
  const { id } = useParams<{ id: string }>();
  return (
    <RequirePermission permission="purchasing.manage">
      <PurchaseOrderPrint id={id} />
    </RequirePermission>
  );
}
