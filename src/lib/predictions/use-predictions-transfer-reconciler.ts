import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';

import type { PredictionsTransferStatus } from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import {
  createPendingSnapshotRefreshTracker,
  createSharedTransferReconciler,
  isCurrentWalletAccountScopeActive,
  isWalletAccountScopeCompatible,
  type SharedTransferReconcileContext
} from 'lib/perps/transfer-reconciler-core';
import { predictionsTradeAvailability } from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { selectPredictionsConfig } from 'lib/remote-config/values';
import type { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import type { PredictionsFundingAdapter } from './funding/adapter';
import { buildDefaultPredictionsFundingAdapters } from './funding/default-adapters';
import { reconcilePredictionsTransfers } from './funding/reconciler';
import { buildWalletPredictionsSigner } from './signing';
import { usePredictionsStore } from './store';
import {
  fetchPredictionBurnerAccountSnapshot,
  syncActivePredictionsTransfers
} from './use-predictions-exposure-bootstrap';
import type { PredictionVenueClient } from './venue';
import { createPredictionVenueClient } from './venues/hyperliquid-hip4/venue-client';

const PREDICTIONS_RECONCILE_INTERVAL_MS = 15_000;
const ACTIVE_TRANSFER_STATUSES = new Set<PredictionsTransferStatus>(['pending', 'submitted', 'settling']);
const pendingSnapshotRefreshAccounts = createPendingSnapshotRefreshTracker(
  () => usePredictionsStore.getState().sessionEpoch
);

export function hasValidPredictionsScope(
  accountId: string,
  lockEpoch: number,
  apiUrl: string | null,
  state: {
    sessionEpoch: number;
    hydratedAccountPublicKey: string | null;
    hydratedApiUrl: string | null;
  } = usePredictionsStore.getState(),
  walletScope?: { status?: WalletStatus; currentAccountPublicKey?: string | null }
): boolean {
  if (walletScope) {
    if (!isWalletAccountScopeCompatible(accountId, walletScope.status, walletScope.currentAccountPublicKey)) {
      return false;
    }
  } else if (!isCurrentWalletAccountScopeActive(accountId)) {
    return false;
  }
  if (state.sessionEpoch !== lockEpoch) return false;
  if (state.hydratedAccountPublicKey && state.hydratedAccountPublicKey !== accountId) return false;
  if (apiUrl && state.hydratedApiUrl && state.hydratedApiUrl !== apiUrl) return false;
  return true;
}

export interface SharedPredictionsTransferReconcileInput {
  accountId: string;
  closeOnly: boolean;
  adapters: readonly PredictionsFundingAdapter[];
  snapshot?: BridgeConfigSnapshot;
  venueClient?: PredictionVenueClient | null;
}

async function queryActivePredictionsTransfers(accountPublicKey: string): Promise<boolean | undefined> {
  try {
    const activeRows = await Repo.predictionsTransfers
      .filter(
        row => row.accountId === accountPublicKey && !row.restoredFromBackup && ACTIVE_TRANSFER_STATUSES.has(row.status)
      )
      .toArray();
    return activeRows.length > 0;
  } catch {
    return undefined;
  }
}

async function refreshReconciledPredictionsSnapshots(
  input: SharedPredictionsTransferReconcileInput,
  result: { checked: number; updated: number } | undefined,
  { lockEpoch, hadActiveTransfers }: SharedTransferReconcileContext
): Promise<void> {
  const nextActive = await queryActivePredictionsTransfers(input.accountId);
  const clearedActive = hadActiveTransfers && nextActive === false;
  const hasUpdated = Boolean(result && result.updated > 0);
  if (!hasUpdated && !clearedActive && !pendingSnapshotRefreshAccounts.has(input.accountId, lockEpoch)) return;
  const latestAfterQuery = usePredictionsStore.getState();
  const predCfg = selectPredictionsConfig(input.snapshot);
  const apiUrl = predCfg?.apiUrl ?? latestAfterQuery.hydratedApiUrl ?? null;
  if (
    !hasValidPredictionsScope(input.accountId, lockEpoch, apiUrl, latestAfterQuery) ||
    (!input.venueClient && !apiUrl)
  ) {
    pendingSnapshotRefreshAccounts.clear(input.accountId, lockEpoch);
    return;
  }

  let burners = latestAfterQuery.burners;
  const signer = buildWalletPredictionsSigner();
  if (burners.length === 0) {
    if (typeof signer.predictionsListBurners !== 'function') return;
    burners = await signer.predictionsListBurners(input.accountId).catch(() => []);
    const latest = usePredictionsStore.getState();
    if (!hasValidPredictionsScope(input.accountId, lockEpoch, apiUrl, latest)) return;
    if (burners.length > 0) {
      if (!latest.hydratedAccountPublicKey) {
        latest.setHydratedAccountPublicKey(input.accountId, apiUrl);
      }
      latest.hydrateBurners(burners);
    }
  }
  if (burners.length === 0) {
    pendingSnapshotRefreshAccounts.clear(input.accountId, lockEpoch);
    return;
  }

  let ownedClient: PredictionVenueClient | null = null;
  const client =
    input.venueClient ??
    (apiUrl
      ? (ownedClient = createPredictionVenueClient(predCfg?.venue ?? 'hyperliquid-hip4', {
          apiUrl,
          wsUrl: predCfg?.wsBaseUrl,
          signer
        }))
      : null);
  if (!client || typeof client.fetchClearinghouseState !== 'function') {
    ownedClient?.dispose?.();
    pendingSnapshotRefreshAccounts.clear(input.accountId, lockEpoch);
    return;
  }

  pendingSnapshotRefreshAccounts.mark(input.accountId, lockEpoch);

  try {
    const settled = await Promise.allSettled(
      burners.map(async burner => {
        const currentStore = usePredictionsStore.getState();
        const prevSnapshot = currentStore.burnerSnapshots[burner.index];
        const compatibleMarkets = apiUrl && currentStore.marketsApiUrl === apiUrl ? currentStore.markets : [];
        const res = await fetchPredictionBurnerAccountSnapshot(
          client,
          burner,
          compatibleMarkets,
          prevSnapshot && prevSnapshot.address.toLowerCase() === burner.address.toLowerCase() ? prevSnapshot : undefined
        );
        const latest = usePredictionsStore.getState();
        if (!hasValidPredictionsScope(input.accountId, lockEpoch, apiUrl, latest)) return false;
        if (res.snapshot) {
          latest.applyBurnerSnapshot(res.snapshot);
        }
        if (Object.keys(res.settledOutcomes).length > 0) {
          latest.applySettledOutcomes(res.settledOutcomes);
        }
        return res.ok;
      })
    );
    const latestAfterSettle = usePredictionsStore.getState();
    const allSucceeded = settled.every(entry => entry.status === 'fulfilled' && entry.value === true);
    if (!hasValidPredictionsScope(input.accountId, lockEpoch, apiUrl, latestAfterSettle) || allSucceeded) {
      pendingSnapshotRefreshAccounts.clear(input.accountId, lockEpoch);
    } else {
      latestAfterSettle.setExposureHydrated?.(false);
    }
  } finally {
    ownedClient?.dispose?.();
  }
}

export function hasPendingPredictionsSnapshotRefresh(
  accountId: string,
  lockEpoch = usePredictionsStore.getState().sessionEpoch
): boolean {
  return pendingSnapshotRefreshAccounts.has(accountId, lockEpoch);
}

/**
 * Serializes per-account Predictions transfer reconciliation across router root and `/predictions*`
 * screens and refreshes `hasActiveTransfers` after each pass.
 */
export const runSharedPredictionsTransferReconcile =
  createSharedTransferReconciler<SharedPredictionsTransferReconcileInput>({
    featureSection: 'predictions',
    isCloseOnlyFromSnapshot: snapshot => {
      const availability = predictionsTradeAvailability(snapshot);
      return availability.state === 'unavailable' && availability.reason !== 'pending';
    },
    getEpoch: () => usePredictionsStore.getState().sessionEpoch,
    isScopeActive: (input, lockEpoch) => hasValidPredictionsScope(input.accountId, lockEpoch, null),
    getHadActiveTransfers: () => usePredictionsStore.getState().hasActiveTransfers,
    reconcile: reconcilePredictionsTransfers,
    beforeSyncActive: refreshReconciledPredictionsSnapshots,
    syncActiveTransfers: syncActivePredictionsTransfers
  });

/**
 * Runs background transfer reconciliation at router root while unlocked so active
 * deposits/withdrawals and CCTP Hop 2/3 Spot sweeps complete off `/predictions*`.
 */
export function usePredictionsTransferReconciler(
  enabled: boolean,
  accountPublicKey: string | undefined,
  snapshot: BridgeConfigSnapshot,
  closeOnly: boolean
): void {
  const predictionsConfig = selectPredictionsConfig(snapshot);
  const apiUrl = predictionsConfig?.apiUrl;
  const venueId = predictionsConfig?.venue ?? 'hyperliquid-hip4';
  const wsBaseUrl = predictionsConfig?.wsBaseUrl;
  const activeApiUrl = enabled && accountPublicKey && snapshot.status === 'ready' ? apiUrl : undefined;

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const venueClient = useMemo(
    () =>
      activeApiUrl
        ? createPredictionVenueClient(venueId, {
            apiUrl: activeApiUrl,
            wsUrl: wsBaseUrl,
            signer: buildWalletPredictionsSigner()
          })
        : null,
    [activeApiUrl, venueId, wsBaseUrl]
  );
  const adapters = useMemo(
    () => (venueClient ? buildDefaultPredictionsFundingAdapters({ venueClient }) : []),
    [venueClient]
  );
  const hasActiveTransfers = usePredictionsStore(s => s.hasActiveTransfers);
  const sessionEpoch = usePredictionsStore(s => s.sessionEpoch);
  const hydratedAccountPublicKey = usePredictionsStore(s => s.hydratedAccountPublicKey);
  const hydratedApiUrl = usePredictionsStore(s => s.hydratedApiUrl);
  const walletStatus = useWalletStore(s => (s as { status?: WalletStatus } | undefined)?.status);
  const activeWalletAccountId = useWalletStore(
    s => (s as { currentAccount?: { publicKey?: string } | null } | undefined)?.currentAccount?.publicKey ?? null
  );
  const hasPendingSnapshotRefresh = useSyncExternalStore(pendingSnapshotRefreshAccounts.subscribe, () =>
    Boolean(accountPublicKey && pendingSnapshotRefreshAccounts.has(accountPublicKey, sessionEpoch))
  );
  const inScopeForPendingRefresh = Boolean(
    accountPublicKey &&
    hasValidPredictionsScope(
      accountPublicKey,
      sessionEpoch,
      apiUrl ?? null,
      {
        sessionEpoch,
        hydratedAccountPublicKey,
        hydratedApiUrl
      },
      { status: walletStatus, currentAccountPublicKey: activeWalletAccountId }
    )
  );
  const shouldPoll = hasActiveTransfers || (hasPendingSnapshotRefresh && inScopeForPendingRefresh);

  useEffect(() => {
    if (!activeApiUrl || !accountPublicKey || adapters.length === 0 || !shouldPoll) return undefined;

    let cancelled = false;
    let running = false;

    const tick = async () => {
      if (cancelled || running) return;
      running = true;
      try {
        await runSharedPredictionsTransferReconcile({
          accountId: accountPublicKey,
          closeOnly,
          adapters,
          snapshot: snapshotRef.current,
          venueClient
        });
      } catch {
        // Reconcile is best-effort
      } finally {
        running = false;
      }
    };

    void tick();
    const timer = setInterval(() => void tick(), PREDICTIONS_RECONCILE_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeApiUrl, accountPublicKey, adapters, closeOnly, shouldPoll, venueClient]);
}
