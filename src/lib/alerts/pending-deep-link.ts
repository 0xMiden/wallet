import { getStorageProvider } from 'lib/platform/storage-adapter';

import { ALERT_DEEP_LINK_TTL_MS, ALERTS_PENDING_DEEP_LINK_KEY } from './constants';
import { sanitizeAlertRoute } from './deep-link';
import type { PendingAlertDeepLink } from './types';

function readMemoryFallback(): PendingAlertDeepLink | null {
  return inMemoryPending;
}

let inMemoryPending: PendingAlertDeepLink | null = null;

function isExpired(entry: PendingAlertDeepLink, now: number): boolean {
  return !Number.isFinite(entry.createdAt) || now - entry.createdAt > ALERT_DEEP_LINK_TTL_MS;
}

function normalizeEntry(raw: unknown, now: number): PendingAlertDeepLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<PendingAlertDeepLink>;
  const route = sanitizeAlertRoute(candidate.route);
  if (route === '/') return null;
  const createdAt = typeof candidate.createdAt === 'number' ? candidate.createdAt : now;
  const entry: PendingAlertDeepLink = {
    route,
    ...(typeof candidate.accountPublicKey === 'string' && candidate.accountPublicKey
      ? { accountPublicKey: candidate.accountPublicKey }
      : {}),
    ...(typeof candidate.alertId === 'string' && candidate.alertId ? { alertId: candidate.alertId } : {}),
    createdAt
  };
  return isExpired(entry, now) ? null : entry;
}

/** Persists a validated post-unlock deep-link so locked taps survive Face ID / passcode / password unlock. */
export async function setPendingAlertDeepLink(
  input: Omit<PendingAlertDeepLink, 'createdAt'> & { createdAt?: number }
): Promise<PendingAlertDeepLink | null> {
  const now = input.createdAt ?? Date.now();
  const normalized = normalizeEntry({ ...input, createdAt: now }, now);
  if (!normalized) {
    await clearPendingAlertDeepLink();
    return null;
  }
  inMemoryPending = normalized;
  try {
    await getStorageProvider().set({ [ALERTS_PENDING_DEEP_LINK_KEY]: normalized });
  } catch {
    // Keep in-memory fallback when platform storage is unavailable (e.g., restricted test env)
  }
  return normalized;
}

/** Reads and clears the pending deep-link atomically once unlock succeeds. */
export async function consumePendingAlertDeepLink(now = Date.now()): Promise<PendingAlertDeepLink | null> {
  let stored: PendingAlertDeepLink | null = readMemoryFallback();
  inMemoryPending = null;
  try {
    const res = await getStorageProvider().get([ALERTS_PENDING_DEEP_LINK_KEY]);
    await getStorageProvider().remove([ALERTS_PENDING_DEEP_LINK_KEY]);
    const fromStorage = normalizeEntry(res?.[ALERTS_PENDING_DEEP_LINK_KEY], now);
    if (fromStorage) stored = fromStorage;
  } catch {
    // Ignore storage read/remove errors and rely on normalized in-memory entry
  }
  if (!stored || isExpired(stored, now)) return null;
  return normalizeEntry(stored, now);
}

/** Synchronously peeks the in-memory pending deep-link (used by synchronous unlock reloads or tests). */
export function peekPendingAlertDeepLink(now = Date.now()): PendingAlertDeepLink | null {
  if (!inMemoryPending || isExpired(inMemoryPending, now)) return null;
  return inMemoryPending;
}

export async function clearPendingAlertDeepLink(): Promise<void> {
  inMemoryPending = null;
  try {
    await getStorageProvider().remove([ALERTS_PENDING_DEEP_LINK_KEY]);
  } catch {
    // Ignore storage failures on cleanup
  }
}
