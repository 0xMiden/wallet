import { useEffect, useState } from 'react';

import { type CompactLockConfig, readCompactLockConfig } from 'lib/epoch/bridge-in-lock-scan';

import type { RelayRoute } from './relay-deposit-record';

/** The time before the hook reads the lock settings again after a read that failed. */
export const EPOCH_LOCK_CONFIG_RETRY_MS = 30_000;

/** The lock settings of the Epoch allocator for the relay estimate of the Epoch route. */
export interface EpochLockRead {
  /** The settings, or undefined while they are not read, after a failed read, and when the hook is off. */
  config: CompactLockConfig | undefined;
  /** `['epoch']` while the first read is in flight: the Epoch route has no reserve until its estimate is known. */
  pendingRoutes: readonly RelayRoute[];
}

const NO_ROUTES: readonly RelayRoute[] = [];
const EPOCH_PENDING: readonly RelayRoute[] = ['epoch'];
const OFF: EpochLockRead = { config: undefined, pendingRoutes: NO_ROUTES };
const PENDING: EpochLockRead = { config: undefined, pendingRoutes: EPOCH_PENDING };

interface LockRead {
  key: string;
  /** Undefined after a failed read. */
  config: CompactLockConfig | undefined;
}

/**
 * The lock settings of the allocator at `allocatorUrl` on `chainId` (`readCompactLockConfig`, one `/health` read).
 * The relay estimate of the Epoch route builds its calls from them (`relay-fee-estimate.ts`).
 *
 * The hook reads only while `enabled` (the `deduct` gas mode, with the Epoch route offered). It reads once for each
 * allocator and chain, and again every `EPOCH_LOCK_CONFIG_RETRY_MS` after a failed read. A failed read gives no
 * settings and no pending route: the Epoch route then keeps the fee limit, and the screen shows no error for it.
 */
export function useEpochLockConfig(allocatorUrl: string | undefined, chainId: number, enabled: boolean): EpochLockRead {
  const key = enabled && allocatorUrl !== undefined ? `${allocatorUrl}:${chainId}` : null;
  const [read, setRead] = useState<LockRead | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (key === null || allocatorUrl === undefined) return undefined;
    let cancelled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    readCompactLockConfig(allocatorUrl, chainId).then(
      config => {
        if (!cancelled) setRead({ key, config });
      },
      (err: unknown) => {
        if (cancelled) return;
        console.warn('[deposit] the Epoch lock settings cannot be read, so the Epoch route keeps the fee limit', err);
        setRead({ key, config: undefined });
        retry = setTimeout(() => setAttempt(count => count + 1), EPOCH_LOCK_CONFIG_RETRY_MS);
      }
    );
    return () => {
      cancelled = true;
      if (retry !== undefined) clearTimeout(retry);
    };
  }, [allocatorUrl, attempt, chainId, key]);

  if (key === null) return OFF;
  if (read === null || read.key !== key) return PENDING;
  return read.config === undefined ? OFF : { config: read.config, pendingRoutes: NO_ROUTES };
}
