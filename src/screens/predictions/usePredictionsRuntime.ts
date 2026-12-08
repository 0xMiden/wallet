import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useAccount } from 'lib/miden/front';
import { showPredictionsAlertNotification } from 'lib/mobile/native-notifications';
import { buildPredictionsAlertMonitor, type PredictionsAlertMonitor } from 'lib/predictions/alerts/monitor';
import { PREDICTIONS_DEFAULT_MAINNET_API_URL, PREDICTIONS_DEFAULT_MAINNET_WS_URL } from 'lib/predictions/config';
import type { PredictionsFundingAdapter } from 'lib/predictions/funding/adapter';
import { buildDefaultPredictionsFundingAdapters } from 'lib/predictions/funding/default-adapters';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { registerPredictionsWsResetHook, usePredictionsStore } from 'lib/predictions/store';
import type { PredictionBurnerAccountSnapshot } from 'lib/predictions/types';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import {
  fetchPredictionBurnerAccountSnapshot,
  isMissingEvmKeyError
} from 'lib/predictions/use-predictions-exposure-bootstrap';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import { createPredictionVenueClient } from 'lib/predictions/venues/hyperliquid-hip4/venue-client';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PredictionsConfig } from 'lib/remote-config/schema';
import { selectPredictionsConfig } from 'lib/remote-config/values';

const PREDICTIONS_POLL_INTERVAL_MS = 15_000;

interface AlertRuntimeSession {
  accountPublicKey: string;
  monitor: PredictionsAlertMonitor;
  alertSinceMs: number;
  inFlightFillBurners: Set<string>;
  sinceByBurner: Map<string, number>;
  unregisterReset: () => void;
}

let activeAlertSession: AlertRuntimeSession | null = null;

interface SharedVenueClientEntry {
  key: string;
  client: PredictionVenueClient;
  refCount: number;
  pollerRefCount: number;
  pollerAccountKey: string | null;
  pollerTimer: ReturnType<typeof setInterval> | null;
  pollerCallback: (() => void) | null;
  hydratedBurnersAccount: string | null;
  hydratedBurnersKey: string | null;
  disposed: boolean;
}

const sharedVenueClients = new Map<string, SharedVenueClientEntry>();

function disposeVenueClient(client: PredictionVenueClient): void {
  try {
    if (typeof client.dispose === 'function') {
      client.dispose();
    } else {
      client.getWsConnection().reset();
    }
  } catch {
    // Ignore teardown error
  }
}

function disposeSharedVenueEntry(entry: SharedVenueClientEntry): void {
  if (entry.disposed) return;
  entry.disposed = true;
  if (entry.pollerTimer !== null) {
    clearInterval(entry.pollerTimer);
    entry.pollerTimer = null;
  }
  entry.pollerCallback = null;
  entry.pollerAccountKey = null;
  entry.hydratedBurnersAccount = null;
  entry.hydratedBurnersKey = null;
  if (sharedVenueClients.get(entry.key) === entry) {
    sharedVenueClients.delete(entry.key);
  }
  disposeVenueClient(entry.client);
}

registerPredictionsWsResetHook(() => {
  for (const entry of Array.from(sharedVenueClients.values())) {
    disposeSharedVenueEntry(entry);
  }
});

function disposeAlertSession(): void {
  const session = activeAlertSession;
  if (!session) return;
  activeAlertSession = null;
  session.unregisterReset();
  session.monitor.reset();
}

function getOrCreateAlertSession(accountPublicKey: string): AlertRuntimeSession {
  if (activeAlertSession && activeAlertSession.accountPublicKey === accountPublicKey) {
    return activeAlertSession;
  }
  disposeAlertSession();
  const monitor = buildPredictionsAlertMonitor({
    notify: payload => {
      void showPredictionsAlertNotification(payload.idOffset, payload.title, payload.body, payload.route);
    }
  });
  let session: AlertRuntimeSession;
  const unregisterReset = registerPredictionsWsResetHook(() => {
    if (activeAlertSession === session) {
      disposeAlertSession();
    }
  });
  session = {
    accountPublicKey,
    monitor,
    alertSinceMs: Date.now(),
    inFlightFillBurners: new Set<string>(),
    sinceByBurner: new Map<string, number>(),
    unregisterReset
  };
  activeAlertSession = session;
  return session;
}

export interface PredictionsRuntimeState {
  closeOnly: boolean;
  tradeAvailable: boolean;
  canOpenPredictions: boolean;
  snapshot: BridgeConfigSnapshot;
  predictionsConfig: PredictionsConfig | null;
  accountPublicKey: string;
  venueClient: PredictionVenueClient | null;
  fundingAdapters: PredictionsFundingAdapter[];
  marketsLoading: boolean;
  marketsError: boolean;
  refreshSnapshot: (burnerIndex?: number) => Promise<void>;
  refreshMarkets: () => Promise<void>;
}

/**
 * Coordinates the Predictions venue client, funding adapters, burner snapshots,
 * live WebSocket connection lifecycle, and lockscreen-redacted alerts for `/predictions*`.
 */
export function usePredictionsRuntime(): PredictionsRuntimeState {
  const account = useAccount();
  const accountPublicKey = account.publicKey;
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;

  const { snapshot, closeOnly, tradeAvailable, canOpenPredictions } = usePredictionsAvailability();
  const predictionsConfig = selectPredictionsConfig(snapshot);
  const venueId = predictionsConfig?.venue ?? 'hyperliquid-hip4';
  const apiUrl = predictionsConfig?.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL;
  const wsUrl = predictionsConfig?.wsBaseUrl ?? PREDICTIONS_DEFAULT_MAINNET_WS_URL;
  const hasPredictionsConfig = Boolean(predictionsConfig);

  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const markets = usePredictionsStore(s => s.markets);
  const burnersKey = useMemo(() => burners.map(b => `${b.index}:${b.address.toLowerCase()}`).join(','), [burners]);

  const [marketsLoading, setMarketsLoading] = useState(markets.length === 0);
  const [marketsError, setMarketsError] = useState(false);

  const venueKey = hasPredictionsConfig ? `${venueId}|${apiUrl}|${wsUrl}` : null;
  const venueEntry = useMemo(() => {
    if (!venueKey) return null;
    const existing = sharedVenueClients.get(venueKey);
    if (existing && !existing.disposed) return existing;
    const created: SharedVenueClientEntry = {
      key: venueKey,
      client: createPredictionVenueClient(venueId, {
        apiUrl,
        wsUrl,
        signer: buildWalletPredictionsSigner(),
        onWsStatusChange: status => usePredictionsStore.getState().setWsStatus(status),
        onWsStaleChange: stale => usePredictionsStore.getState().setFeedStale(stale)
      }),
      refCount: 0,
      pollerRefCount: 0,
      pollerAccountKey: null,
      pollerTimer: null,
      pollerCallback: null,
      hydratedBurnersAccount: null,
      hydratedBurnersKey: null,
      disposed: false
    };
    sharedVenueClients.set(venueKey, created);
    return created;
  }, [apiUrl, venueId, venueKey, wsUrl]);
  const venueClient = venueEntry?.client ?? null;

  const fundingAdapters = useMemo(
    () => (venueClient ? buildDefaultPredictionsFundingAdapters({ venueClient }) : []),
    [venueClient]
  );

  useEffect(() => {
    usePredictionsStore.getState().setCloseOnly(closeOnly);
  }, [closeOnly]);

  const refreshMarkets = useCallback(async () => {
    if (!venueClient || !accountPublicKey) return;
    setMarketsError(false);
    setMarketsLoading(usePredictionsStore.getState().markets.length === 0);
    try {
      const marketSnapshot = await venueClient.fetchMarkets();
      if (accountPublicKeyRef.current !== accountPublicKey) return;
      usePredictionsStore.getState().applyMarkets(marketSnapshot.outcomes, marketSnapshot.groups);
      setMarketsError(false);
    } catch {
      if (accountPublicKeyRef.current === accountPublicKey) {
        setMarketsError(usePredictionsStore.getState().markets.length === 0);
      }
    } finally {
      if (accountPublicKeyRef.current === accountPublicKey) {
        setMarketsLoading(false);
      }
    }
  }, [accountPublicKey, venueClient]);

  const refreshSnapshot = useCallback(
    async (burnerIndex?: number) => {
      if (!venueClient || !accountPublicKey) return;
      const store = usePredictionsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const existingSnap = store.burnerSnapshots[burner.index];
      const prevSnapshot: PredictionBurnerAccountSnapshot | undefined =
        existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase() ? existingSnap : undefined;
      const result = await fetchPredictionBurnerAccountSnapshot(venueClient, burner, store.markets, prevSnapshot);
      void venueClient.reconcilePendingOrders?.(burner.address).catch(() => undefined);

      const latestStore = usePredictionsStore.getState();
      const latestBurner = latestStore.burners.find(b => b.index === targetIndex);
      if (
        accountPublicKeyRef.current !== accountPublicKey ||
        latestBurner?.address.toLowerCase() !== burner.address.toLowerCase()
      ) {
        return;
      }

      if (result.snapshot && result.snapshot !== prevSnapshot) {
        latestStore.applyBurnerSnapshot(result.snapshot);
      }
      if (Object.keys(result.settledOutcomes).length > 0) {
        latestStore.applySettledOutcomes(result.settledOutcomes);
      }

      if (result.snapshot?.activated) {
        const session = getOrCreateAlertSession(accountPublicKey);
        const heldOutcomeIds = result.snapshot.holdings.map(h => h.outcomeId);
        if (heldOutcomeIds.length > 0 && Object.keys(result.settledOutcomes).length > 0) {
          session.monitor.evaluateSettlements(result.settledOutcomes, heldOutcomeIds);
        }
        const addrKey = burner.address.toLowerCase();
        if (!session.inFlightFillBurners.has(addrKey)) {
          session.inFlightFillBurners.add(addrKey);
          const sinceMs = session.sinceByBurner.get(addrKey) ?? session.alertSinceMs;
          void venueClient
            .fetchUserFillsByTime(burner.address, sinceMs)
            .then(fills => {
              if (activeAlertSession !== session || accountPublicKeyRef.current !== accountPublicKey) return;
              const liveFills = fills.filter(f => f.time >= session.alertSinceMs);
              if (liveFills.length > 0) {
                const maxTime = liveFills.reduce((max, item) => Math.max(max, item.time), sinceMs);
                session.sinceByBurner.set(addrKey, maxTime + 1);
                session.monitor.evaluateFills(liveFills);
              }
            })
            .catch(() => undefined)
            .finally(() => {
              session.inFlightFillBurners.delete(addrKey);
            });
        }
      }
    },
    [accountPublicKey, venueClient]
  );

  // Hydrate persisted prefs scoped by account and network
  useEffect(() => {
    void usePredictionsStore.getState().hydratePrefs({
      accountPublicKey,
      networkScope: snapshot.network ?? apiUrl
    });
  }, [accountPublicKey, apiUrl, snapshot.network]);

  // Hydrate burner metadata
  useEffect(() => {
    let cancelled = false;
    const store = usePredictionsStore.getState();
    if (!accountPublicKey) return undefined;

    const signer = buildWalletPredictionsSigner();
    void signer
      .predictionsListBurners(accountPublicKey)
      .then(list => {
        if (!cancelled) store.hydrateBurners(list);
      })
      .catch(err => {
        if (!cancelled) {
          store.setBurnerLoadError(isMissingEvmKeyError(err) ? 'no-evm-key' : 'load-failed');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  // Sync loading indicator if another stacked screen already populated markets
  useEffect(() => {
    if (markets.length > 0) setMarketsLoading(false);
  }, [markets.length]);

  // Ref-counted shared venue client & WS lifecycle across stacked Predictions routes
  useEffect(() => {
    if (!venueEntry) return undefined;
    venueEntry.refCount += 1;
    return () => {
      venueEntry.refCount = Math.max(0, venueEntry.refCount - 1);
      if (venueEntry.refCount === 0) {
        disposeSharedVenueEntry(venueEntry);
      }
    };
  }, [venueEntry]);

  // Single initial markets fetch + shared 15s poller while >= 1 Predictions screen is mounted
  useEffect(() => {
    if (!venueEntry || !accountPublicKey || venueEntry.disposed) return undefined;
    const needsInitialLoad = venueEntry.pollerRefCount === 0 || venueEntry.pollerAccountKey !== accountPublicKey;
    venueEntry.pollerRefCount += 1;
    venueEntry.pollerAccountKey = accountPublicKey;
    if (needsInitialLoad) {
      void refreshMarkets();
    }
    if (venueEntry.pollerTimer === null) {
      venueEntry.pollerTimer = setInterval(() => {
        venueEntry.pollerCallback?.();
      }, PREDICTIONS_POLL_INTERVAL_MS);
    }
    return () => {
      venueEntry.pollerRefCount = Math.max(0, venueEntry.pollerRefCount - 1);
      if (venueEntry.pollerRefCount === 0) {
        if (venueEntry.pollerTimer !== null) {
          clearInterval(venueEntry.pollerTimer);
          venueEntry.pollerTimer = null;
        }
        venueEntry.pollerCallback = null;
        venueEntry.pollerAccountKey = null;
      }
    };
  }, [accountPublicKey, refreshMarkets, venueEntry]);

  useEffect(() => {
    if (!venueEntry || !accountPublicKey || venueEntry.disposed) return;
    venueEntry.pollerCallback = () => {
      void refreshSnapshot(usePredictionsStore.getState().activeBurnerIndex);
      void refreshMarkets();
    };
  }, [accountPublicKey, refreshMarkets, refreshSnapshot, venueEntry]);

  // Hydrate snapshots across listed burners once per (account, burnersKey)
  useEffect(() => {
    if (!venueEntry || !accountPublicKey || !burnersKey || venueEntry.disposed) return;
    if (venueEntry.hydratedBurnersAccount === accountPublicKey && venueEntry.hydratedBurnersKey === burnersKey) {
      return;
    }
    venueEntry.hydratedBurnersAccount = accountPublicKey;
    venueEntry.hydratedBurnersKey = burnersKey;
    const indices = burnersKey.split(',').map(entry => Number(entry.split(':')[0]));
    void Promise.allSettled(indices.map(idx => refreshSnapshot(idx)));
  }, [accountPublicKey, burnersKey, refreshSnapshot, venueEntry]);

  // Fetch active burner snapshot immediately on switcher selection if missing
  useEffect(() => {
    if (!venueEntry || !accountPublicKey || venueEntry.disposed) return;
    if (!usePredictionsStore.getState().burnerSnapshots[activeBurnerIndex]) {
      void refreshSnapshot(activeBurnerIndex);
    }
  }, [accountPublicKey, activeBurnerIndex, refreshSnapshot, venueEntry]);

  return {
    closeOnly,
    tradeAvailable,
    canOpenPredictions,
    snapshot,
    predictionsConfig,
    accountPublicKey,
    venueClient,
    fundingAdapters,
    marketsLoading,
    marketsError,
    refreshSnapshot,
    refreshMarkets
  };
}
