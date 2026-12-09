import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { QuotePrototype } from '@/components/prototype/QuotePrototype';
import { isPrototypeEnabled } from '@/lib/prototypes';

export const metadata: Metadata = { title: 'Quote prototype', robots: { index: false } };

/** Sprint 3 design prototype: ticket line items, totals and the quote (US/UK/PK). Dev-only: 404 in production. */
export default function QuotePrototypePage() {
  if (
    !isPrototypeEnabled({
      NODE_ENV: process.env.NODE_ENV,
      NEXT_PUBLIC_PROTOTYPES: process.env.NEXT_PUBLIC_PROTOTYPES,
    })
  ) {
    notFound();
  }
  return <QuotePrototype />;
}
