import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';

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
  reconcile: (input: TInput) => Promise<{ checked: number; updated: number }>;
  beforeSyncActive?: (input: TInput, result?: { checked: number; updated: number }) => Promise<void>;
  syncActiveTransfers: (accountId: string) => Promise<unknown>;
}): (input: TInput) => Promise<{ checked: number; updated: number }> {
  const inFlightReconcileByAccount = new Map<string, Promise<{ checked: number; updated: number }>>();

  return (input: TInput) => {
    const effectiveCloseOnly =
      input.closeOnly ||
      (hasCompleteAvailabilityConfig(input.snapshot, deps.featureSection) &&
        deps.isCloseOnlyFromSnapshot(input.snapshot));
    const key = `${input.accountId}:${effectiveCloseOnly ? 'closeOnly' : 'open'}`;
    const oppositeKey = `${input.accountId}:${effectiveCloseOnly ? 'open' : 'closeOnly'}`;
    const existing = inFlightReconcileByAccount.get(key);
    if (existing) return existing;

    const oppositeInFlight = inFlightReconcileByAccount.get(oppositeKey);
    const effectiveInput =
      effectiveCloseOnly === input.closeOnly ? input : ({ ...input, closeOnly: effectiveCloseOnly } as TInput);

    let result: { checked: number; updated: number } | undefined;
    let task!: Promise<{ checked: number; updated: number }>;
    task = (async () => {
      try {
        if (oppositeInFlight) {
          await oppositeInFlight.catch(() => undefined);
        }
        result = await deps.reconcile(effectiveInput);
        return result;
      } finally {
        try {
          await deps.beforeSyncActive?.(effectiveInput, result);
        } catch {
          // Best-effort post-reconcile refresh before updating active transfer flags.
        }
        try {
          await deps.syncActiveTransfers(input.accountId);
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
