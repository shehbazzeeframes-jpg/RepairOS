'use client';

/**
 * "Which register is this computer" (spec sprint5 §3.3, E9, G15): stored in localStorage under
 * `registerChoiceKey(shopId)`. One active register → chosen automatically. Several and no valid choice → the picker
 * is needed; a stored register that was archived is reported by name.
 */
import { registerChoiceKey, type Register } from '@repairos/contracts';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useRegisters } from './sales-queries';
import { useShopId } from './shop-context';

export function readRegisterChoice(shopId: string): string | null {
  try {
    return window.localStorage.getItem(registerChoiceKey(shopId));
  } catch {
    return null;
  }
}

export function writeRegisterChoice(shopId: string, id: string): void {
  try {
    window.localStorage.setItem(registerChoiceKey(shopId), id);
    window.dispatchEvent(new CustomEvent('repairos:register-choice', { detail: { shopId, id } }));
  } catch {
    // ignore (private mode)
  }
}

export interface RegisterResolution {
  register: Register | null;
  needsPicker: boolean;
  /** Name of the remembered register when it was archived. */
  archivedName: string | null;
}

/** Pure: which register to use given the list and the stored id. */
export function resolveRegister(all: readonly Register[], storedId: string | null): RegisterResolution {
  const active = all.filter((r) => !r.archivedAt);
  const stored = storedId ? all.find((r) => r.id === storedId) : undefined;
  if (stored && !stored.archivedAt) return { register: stored, needsPicker: false, archivedName: null };
  if (active.length === 1) return { register: active[0]!, needsPicker: false, archivedName: null };
  if (active.length === 0) return { register: null, needsPicker: false, archivedName: null };
  return { register: null, needsPicker: true, archivedName: stored?.archivedAt ? stored.name : null };
}

export function useRegister(enabled = true) {
  const shopId = useShopId();
  const query = useRegisters(enabled);
  const subscribe = useCallback((on: () => void) => {
    window.addEventListener('repairos:register-choice', on);
    window.addEventListener('storage', on);
    return () => {
      window.removeEventListener('repairos:register-choice', on);
      window.removeEventListener('storage', on);
    };
  }, []);
  const storedId = useSyncExternalStore(subscribe, () => readRegisterChoice(shopId), () => null);
  const all = query.data?.items ?? [];
  const res = resolveRegister(all, storedId);
  // Remember the automatic choice so other pages agree.
  useEffect(() => {
    if (res.register && res.register.id !== storedId) writeRegisterChoice(shopId, res.register.id);
  }, [res.register, storedId, shopId]);
  const choose = useCallback((id: string) => writeRegisterChoice(shopId, id), [shopId]);
  return {
    ...res,
    active: all.filter((r) => !r.archivedAt),
    all,
    session: res.register?.openSession ?? null,
    isLoading: query.isPending,
    error: query.error,
    refetch: query.refetch,
    choose,
  };
}
export type RegisterState = ReturnType<typeof useRegister>;
