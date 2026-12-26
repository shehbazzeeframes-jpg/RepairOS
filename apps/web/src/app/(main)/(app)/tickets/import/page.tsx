'use client';

import { ImportWizardPage } from '@/components/imports/ImportWizardPage';

/** `/tickets/import` (spec sprint7 §8, U20). Permission `data.import`, flag `import.openTickets`. */
export default function Page() {
  return <ImportWizardPage kind="tickets" />;
}
