/** Per-browser print conveniences (last receipt format used on this device, spec §7.1). */
export const LAST_RECEIPT_FORMAT_KEY = 'repairos.print.receiptFormat';

export function readLocal(key: string): string | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function writeLocal(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // private mode / blocked storage: the shop default is used next time
  }
}
