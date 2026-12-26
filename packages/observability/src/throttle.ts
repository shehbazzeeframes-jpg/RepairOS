/**
 * Sends each kind of `ALERT …` log line to Sentry at most once per window per process (load test, Sprint 7 §2: a
 * saturated API logged 7,557 `ALERT slow-query sql=BEGIN` lines in 15 minutes, which must not become 7,557 events).
 * The kind is the alert name plus the message with numbers removed, so `slow-query ms=812 sql=BEGIN` and
 * `slow-query ms=905 sql=BEGIN` are one kind. The first message after a window reports how many were suppressed.
 */
export interface AlertThrottle {
  /** The message to send now, or null when this kind was already sent inside the window. */
  admit(message: string, now?: number): string | null;
}

export function alertKind(message: string): string {
  return message
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .slice(0, 120);
}

export function createAlertThrottle(windowMs = 60_000, maxKinds = 500): AlertThrottle {
  const seen = new Map<string, { sentAt: number; suppressed: number }>();
  return {
    admit(message, now = Date.now()) {
      const kind = alertKind(message);
      const entry = seen.get(kind);
      if (entry && now - entry.sentAt < windowMs) {
        entry.suppressed += 1;
        return null;
      }
      if (!entry && seen.size >= maxKinds) {
        // Bounded memory: forget the oldest kind.
        const oldest = seen.keys().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      const suppressed = entry?.suppressed ?? 0;
      seen.delete(kind);
      seen.set(kind, { sentAt: now, suppressed: 0 });
      return suppressed > 0 ? `${message} (+${suppressed} similar in the last window)` : message;
    },
  };
}
