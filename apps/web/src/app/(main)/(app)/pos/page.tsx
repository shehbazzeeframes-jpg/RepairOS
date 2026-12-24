import { permanentRedirect } from 'next/navigation';

/** Sprint 5: the POS lives under Sales (spec sprint5 §1.1); `/pos` bookmarks keep working. */
export default function PosPage() {
  permanentRedirect('/sales');
}
