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
    if ((!shouldPollTransfer && !shouldReconcileFailedMiden) || !venue || !accountId) {
      return undefined;
    }

    let cancelled = false;
    let inFlight = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposeClient: (() => void) | undefined;
    let triggerPass: (() => Promise<void>) | undefined;

    const setupAndStart = async () => {
      try {
        const snapshotNow = bridgeSnapshotRef.current;
        if (venue === 'perps') {
          const [
            { selectPerpsConfig },
            { buildPerpsInfoClient },
            { buildPerpsExchangeClient },
            { buildWalletPerpsSigner },
            { buildDefaultPerpsFundingAdapters },
            { runSharedPerpsTransferReconcile },
            { reconcileOneClickSwaps }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/perps/info-client'),
            import('lib/perps/exchange-client'),
            import('lib/perps/signing'),
            import('lib/perps/funding/default-adapters'),
            import('lib/perps/use-perps-transfer-reconciler'),
            import('lib/one-click/tracking')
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

          triggerPass = async () => {
            if (cancelled || inFlight) return;
            inFlight = true;
            try {
              const snap = bridgeSnapshotRef.current;
              if (rail === 'near-intents') {
                await reconcileOneClickSwaps().catch(() => undefined);
              }
              if (cancelled) return;
              const avail = perpsTradeAvailability(snap);
              const closeOnly = avail.state === 'unavailable' && avail.reason !== 'pending';
              await runSharedPerpsTransferReconcile({
                accountId,
                network,
                closeOnly,
                adapters,
                infoClient,
                exchangeClient,
                snapshot: snap
              }).catch(() => undefined);
            } finally {
              inFlight = false;
            }
          };
        } else {
          const [
            { selectPredictionsConfig },
            { createPredictionVenueClient },
            { buildWalletPredictionsSigner },
            { buildDefaultPredictionsFundingAdapters },
            { runSharedPredictionsTransferReconcile },
            { reconcileOneClickSwaps }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/predictions/venues/hyperliquid-hip4/venue-client'),
            import('lib/predictions/signing'),
            import('lib/predictions/funding/default-adapters'),
            import('lib/predictions/use-predictions-transfer-reconciler'),
            import('lib/one-click/tracking')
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

          triggerPass = async () => {
            if (cancelled || inFlight) return;
            inFlight = true;
            try {
              const snap = bridgeSnapshotRef.current;
              if (rail === 'near-intents') {
                await reconcileOneClickSwaps().catch(() => undefined);
              }
              if (cancelled) return;
              const avail = predictionsTradeAvailability(snap);
              const closeOnly = avail.state === 'unavailable' && avail.reason !== 'pending';
              await runSharedPredictionsTransferReconcile({
                accountId,
                closeOnly,
                adapters,
                snapshot: snap,
                venueClient
              }).catch(() => undefined);
            } finally {
              inFlight = false;
            }
          };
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
      disposeClient?.();
    };
  }, [accountId, rail, shouldPollTransfer, shouldReconcileFailedMiden, transferId, venue]);

  const transferCompleted =
    txStatus === ITransactionStatus.Completed && transferLoaded && transferStatus === 'completed';
  const transferMissing = txStatus === ITransactionStatus.Completed && transferLoaded && transfer === undefined;

  useEffect(() => {
    if (!transferId) return;
    if (transferMissing) {
      setSyncedTransferId(transferId);
    }
  }, [transferId, transferMissing]);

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
        const snap = bridgeSnapshotRef.current;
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
          const isCancelled = () => cancelled;

          for (let attempt = 0; attempt < MAX_SNAPSHOT_SYNC_ATTEMPTS && !cancelled; attempt += 1) {
            if (!isPerpsAccountScopeActive(accountId, lockEpoch, isCancelled)) return;
            const currentStore = usePerpsStore.getState();
            let burners = currentStore.burners;
            if (burners.length === 0 && typeof signer.perpsListBurners === 'function') {
              burners = await signer.perpsListBurners(accountId).catch(() => []);
              if (!isPerpsAccountScopeActive(accountId, lockEpoch, isCancelled)) return;
              const latest = usePerpsStore.getState();
              if (burners.length > 0) {
                if (!latest.hydratedAccountPublicKey) {
                  latest.setHydratedAccountPublicKey(accountId, apiUrl);
                }
                latest.hydrateBurners(burners);
              }
            }
            const target = burners.find(b => b.index === burnerIndex) ?? {
              index: burnerIndex,
              address: burnerAddress as `0x${string}`,
              createdAt: Date.now()
            };
            const existingSnap = usePerpsStore.getState().burnerSnapshots[burnerIndex];
            const prevSnapshot =
              existingSnap && existingSnap.address.toLowerCase() === burnerAddress.toLowerCase()
                ? existingSnap
                : undefined;
            const res = await fetchBurnerAccountSnapshot(infoClient, target, prevSnapshot);
            if (!isPerpsAccountScopeActive(accountId, lockEpoch, isCancelled)) return;
            const latest = usePerpsStore.getState();
            const apiMismatch = Boolean(latest.hydratedApiUrl) && latest.hydratedApiUrl !== apiUrl;
            if (!apiMismatch && res.snapshot) {
              if (!latest.hydratedAccountPublicKey) {
                latest.setHydratedAccountPublicKey(accountId, apiUrl);
              }
              latest.applyBurnerSnapshot(res.snapshot);
            }
            await syncActivePerpsTransfers(accountId, lockEpoch, isCancelled).catch(() => undefined);
            if (res.ok) break;
            if (attempt + 1 < MAX_SNAPSHOT_SYNC_ATTEMPTS && !cancelled) {
              await delayWithAbort(SNAPSHOT_SYNC_RETRY_DELAY_MS, controller.signal);
            }
          }
        } else {
          const [
            { selectPredictionsConfig },
            { createPredictionVenueClient },
            { buildWalletPredictionsSigner },
            { usePredictionsStore },
            { fetchPredictionBurnerAccountSnapshot, syncActivePredictionsTransfers }
          ] = await Promise.all([
            import('lib/remote-config/values'),
            import('lib/predictions/venues/hyperliquid-hip4/venue-client'),
            import('lib/predictions/signing'),
            import('lib/predictions/store'),
            import('lib/predictions/use-predictions-exposure-bootstrap')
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
          try {
            const lockEpoch = usePredictionsStore.getState().sessionEpoch;
            for (let attempt = 0; attempt < MAX_SNAPSHOT_SYNC_ATTEMPTS && !cancelled; attempt += 1) {
              const store = usePredictionsStore.getState();
              if (
                store.sessionEpoch !== lockEpoch ||
                (store.hydratedAccountPublicKey && store.hydratedAccountPublicKey !== accountId)
              ) {
                return;
              }
              let burners = store.burners;
              if (burners.length === 0 && typeof signer.predictionsListBurners === 'function') {
                burners = await signer.predictionsListBurners(accountId).catch(() => []);
                const latest = usePredictionsStore.getState();
                if (latest.sessionEpoch !== lockEpoch) return;
                if (latest.hydratedAccountPublicKey && latest.hydratedAccountPublicKey !== accountId) return;
                if (burners.length > 0) {
                  if (!latest.hydratedAccountPublicKey) {
                    latest.setHydratedAccountPublicKey(accountId, apiUrl);
                  }
                  latest.hydrateBurners(burners);
                }
              }
              const target = burners.find(b => b.index === burnerIndex) ?? {
                index: burnerIndex,
                address: burnerAddress as `0x${string}`,
                createdAt: Date.now()
              };
              const latestBeforeFetch = usePredictionsStore.getState();
              const compatibleMarkets = latestBeforeFetch.marketsApiUrl === apiUrl ? latestBeforeFetch.markets : [];
              const existingSnap = latestBeforeFetch.burnerSnapshots[burnerIndex];
              const prevSnapshot =
                existingSnap && existingSnap.address.toLowerCase() === burnerAddress.toLowerCase()
                  ? existingSnap
                  : undefined;
              const res = await fetchPredictionBurnerAccountSnapshot(
                venueClient,
                target,
                compatibleMarkets,
                prevSnapshot,
                controller.signal
              );
              const latest = usePredictionsStore.getState();
              if (latest.sessionEpoch !== lockEpoch) return;
              if (latest.hydratedAccountPublicKey && latest.hydratedAccountPublicKey !== accountId) return;
              const apiMismatch = Boolean(latest.hydratedApiUrl) && latest.hydratedApiUrl !== apiUrl;
              if (!apiMismatch) {
                if (res.snapshot) {
                  if (!latest.hydratedAccountPublicKey) {
                    latest.setHydratedAccountPublicKey(accountId, apiUrl);
                  }
                  latest.applyBurnerSnapshot(res.snapshot);
                }
                if (Object.keys(res.settledOutcomes).length > 0) {
                  latest.applySettledOutcomes(res.settledOutcomes);
                }
              }
              await syncActivePredictionsTransfers(accountId, lockEpoch).catch(() => undefined);
              if (res.ok) break;
              if (attempt + 1 < MAX_SNAPSHOT_SYNC_ATTEMPTS && !cancelled) {
                await delayWithAbort(SNAPSHOT_SYNC_RETRY_DELAY_MS, controller.signal);
              }
            }
          } finally {
            venueClient.dispose?.();
          }
        }
      } catch {
        // Best-effort snapshot sync; background pollers also refresh on mount.
      } finally {
        if (!cancelled) {
          setSyncedTransferId(transferId);
        }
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
