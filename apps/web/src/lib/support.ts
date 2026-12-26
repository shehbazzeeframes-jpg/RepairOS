import type { MeBilling, SupportRequestContext } from '@repairos/contracts';

/**
 * Contact support helpers (CS1, spec §6). The context the browser sends is limited to the path (never the query
 * string), the app version, a browser label and the last request id the app showed; the API adds shop, role, market
 * and billing from the session so they can't be forged.
 */

let lastErrorRequestId: string | null = null;

/** Called where the app shows a request id (PageLoadError); kept in memory for this tab only. */
export function noteErrorRequestId(id: string | null | undefined): void {
  if (id) lastErrorRequestId = id;
}

export function lastNotedErrorRequestId(): string | null {
  return lastErrorRequestId;
}

/** Build-time version (Vercel's commit SHA, or NEXT_PUBLIC_APP_VERSION), short. */
export function appVersion(env: Record<string, string | undefined> = process.env): string {
  const v = env.NEXT_PUBLIC_APP_VERSION ?? env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ?? '';
  return v ? v.slice(0, 12) : 'dev';
}

/** "Chrome 131 on Windows" from a user-agent string; never more than the browser, major version and OS. */
export function browserLabel(ua: string): string {
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad|iPod/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : null;
  const browsers: [string, RegExp][] = [
    ['Edge', /Edg(?:e|A|iOS)?\/(\d+)/],
    ['Opera', /OPR\/(\d+)/],
    ['Samsung Internet', /SamsungBrowser\/(\d+)/],
    ['Firefox', /(?:Firefox|FxiOS)\/(\d+)/],
    ['Chrome', /(?:Chrome|CriOS)\/(\d+)/],
    ['Safari', /Version\/(\d+).*Safari/],
  ];
  const hit = browsers.map(([name, re]) => [name, re.exec(ua)?.[1]] as const).find(([, v]) => v);
  const browser = hit ? `${hit[0]} ${hit[1]}` : 'Unknown browser';
  return os ? `${browser} on ${os}` : browser;
}

/** Path only: strips the query string and hash (CS1.2). */
export function pathOnly(path: string): string {
  const p = path.split(/[?#]/)[0] ?? '/';
  return p.startsWith('/') ? p : `/${p}`;
}

export function supportContext(path: string, ua: string): SupportRequestContext {
  const last = lastNotedErrorRequestId();
  return {
    path: pathOnly(path).slice(0, 500),
    appVersion: appVersion(),
    browser: browserLabel(ua).slice(0, 200),
    ...(last ? { lastErrorRequestId: last } : {}),
  };
}

/** "Trial, 6 days left" style line for the "We'll include" list. */
export function billingLine(b: MeBilling | null): string {
  if (!b) return 'Unknown';
  switch (b.status) {
    case 'TRIALING':
      return b.trialDaysLeft !== null
        ? `Trial, ${b.trialDaysLeft} ${b.trialDaysLeft === 1 ? 'day' : 'days'} left`
        : 'Trial';
    case 'ACTIVE':
      return 'Subscribed';
    case 'PAST_DUE':
    case 'UNPAID':
      return 'Payment failed';
    case 'CANCELED':
      return 'Subscription ended';
    case 'COMPLIMENTARY':
      return 'Complimentary';
    case 'TRIAL_ENDED':
      return 'Trial ended';
    case 'COMPLIMENTARY_ENDED':
      return 'Complimentary period ended';
  }
}

/** "15:10" from a Retry-After in seconds, in the browser's clock. */
export function retryAtLabel(
  retryAfterSeconds: number | null | undefined,
  locale: string,
  now: Date = new Date(),
): string | null {
  if (!retryAfterSeconds || retryAfterSeconds <= 0) return null;
  return new Date(now.getTime() + retryAfterSeconds * 1000).toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
  });
}
