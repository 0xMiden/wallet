import { useEffect, useRef, useState } from 'react';

import { subscribeToLiveQuery } from 'lib/dexie-live-query';
import {
  type IMarketDepositExtraInputs,
  type IPerpsTransfer,
  type IPredictionsTransfer,
  type ITransaction,
  ITransactionStatus
} from 'lib/miden/db/types';
import * as Repo from 'lib/miden/repo';
import { perpsTradeAvailability, predictionsTradeAvailability } from 'lib/remote-config/availability';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';

import { marketDepositOf } from './helper';

const MARKET_DEPOSIT_POLL_INTERVAL_MS = 3_000;
const MAX_SNAPSHOT_SYNC_ATTEMPTS = 2;
const SNAPSHOT_SYNC_RETRY_DELAY_MS = 750;
const TERMINAL_TRANSFER_STATUSES = new Set(['completed', 'failed', 'refunded', 'restored']);

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function hasMatchingBurnerSnapshot(
  burnerSnapshots: Record<number, { address: string }>,
  burnerIndex: number | undefined,
  burnerAddress: string | undefined
): boolean {
  if (burnerIndex === undefined || !burnerAddress) return false;
  return burnerSnapshots[burnerIndex]?.address.toLowerCase() === burnerAddress.toLowerCase();
}

function ensureHydratedAccountKey(
  store: {
    hydratedAccountPublicKey: string | null;
    setHydratedAccountPublicKey: (accountPublicKey: string | null, apiUrl?: string | null) => void;
  },
  accountId: string,
  apiUrl: string
): void {
  if (!store.hydratedAccountPublicKey) {
    store.setHydratedAccountPublicKey(accountId, apiUrl);
  }
}

interface SingleBurnerSyncAdapter<
  TBurner extends { index: number; address: `0x${string}` },
  TSnapshot extends { address: string }
> {
  burnerIndex: number;
  burnerAddress: string;
  signal: AbortSignal;
  isScopeActive: () => boolean;
  getBurners: () => readonly TBurner[];
  listBurners?: () => Promise<TBurner[]>;
  hydrateBurners: (burners: TBurner[]) => void;
  getPrevSnapshot: () => TSnapshot | undefined;
  fetchAndApply: (target: Pick<TBurner, 'index' | 'address'>, prevSnapshot: TSnapshot | undefined) => Promise<boolean>;
  dispose?: () => void;
}

async function refreshSingleBurnerSnapshotWithRetry<
  TBurner extends { index: number; address: `0x${string}` },
  TSnapshot extends { address: string }
>(adapter: SingleBurnerSyncAdapter<TBurner, TSnapshot>): Promise<boolean> {
  try {
    for (let attempt = 0; attempt < MAX_SNAPSHOT_SYNC_ATTEMPTS && adapter.isScopeActive(); attempt += 1) {
      let burners = adapter.getBurners();
      if (burners.length === 0 && adapter.listBurners) {
        const listed = await adapter.listBurners().catch(() => [] as TBurner[]);
        if (!adapter.isScopeActive()) return false;
        if (listed.length > 0) {
          adapter.hydrateBurners(listed);
          burners = listed;
        }
      }

      const target = burners.find(b => b.index === adapter.burnerIndex) ?? {
        index: adapter.burnerIndex,
        address: adapter.burnerAddress as `0x${string}`
      };

      const existingSnap = adapter.getPrevSnapshot();
      const prevSnapshot =
        existingSnap && existingSnap.address.toLowerCase() === adapter.burnerAddress.toLowerCase()
          ? existingSnap
          : undefined;

      const ok = await adapter.fetchAndApply(target, prevSnapshot).catch(() => false);
      if (!adapter.isScopeActive()) return false;
      if (ok) return true;

      if (attempt + 1 < MAX_SNAPSHOT_SYNC_ATTEMPTS && adapter.isScopeActive()) {
        await delayWithAbort(SNAPSHOT_SYNC_RETRY_DELAY_MS, adapter.signal);
      }
    }
    return false;
  } finally {
    adapter.dispose?.();
  }
}

export type MarketDepositTransferRow = IPerpsTransfer | IPredictionsTransfer;

export interface MarketDepositTrackingState {
  marketDeposit?: IMarketDepositExtraInputs;
  transfer?: MarketDepositTransferRow;
  transferLoaded: boolean;
  balanceSynced: boolean;
}

/**
 * Watches the paired `perpsTransfers` / `predictionsTransfers` record for a market deposit tx,
 * accelerates bridge/HyperCore polling once the Miden leg lands, and ensures the burner snapshot
 * is refreshed in the store before the deposit progress screen marks the deposit complete.
 */
export function useMarketDepositTracking(tx?: ITransaction): MarketDepositTrackingState {
  const marketDeposit = marketDepositOf(tx);
  const bridgeSnapshot = useBridgeConfigSnapshot({ load: Boolean(marketDeposit) });
  const bridgeSnapshotRef = useRef(bridgeSnapshot);
  bridgeSnapshotRef.current = bridgeSnapshot;

  const venue = marketDeposit?.venue;
  const transferId = marketDeposit?.transferId;
  const rail = marketDeposit?.rail;
  const burnerIndex = marketDeposit?.burnerIndex;
  const burnerAddress = marketDeposit?.burnerAddress;
  const txStatus = tx?.status;
  const accountId = tx?.accountId;

  const burnerTargetRef = useRef({ burnerIndex, burnerAddress });
  burnerTargetRef.current = { burnerIndex, burnerAddress };

  const latestReconcilePassRef = useRef<{
    transferId: string;
    venue: 'perps' | 'predictions';
    accountId: string;
    promise: Promise<boolean>;
  } | null>(null);

  const [transferState, setTransferState] = useState<{
    transferId?: string;
    row?: MarketDepositTransferRow;
    loaded: boolean;
  }>({ loaded: false });
  const [syncedTransferId, setSyncedTransferId] = useState<string | null>(null);

  const transferLoaded = transferId !== undefined && transferState.transferId === transferId && transferState.loaded;
  const transfer = transferLoaded ? transferState.row : undefined;
  const balanceSynced = transferId !== undefined && syncedTransferId === transferId;

  useEffect(() => {
    if (!venue || !transferId) {
      setTransferState({ loaded: false });
      return undefined;
    }

    let active = true;
    setTransferState({ transferId, row: undefined, loaded: false });

    const unsubscribe = subscribeToLiveQuery<MarketDepositTransferRow | undefined>(
      async () => {
        if (venue === 'perps') {
          return (await Repo.perpsTransfers?.get(transferId)) ?? undefined;
        }
        return (await Repo.predictionsTransfers?.get(transferId)) ?? undefined;
      },
      {
        next: row => {
          if (!active) return;
          setTransferState({ transferId, row: row ?? undefined, loaded: true });
        },
        error: error => {
          console.warn('[useMarketDepositTracking] Failed to read transfer row:', error);
        }
      }
    );

    return () => {
      active = false;
      unsubscribe();
    };
  }, [transferId, venue]);

  const transferStatus = transfer?.status;
  const hasNonTerminalTransfer = Boolean(
    venue &&
    transferId &&
    accountId &&
    transferLoaded &&
    transferStatus !== undefined &&
    !TERMINAL_TRANSFER_STATUSES.has(transferStatus) &&
    bridgeSnapshot.status === 'ready'
  );
  const shouldPollTransfer = hasNonTerminalTransfer && txStatus === ITransactionStatus.Completed;
  const shouldReconcileFailedMiden = hasNonTerminalTransfer && txStatus === ITransactionStatus.Failed;

  useEffect(() => {
    if ((!shouldPollTransfer && !shouldReconcileFailedMiden) || !venue || !transferId || !accountId) {
      return undefined;
    }

    let cancelled = false;
    let inFlightPromise: Promise<boolean> | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposeClient: (() => void) | undefined;
    let triggerPass: (() => Promise<void>) | undefined;

    const setupAndStart = async () => {
      try {
        const snapshotNow = bridgeSnapshotRef.current;
        const { reconcileOneClickSwaps } = await import('lib/one-click/tracking');
        if (cancelled) return;

        const runTrackedPass = (runVenueReconcile: () => Promise<boolean>): Promise<void> => {
          if (cancelled || inFlightPromise) return Promise.resolve();
          const run = async (): Promise<boolean> => {
            if (rail === 'near-intents') {
              await reconcileOneClickSwaps().catch(() => undefined);
            }
            if (cancelled) return false;
            return runVenueReconcile().catch(() => false);
          };
          const passPromise = run().finally(() => {
            if (inFlightPromise === passPromise) {
              inFlightPromise = null;
            }
          });
          inFlightPromise = passPromise;
          latestReconcilePassRef.current = {
            transferId,
            venue,
            accountId,
            promise: passPromise
          };
          return passPromise.then(() => undefined);
        };

        if (venue === 'perps') {
          const [
            { selectPerpsConfig },
            { buildPerpsInfoClient },
            { buildPerpsExchangeClient },
            { buildWalletPerpsSigner },
            { buildDefaultPerpsFundingAdapters },
            { getPerpsLockEpoch, usePerpsStore },
            { isPerpsAccountScopeActive },
            { runSharedPerpsTransferReconcile }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/perps/info-client'),
            import('lib/perps/exchange-client'),
            import('lib/perps/signing'),
            import('lib/perps/funding/default-adapters'),
            import('lib/perps/store'),
            import('lib/perps/use-perps-exposure-bootstrap'),
            import('lib/perps/use-perps-transfer-reconciler')
          ]);
          if (cancelled) return;
          const perpsCfg = selectPerpsConfig(snapshotNow);
          const apiUrl = perpsCfg?.apiUrl;
          if (!apiUrl) return;
          const infoClient = buildPerpsInfoClient({ apiUrl });
          const exchangeClient = buildPerpsExchangeClient({
            apiUrl,
            infoClient,
            signer: buildWalletPerpsSigner()
          });
          const adapters = buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient });
          const network = perpsCfg.isTestnet ? 'testnet' : 'mainnet';

          triggerPass = () =>
            runTrackedPass(async () => {
              const snap = bridgeSnapshotRef.current;
              const avail = perpsTradeAvailability(snap);
              const closeOnly = avail.state === 'unavailable' && avail.reason !== 'pending';
              const lockEpoch = getPerpsLockEpoch();
              const wasExposureHydrated = usePerpsStore.getState().exposureHydrated;
              const result = await runSharedPerpsTransferReconcile({
                accountId,
                network,
                closeOnly,
                adapters,
                infoClient,
                exchangeClient,
                snapshot: snap
              });
              if (result.updated <= 0 || !isPerpsAccountScopeActive(accountId, lockEpoch)) {
                return false;
              }
              const latest = usePerpsStore.getState();
              if (latest.hydratedApiUrl && latest.hydratedApiUrl !== apiUrl) return false;
              if (wasExposureHydrated && !latest.exposureHydrated) return false;
              const target = burnerTargetRef.current;
              return hasMatchingBurnerSnapshot(latest.burnerSnapshots, target.burnerIndex, target.burnerAddress);
            });
        } else {
          const [
            { selectPredictionsConfig },
            { createPredictionVenueClient },
            { buildWalletPredictionsSigner },
            { buildDefaultPredictionsFundingAdapters },
            { usePredictionsStore },
            { hasValidPredictionsScope, runSharedPredictionsTransferReconcile }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/predictions/venues/hyperliquid-hip4/venue-client'),
            import('lib/predictions/signing'),
            import('lib/predictions/funding/default-adapters'),
            import('lib/predictions/store'),
            import('lib/predictions/use-predictions-transfer-reconciler')
          ]);
          if (cancelled) return;
          const predCfg = selectPredictionsConfig(snapshotNow);
          const apiUrl = predCfg?.apiUrl;
          if (!apiUrl) return;
          const venueClient = createPredictionVenueClient(predCfg.venue ?? 'hyperliquid-hip4', {
            apiUrl,
            wsUrl: predCfg.wsBaseUrl,
            signer: buildWalletPredictionsSigner()
          });
          disposeClient = () => venueClient.dispose?.();
          const adapters = buildDefaultPredictionsFundingAdapters({ venueClient });

          triggerPass = () =>
            runTrackedPass(async () => {
              const snap = bridgeSnapshotRef.current;
              const avail = predictionsTradeAvailability(snap);
              const closeOnly = avail.state === 'unavailable' && avail.reason !== 'pending';
              const lockEpoch = usePredictionsStore.getState().sessionEpoch;
              const wasExposureHydrated = usePredictionsStore.getState().exposureHydrated;
              const result = await runSharedPredictionsTransferReconcile({
                accountId,
                closeOnly,
                adapters,
                snapshot: snap,
                venueClient
              });
              const latest = usePredictionsStore.getState();
              if (result.updated <= 0 || !hasValidPredictionsScope(accountId, lockEpoch, apiUrl, latest)) {
                return false;
              }
              if (wasExposureHydrated && !latest.exposureHydrated) return false;
              const target = burnerTargetRef.current;
              return hasMatchingBurnerSnapshot(latest.burnerSnapshots, target.burnerIndex, target.burnerAddress);
            });
        }

        if (cancelled || !triggerPass) return;
        await triggerPass();
        if (!cancelled && shouldPollTransfer) {
          timer = setInterval(() => {
            void triggerPass?.();
          }, MARKET_DEPOSIT_POLL_INTERVAL_MS);
        }
      } catch {
        // Reconcile is best-effort; root reconcilers keep polling as backup.
      }
    };

    void setupAndStart();

    return () => {
      cancelled = true;
      if (timer !== undefined) clearInterval(timer);
      const finalizeDispose = disposeClient;
      disposeClient = undefined;
      if (inFlightPromise) {
        void inFlightPromise.finally(() => finalizeDispose?.());
      } else {
        finalizeDispose?.();
      }
    };
  }, [accountId, rail, shouldPollTransfer, shouldReconcileFailedMiden, transferId, venue]);

  const transferCompleted =
    txStatus === ITransactionStatus.Completed && transferLoaded && transferStatus === 'completed';
  const transferImmediatelySynced =
    txStatus === ITransactionStatus.Completed &&
    transferLoaded &&
    (transfer === undefined || transferStatus === 'restored');

  useEffect(() => {
    if (!transferId) return;
    if (transferImmediatelySynced) {
      setSyncedTransferId(transferId);
    }
  }, [transferId, transferImmediatelySynced]);

  useEffect(() => {
    if (
      !venue ||
      !transferId ||
      !accountId ||
      burnerIndex === undefined ||
      !burnerAddress ||
      !transferCompleted ||
      balanceSynced ||
      bridgeSnapshot.status !== 'ready'
    ) {
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();

    const syncBurnerSnapshot = async () => {
      try {
        const activePass = latestReconcilePassRef.current;
        if (
          activePass &&
          activePass.transferId === transferId &&
          activePass.venue === venue &&
          activePass.accountId === accountId
        ) {
          const cleanPass = await activePass.promise.catch(() => false);
          if (cancelled) return;
          if (cleanPass) {
            setSyncedTransferId(transferId);
            return;
          }
        }

        const snap = bridgeSnapshotRef.current;
        const isCancelled = () => cancelled;
        let synced = false;

        if (venue === 'perps') {
          const [
            { selectPerpsConfig },
            { buildPerpsInfoClient },
            { buildWalletPerpsSigner },
            { getPerpsLockEpoch, usePerpsStore },
            { fetchBurnerAccountSnapshot, isPerpsAccountScopeActive, syncActivePerpsTransfers }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/perps/info-client'),
            import('lib/perps/signing'),
            import('lib/perps/store'),
            import('lib/perps/use-perps-exposure-bootstrap')
          ]);
          const apiUrl = selectPerpsConfig(snap)?.apiUrl;
          if (!apiUrl || cancelled) return;
          const infoClient = buildPerpsInfoClient({ apiUrl });
          const signer = buildWalletPerpsSigner();
          const lockEpoch = getPerpsLockEpoch();
          const isScopeActive = () => {
            if (!isPerpsAccountScopeActive(accountId, lockEpoch, isCancelled)) return false;
            const latest = usePerpsStore.getState();
            return !latest.hydratedApiUrl || latest.hydratedApiUrl === apiUrl;
          };

          synced = await refreshSingleBurnerSnapshotWithRetry({
            burnerIndex,
            burnerAddress,
            signal: controller.signal,
            isScopeActive,
            getBurners: () => usePerpsStore.getState().burners,
            listBurners:
              typeof signer.perpsListBurners === 'function' ? () => signer.perpsListBurners(accountId) : undefined,
            hydrateBurners: burners => {
              const latest = usePerpsStore.getState();
              ensureHydratedAccountKey(latest, accountId, apiUrl);
              latest.hydrateBurners(burners);
            },
            getPrevSnapshot: () => usePerpsStore.getState().burnerSnapshots[burnerIndex],
            fetchAndApply: async (target, prevSnapshot) => {
              const res = await fetchBurnerAccountSnapshot(infoClient, target, prevSnapshot);
              if (!isScopeActive()) return false;
              const latest = usePerpsStore.getState();
              if (res.snapshot) {
                ensureHydratedAccountKey(latest, accountId, apiUrl);
                latest.applyBurnerSnapshot(res.snapshot);
              }
              await syncActivePerpsTransfers(accountId, lockEpoch, isCancelled).catch(() => undefined);
              return res.ok && isScopeActive();
            }
          });
        } else {
          const [
            { selectPredictionsConfig },
            { createPredictionVenueClient },
            { buildWalletPredictionsSigner },
            { usePredictionsStore },
            { fetchPredictionBurnerAccountSnapshot, syncActivePredictionsTransfers },
            { hasValidPredictionsScope }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/predictions/venues/hyperliquid-hip4/venue-client'),
            import('lib/predictions/signing'),
            import('lib/predictions/store'),
            import('lib/predictions/use-predictions-exposure-bootstrap'),
            import('lib/predictions/use-predictions-transfer-reconciler')
          ]);
          const predCfg = selectPredictionsConfig(snap);
          const apiUrl = predCfg?.apiUrl;
          if (!apiUrl || cancelled) return;
          const signer = buildWalletPredictionsSigner();
          const venueClient = createPredictionVenueClient(predCfg.venue ?? 'hyperliquid-hip4', {
            apiUrl,
            wsUrl: predCfg.wsBaseUrl,
            signer
          });
          const lockEpoch = usePredictionsStore.getState().sessionEpoch;
          const isScopeActive = () =>
            !cancelled && hasValidPredictionsScope(accountId, lockEpoch, apiUrl, usePredictionsStore.getState());

          synced = await refreshSingleBurnerSnapshotWithRetry({
            burnerIndex,
            burnerAddress,
            signal: controller.signal,
            isScopeActive,
            getBurners: () => usePredictionsStore.getState().burners,
            listBurners:
              typeof signer.predictionsListBurners === 'function'
                ? () => signer.predictionsListBurners(accountId)
                : undefined,
            hydrateBurners: burners => {
              const latest = usePredictionsStore.getState();
              ensureHydratedAccountKey(latest, accountId, apiUrl);
              latest.hydrateBurners(burners);
            },
            getPrevSnapshot: () => usePredictionsStore.getState().burnerSnapshots[burnerIndex],
            fetchAndApply: async (target, prevSnapshot) => {
              const latestBeforeFetch = usePredictionsStore.getState();
              const compatibleMarkets = latestBeforeFetch.marketsApiUrl === apiUrl ? latestBeforeFetch.markets : [];
              const res = await fetchPredictionBurnerAccountSnapshot(
                venueClient,
                target,
                compatibleMarkets,
                prevSnapshot,
                controller.signal
              );
              if (!isScopeActive()) return false;
              const latest = usePredictionsStore.getState();
              if (res.snapshot) {
                ensureHydratedAccountKey(latest, accountId, apiUrl);
                latest.applyBurnerSnapshot(res.snapshot);
              }
              if (Object.keys(res.settledOutcomes).length > 0) {
                latest.applySettledOutcomes(res.settledOutcomes);
              }
              await syncActivePredictionsTransfers(accountId, lockEpoch).catch(() => undefined);
              return res.ok && isScopeActive();
            },
            dispose: () => venueClient.dispose?.()
          });
        }

        if (!cancelled && synced) {
          setSyncedTransferId(transferId);
        }
      } catch {
        // Best-effort snapshot sync; background pollers also refresh on mount.
      }
    };

    void syncBurnerSnapshot();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    accountId,
    balanceSynced,
    bridgeSnapshot.status,
    burnerAddress,
    burnerIndex,
    transferCompleted,
    transferId,
    venue
  ]);

  return {
    marketDeposit,
    transfer,
    transferLoaded,
    balanceSynced
  };
}
