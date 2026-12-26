'use client';

import { useEffect } from 'react';
import { onServiceBusy, serviceBusyToast } from '@/lib/service-busy';
import { useToast } from '@/lib/toast';

/** PERF-02: shows the server's "RepairOS is busy right now…" message once per burst of 503s, as an info toast. */
export function ServiceBusyNotice() {
  const showToast = useToast();
  useEffect(() => onServiceBusy((message) => void showToast(serviceBusyToast(message))), [showToast]);
  return null;
}
