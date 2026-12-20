import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

/**
 * Returns true when wallet lock status and active account public key are compatible
 * with running or applying scoped venue state for `accountId`.
 */
export function isWalletAccountScopeCompatible(
  accountId: string,
  status?: WalletStatus,
  currentAccountPublicKey?: string | null
): boolean {
  if (status === WalletStatus.Locked) return false;
  if (status === WalletStatus.Ready && currentAccountPublicKey !== accountId) {
    return false;
  }
  return true;
}

/**
 * Reads `useWalletStore` when available and checks whether `accountId` is active.
 */
export function isCurrentWalletAccountScopeActive(accountId: string): boolean {
  const walletState = typeof useWalletStore?.getState === 'function' ? useWalletStore.getState() : undefined;
  if (!walletState) return true;
  return isWalletAccountScopeCompatible(accountId, walletState.status, walletState.currentAccount?.publicKey);
}

export function hasCompleteAvailabilityConfig(
  snapshot: BridgeConfigSnapshot | undefined,
  featureSection: 'perps' | 'predictions'
): snapshot is BridgeConfigSnapshot {
  return Boolean(
    snapshot &&
    snapshot.status === 'ready' &&
    snapshot.config?.features &&
    snapshot.config[featureSection]?.platforms &&
    snapshot.geo
  );
}

export interface SharedTransferReconcileContext {
  lockEpoch: number;
  hadActiveTransfers: boolean;
}

/**
 * Creates a per-account serialized reconciler runner that prevents concurrent
 * close-only/open passes for the same account from interleaving and always
 * syncs active transfer state afterward.
 */
export function createSharedTransferReconciler<
  TInput extends { accountId: string; closeOnly: boolean; snapshot?: BridgeConfigSnapshot }
>(deps: {
  featureSection: 'perps' | 'predictions';
  isCloseOnlyFromSnapshot: (snapshot: BridgeConfigSnapshot) => boolean;
  getEpoch: () => number;
  isScopeActive: (input: TInput, lockEpoch: number) => boolean;
  getHadActiveTransfers?: () => boolean;
  reconcile: (input: TInput) => Promise<{ checked: number; updated: number }>;
  beforeSyncActive?: (
    input: TInput,
    result: { checked: number; updated: number } | undefined,
    context: SharedTransferReconcileContext
  ) => Promise<void>;
  syncActiveTransfers: (accountId: string, lockEpoch: number) => Promise<unknown>;
}): (input: TInput) => Promise<{ checked: number; updated: number }> {
  const inFlightReconcileByAccount = new Map<string, Promise<{ checked: number; updated: number }>>();

  return (input: TInput) => {
    const lockEpoch = deps.getEpoch();
    if (!deps.isScopeActive(input, lockEpoch)) {
      return Promise.resolve({ checked: 0, updated: 0 });
    }
    const effectiveCloseOnly =
      input.closeOnly ||
      (hasCompleteAvailabilityConfig(input.snapshot, deps.featureSection) &&
        deps.isCloseOnlyFromSnapshot(input.snapshot));
    const key = `${lockEpoch}:${input.accountId}:${effectiveCloseOnly ? 'closeOnly' : 'open'}`;
    const oppositeKey = `${lockEpoch}:${input.accountId}:${effectiveCloseOnly ? 'open' : 'closeOnly'}`;
    const existing = inFlightReconcileByAccount.get(key);
    if (existing) return existing;

    const oppositeInFlight = inFlightReconcileByAccount.get(oppositeKey);
    const effectiveInput =
      effectiveCloseOnly === input.closeOnly ? input : ({ ...input, closeOnly: effectiveCloseOnly } as TInput);
    const hadActiveTransfers = deps.getHadActiveTransfers?.() ?? false;

    let result: { checked: number; updated: number } | undefined;
    let task!: Promise<{ checked: number; updated: number }>;
    task = (async () => {
      try {
        if (oppositeInFlight) {
          await oppositeInFlight.catch(() => undefined);
          if (!deps.isScopeActive(effectiveInput, lockEpoch)) {
            return { checked: 0, updated: 0 };
          }
        }
        result = await deps.reconcile(effectiveInput);
        return result;
      } finally {
        try {
          await deps.beforeSyncActive?.(effectiveInput, result, { lockEpoch, hadActiveTransfers });
        } catch {
          // Best-effort post-reconcile refresh before updating active transfer flags.
        }
        try {
          await deps.syncActiveTransfers(input.accountId, lockEpoch);
        } finally {
          if (inFlightReconcileByAccount.get(key) === task) {
            inFlightReconcileByAccount.delete(key);
          }
        }
      }
    })();

    inFlightReconcileByAccount.set(key, task);
    return task;
  };
}

/** Epoch-scoped set tracking accounts needing a background burner snapshot refresh retry. */
export function createPendingSnapshotRefreshTracker(getCurrentEpoch: () => number) {
  const accounts = new Set<string>();
  const listeners = new Set<() => void>();
  let trackedEpoch: number | undefined;

  const notify = () => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    has(accountId: string, expectedEpoch: number): boolean {
      return trackedEpoch === expectedEpoch && accounts.has(accountId);
    },
    mark(accountId: string, expectedEpoch: number): void {
      if (getCurrentEpoch() !== expectedEpoch) return;
      if (trackedEpoch !== expectedEpoch) {
        accounts.clear();
        trackedEpoch = expectedEpoch;
      }
      if (!accounts.has(accountId)) {
        accounts.add(accountId);
        notify();
      }
    },
    clear(accountId: string, expectedEpoch: number): void {
      if (trackedEpoch === expectedEpoch && accounts.delete(accountId)) {
        notify();
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
