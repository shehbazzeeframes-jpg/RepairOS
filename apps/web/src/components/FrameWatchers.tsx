'use client';

/*
 * Frame side effects (spec sprint7 §3.4, §8.7, U21, §9.10): the "import done" toast while the user is elsewhere, the
 * "You used a backup code" toast after sign-in and the "Email verified" toast after the verification link.
 */

import { Button } from '@astryxdesign/core/Button';
import { useToast } from '@astryxdesign/core/Toast';
import { useQueryClient } from '@tanstack/react-query';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef } from 'react';
import { isActiveStatus, n, useImportBatch } from '@/lib/imports-api';
import { meQueryKey } from '@/lib/me';
import { useSession } from '@/lib/shop-context';
import { takeBackupCodeUsed } from '@/lib/sign-in-notes';

/** Polls the running batch only while `me.runningImport` is set (contract ask 17); toasts once when it settles. */
function ImportDoneWatcher() {
  const { me, shop } = useSession();
  const pathname = usePathname();
  const router = useRouter();
  const qc = useQueryClient();
  const showToast = useToast();
  const running = me.runningImport ?? null;
  const batchId = running?.startedByMe ? running.batchId : null;
  const batch = useImportBatch(shop.id, batchId);
  const told = useRef<string | null>(null);
  const b = batch.data;
  useEffect(() => {
    if (!b || isActiveStatus(b.status) || told.current === b.id) return;
    told.current = b.id;
    void qc.invalidateQueries({ queryKey: meQueryKey });
    // The wizard and the detail page show the result themselves.
    if (pathname.startsWith('/customers/import') || pathname.startsWith('/tickets/import') || pathname.startsWith(`/settings/imports/${b.id}`)) return;
    const what = b.kind === 'customers' ? 'customer' : 'open repair';
    const body =
      b.status === 'FAILED'
        ? `Your ${what} import stopped at row ${n(b.progressRows, shop.locale)}`
        : `Your ${what} import is done: ${n(b.createdCount, shop.locale)} imported`;
    showToast({
      body,
      type: b.status === 'FAILED' ? 'error' : undefined,
      endContent: <Button label="View" size="sm" variant="ghost" onClick={() => router.push(`/settings/imports/${encodeURIComponent(b.id)}`)} />,
    });
  }, [b, pathname, qc, router, shop.locale, showToast]);
  return null;
}

function SignInToasts() {
  const { me } = useSession();
  const showToast = useToast();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const qc = useQueryClient();
  const done = useRef(false);
  useEffect(() => {
    if (done.current) return;
    done.current = true;
    if (takeBackupCodeUsed()) {
      const left = me.user.backupCodesLeft;
      showToast({
        body: typeof left === 'number' ? `You used a backup code. ${left} left.` : 'You used a backup code.',
        endContent: <Button label="Get new codes" size="sm" variant="ghost" onClick={() => router.push('/profile/security')} />,
      });
    }
  }, [me.user.backupCodesLeft, router, showToast]);
  useEffect(() => {
    if (params.get('verified') === '1') {
      showToast({ body: 'Email verified. You can now subscribe and invite your team.' });
      void qc.invalidateQueries({ queryKey: meQueryKey });
      router.replace(pathname, { scroll: false });
    }
  }, [params, pathname, qc, router, showToast]);
  return null;
}

export function FrameWatchers() {
  return (
    <>
      <ImportDoneWatcher />
      <Suspense fallback={null}>
        <SignInToasts />
      </Suspense>
    </>
  );
}
