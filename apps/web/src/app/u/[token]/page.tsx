import type { Metadata } from 'next';
import { UnsubscribeView } from '@/components/public/UnsubscribeView';

// Dynamic so every response carries its own CSP nonce (proxy.ts).
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Email updates',
  robots: { index: false, follow: false, nocache: true },
  referrer: 'no-referrer',
};

export default async function UnsubscribeRoute({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <UnsubscribeView token={token} />;
}
