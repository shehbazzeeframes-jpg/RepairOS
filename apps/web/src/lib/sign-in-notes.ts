'use client';

/** Sign-in → app hand-over (spec sprint7 §3.4): the app frame toasts "You used a backup code. 7 left." once. */
const KEY = 'repairos.backupCodeUsed';

export function noteBackupCodeUsed(): void {
  try {
    sessionStorage.setItem(KEY, '1');
  } catch {
    // Private mode without storage: the Security page still shows the count.
  }
}

export function takeBackupCodeUsed(): boolean {
  try {
    const v = sessionStorage.getItem(KEY) === '1';
    sessionStorage.removeItem(KEY);
    return v;
  } catch {
    return false;
  }
}
