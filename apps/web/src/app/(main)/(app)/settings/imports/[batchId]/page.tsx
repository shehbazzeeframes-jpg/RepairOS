'use client';

import { useParams } from 'next/navigation';
import { ImportDetail } from '@/components/imports/ImportsHistory';

/** `/settings/imports/[batchId]` (spec sprint7 §8.10). */
export default function Page() {
  const { batchId } = useParams<{ batchId: string }>();
  return <ImportDetail key={batchId} batchId={batchId} />;
}
