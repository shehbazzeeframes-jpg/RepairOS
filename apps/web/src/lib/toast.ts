'use client';

/*
 * The app's `useToast` (Astryx's, wrapped once as its docs suggest): a 503 "RepairOS is busy" toast raised by a screen
 * is shown as the shared non-destructive busy toast instead of a red error (see `service-busy.ts`). Import this, not
 * `@astryxdesign/core/Toast`'s `useToast` (lint rule).
 */

// eslint-disable-next-line no-restricted-imports -- the one place that wraps Astryx's hook
import { useToast as useAstryxToast, type ShowToastFn } from '@astryxdesign/core/Toast';
import { useCallback } from 'react';
import { softenBusyToast } from './service-busy';

export function useToast(): ShowToastFn {
  const show = useAstryxToast();
  return useCallback<ShowToastFn>((options) => show(softenBusyToast(options)), [show]);
}
