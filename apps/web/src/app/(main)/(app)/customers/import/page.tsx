'use client';

import { ImportWizardPage } from '@/components/imports/ImportWizardPage';

/** `/customers/import` (spec sprint7 §8, U20). Permission `data.import`. */
export default function Page() {
  return <ImportWizardPage kind="customers" />;
}
