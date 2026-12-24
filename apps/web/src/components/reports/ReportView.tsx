'use client';

import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { REPORT_KEYS, type ReportKey } from '@repairos/contracts';
import { Suspense } from 'react';
import { NoAccess } from '@/components/PageStates';
import { can } from '@/lib/permissions';
import { useSession } from '@/lib/shop-context';
import { useReportState } from './ReportPage';
import { REPORT_COMPONENTS } from './reports';

function isReportKey(k: string): k is ReportKey {
  return (REPORT_KEYS as readonly string[]).includes(k);
}

function Inner({ reportKey }: { reportKey: ReportKey }) {
  const rs = useReportState(reportKey);
  const Body = REPORT_COMPONENTS[reportKey];
  return <Body rs={rs} />;
}

/** /reports/:key — unknown key → "This report doesn't exist" (spec sprint6 §2.3). */
export function ReportView({ reportKey }: { reportKey: string }) {
  const { me } = useSession();
  if (!can(me.permissions, 'reports.view')) return <NoAccess />;
  if (!isReportKey(reportKey))
    return (
      <EmptyState
        headingLevel={1}
        title="This report doesn't exist"
        description="It may have moved. All reports are listed on the Reports page."
        actions={<Button label="All reports" variant="primary" href="/reports" />}
      />
    );
  return (
    <Suspense>
      <Inner reportKey={reportKey} />
    </Suspense>
  );
}
