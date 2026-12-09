'use client';

import { PrintDocument } from '@repairos/contracts';
import { notFound, useParams, useSearchParams } from 'next/navigation';
import { PrintPreview } from '@/components/print/PrintPreview';
import { RequirePermission } from '@/components/RequirePermission';

/** `/print/tickets/[id]/[document]?format=&copies=&sample=1` (contracts `PRINT_PATHS.webPrintView`). */
export default function PrintPage() {
  const params = useParams<{ id: string; document: string }>();
  const search = useSearchParams();
  const doc = PrintDocument.safeParse(params.document);
  if (!doc.success) notFound();
  const copies = Math.min(5, Math.max(1, Number(search.get('copies') ?? 1) || 1));
  const isSample = search.get('sample') === '1';
  return (
    <RequirePermission permission={isSample ? 'settings.manage' : 'tickets.view'}>
      <PrintPreview
        ticketId={params.id}
        document={doc.data}
        format={search.get('format')}
        copies={copies}
        isSample={isSample}
        isSameTab={search.get('sameTab') === '1'}
      />
    </RequirePermission>
  );
}
