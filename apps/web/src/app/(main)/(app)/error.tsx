'use client';

/* Spec sprint6 §15.2: an unexpected render error inside the app frame keeps the nav and offers Try again. */

import { PageLoadError } from '@/components/PageStates';

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <PageLoadError error={error} onRetry={reset} title="Something went wrong on this page" description="Try again. If it keeps happening, reload the page." headingLevel={1} />;
}
