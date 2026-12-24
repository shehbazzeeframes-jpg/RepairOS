'use client';

import { useEffect, useSyncExternalStore } from 'react';

/**
 * A screen can take over a global single-key shortcut while it is mounted (spec sprint5 §0.4: N on the sale complete
 * screen is New sale, not the global New ticket). The global hotkey reads `useKeyClaimed(key)` into its `isDisabled`.
 */
const claims = new Map<string, number>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useClaimKey(key: string, isActive = true): void {
  useEffect(() => {
    if (!isActive) return;
    claims.set(key, (claims.get(key) ?? 0) + 1);
    emit();
    return () => {
      claims.set(key, (claims.get(key) ?? 1) - 1);
      emit();
    };
  }, [key, isActive]);
}

export function useKeyClaimed(key: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (claims.get(key) ?? 0) > 0,
    () => false,
  );
}
