'use client';

import { Banner } from '@astryxdesign/core/Banner';
import { useToast } from '@astryxdesign/core/Toast';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useOnline } from '@/lib/online';

/**
 * Spec sprint6 §15.3: while offline a warning banner (not dismissable); back online the banner goes, queries refetch
 * and a "Back online" toast shows. Writes are disabled through `useCanWrite()`.
 */
export function OfflineBanner() {
  const online = useOnline();
  const wasOffline = useRef(false);
  const qc = useQueryClient();
  const showToast = useToast();
  useEffect(() => {
    if (!online) {
      wasOffline.current = true;
      return;
    }
    if (wasOffline.current) {
      wasOffline.current = false;
      void qc.invalidateQueries();
      showToast({ body: 'Back online' });
    }
  }, [online, qc, showToast]);
  if (online) return null;
  return <Banner status="warning" title="You're offline. Changes won't be saved." description="RepairOS will reconnect automatically." />;
}
