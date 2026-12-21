const KEY_INTERVAL_MS = 60_000;
const REALM_WINDOW_MS = 600_000;
const REALM_LIMIT = 30;

export function buildClosedNames(values: readonly string[], literals: readonly string[] = []): ReadonlySet<string> {
  return new Set([...literals, ...values.flatMap(value => [value, ...value.split('_')])]);
}

export interface DiagnosticRateLimiter {
  allow(key: string): boolean;
  record(key: string): void;
  admit(key: string): boolean;
  reset(): void;
}

export function createDiagnosticRateLimiter(): DiagnosticRateLimiter {
  const lastSentByKey = new Map<string, number>();
  let sentAt: number[] = [];

  const allow = (key: string): boolean => {
    const now = performance.now();
    const lastSent = lastSentByKey.get(key);
    if (lastSent !== undefined && now - lastSent < KEY_INTERVAL_MS) return false;
    sentAt = sentAt.filter(time => now - time < REALM_WINDOW_MS);
    return sentAt.length < REALM_LIMIT;
  };

  const record = (key: string): void => {
    const now = performance.now();
    lastSentByKey.set(key, now);
    sentAt.push(now);
  };

  return {
    allow,
    record,
    admit(key: string): boolean {
      if (!allow(key)) return false;
      record(key);
      return true;
    },
    reset(): void {
      lastSentByKey.clear();
      sentAt = [];
    }
  };
}
