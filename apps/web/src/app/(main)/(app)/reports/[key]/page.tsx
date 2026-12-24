import { ReportView } from '@/components/reports/ReportView';

export default async function ReportKeyPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  return <ReportView reportKey={key} />;
}
