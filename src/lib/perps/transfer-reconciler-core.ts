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

    let task!: Promise<{ checked: number; updated: number }>;
    task = (async () => {
      try {
        if (oppositeInFlight) {
          await oppositeInFlight.catch(() => undefined);
        }
        return await deps.reconcile(effectiveInput);
      } finally {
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
