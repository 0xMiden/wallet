import { inStorageTurn } from 'lib/miden/front/storage';
import { getStorageProvider } from 'lib/platform/storage-adapter';

import { ALERT_DEEP_LINK_TTL_MS, ALERTS_PENDING_DEEP_LINK_KEY } from './constants';
import { bindMarginAlertRoute } from './deep-link';
import type { PendingAlertDeepLink } from './types';

let inMemoryPending: PendingAlertDeepLink | null = null;

function isExpired(entry: PendingAlertDeepLink, now: number): boolean {
  return !Number.isFinite(entry.createdAt) || now - entry.createdAt > ALERT_DEEP_LINK_TTL_MS;
}

function normalizeEntry(raw: unknown, now: number): PendingAlertDeepLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<PendingAlertDeepLink>;
  const alertId = typeof candidate.alertId === 'string' && candidate.alertId ? candidate.alertId : undefined;
  const route = bindMarginAlertRoute(candidate.route, alertId);
  if (route === '/') return null;
  const createdAt = typeof candidate.createdAt === 'number' ? candidate.createdAt : now;
  const entry: PendingAlertDeepLink = {
    route,
    ...(typeof candidate.accountPublicKey === 'string' && candidate.accountPublicKey
      ? { accountPublicKey: candidate.accountPublicKey }
      : {}),
    ...(alertId ? { alertId } : {}),
    createdAt
  };
  return isExpired(entry, now) ? null : entry;
}

function takeMemoryFallback(
  now: number,
  matches?: (link: PendingAlertDeepLink) => boolean
): PendingAlertDeepLink | null {
  const memory = normalizeEntry(inMemoryPending, now);
  if (memory && matches && !matches(memory)) return null;
  inMemoryPending = null;
  return memory;
}

async function removeStoredLink(): Promise<boolean> {
  try {
    await getStorageProvider().remove([ALERTS_PENDING_DEEP_LINK_KEY]);
    return true;
  } catch {
    return false;
  }
}

async function clearStoredLink(): Promise<void> {
  inMemoryPending = null;
  try {
    await getStorageProvider().remove([ALERTS_PENDING_DEEP_LINK_KEY]);
  } catch {
    // Ignore storage failures on cleanup
  }
}

/** Persists a validated post-unlock deep-link so locked taps survive Face ID / passcode / password unlock. */
export async function setPendingAlertDeepLink(
  input: Omit<PendingAlertDeepLink, 'createdAt'> & { createdAt?: number }
): Promise<PendingAlertDeepLink | null> {
  return inStorageTurn(ALERTS_PENDING_DEEP_LINK_KEY, async () => {
    const now = input.createdAt ?? Date.now();
    const normalized = normalizeEntry({ ...input, createdAt: now }, now);
    if (!normalized) {
      await clearStoredLink();
      return null;
    }
    try {
      await getStorageProvider().set({ [ALERTS_PENDING_DEEP_LINK_KEY]: normalized });
    } catch {
      // One local fallback when this realm cannot persist. A stored entry still wins on claim.
      inMemoryPending = normalized;
      return normalized;
    }
    inMemoryPending = null;
    return normalized;
  });
}

/**
 * Claims the pending deep-link once. Set, clear, and claim share one storage turn, so a link written
 * while a claim is removing the previous value stays stored. A persisted link is returned only after
 * that same turn removes it.
 */
export async function consumePendingAlertDeepLink(
  now = Date.now(),
  matches?: (link: PendingAlertDeepLink) => boolean
): Promise<PendingAlertDeepLink | null> {
  return inStorageTurn(ALERTS_PENDING_DEEP_LINK_KEY, async () => {
    let raw: unknown;
    try {
      const res = await getStorageProvider().get([ALERTS_PENDING_DEEP_LINK_KEY]);
      raw = res?.[ALERTS_PENDING_DEEP_LINK_KEY];
    } catch {
      return takeMemoryFallback(now, matches);
    }

    if (raw != null) {
      const persisted = normalizeEntry(raw, now);
      if (persisted && matches && !matches(persisted)) return null;
      if (!(await removeStoredLink())) return null;
      if (persisted) {
        inMemoryPending = null;
        return persisted;
      }
    }

    return takeMemoryFallback(now, matches);
  });
}

export async function clearPendingAlertDeepLink(): Promise<void> {
  await inStorageTurn(ALERTS_PENDING_DEEP_LINK_KEY, clearStoredLink);
}
