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
  polledActivatedBurners: Set<string>;
  inFlightFillBurners: Set<string>;
  sinceByBurner: Map<string, number>;
  unregisterReset: () => void;
}

let activeAlertSession: AlertRuntimeSession | null = null;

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
    polledActivatedBurners: new Set<string>(),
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

  const burners = usePredictionsStore(s => s.burners);
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const markets = usePredictionsStore(s => s.markets);
  const burnersKey = useMemo(() => burners.map(b => `${b.index}:${b.address.toLowerCase()}`).join(','), [burners]);

  const [marketsLoading, setMarketsLoading] = useState(markets.length === 0);
  const [marketsError, setMarketsError] = useState(false);

  const venueClient = useMemo(
    () =>
      predictionsConfig
        ? createPredictionVenueClient(venueId, {
            apiUrl,
            wsUrl,
            signer: buildWalletPredictionsSigner(),
            onWsStatusChange: status => usePredictionsStore.getState().setWsStatus(status),
            onWsStaleChange: stale => usePredictionsStore.getState().setFeedStale(stale)
          })
        : null,
    [apiUrl, predictionsConfig, venueId, wsUrl]
  );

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

      if (result.snapshot?.activated && result.snapshot.holdings.length > 0) {
        const session = getOrCreateAlertSession(accountPublicKey);
        const heldOutcomeIds = result.snapshot.holdings.map(h => h.outcomeId);
        if (Object.keys(result.settledOutcomes).length > 0) {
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
              if (fills.length > 0) {
                const maxTime = fills.reduce((max, item) => Math.max(max, item.time), sinceMs);
                session.sinceByBurner.set(addrKey, maxTime + 1);
                if (session.polledActivatedBurners.has(addrKey)) {
                  session.monitor.evaluateFills(fills);
                }
              }
              session.polledActivatedBurners.add(addrKey);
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

  // Hydrate persisted prefs & burner metadata
  useEffect(() => {
    let cancelled = false;
    const store = usePredictionsStore.getState();
    void store.hydratePrefs();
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

  // Initial markets load + websocket / hook disposal cleanup
  useEffect(() => {
    if (!venueClient || !accountPublicKey) return undefined;
    void refreshMarkets();
    return () => {
      try {
        if (typeof venueClient.dispose === 'function') {
          venueClient.dispose();
        } else {
          venueClient.getWsConnection().reset();
        }
      } catch {
        // Ignore teardown error
      }
    };
  }, [accountPublicKey, refreshMarkets, venueClient]);

  // Hydrate snapshots across listed burners
  useEffect(() => {
    if (!venueClient || !accountPublicKey || !burnersKey) return;
    const indices = burnersKey.split(',').map(entry => Number(entry.split(':')[0]));
    void Promise.allSettled(indices.map(idx => refreshSnapshot(idx)));
  }, [accountPublicKey, burnersKey, venueClient, refreshSnapshot]);

  // Poll active burner snapshot + markets while screen is mounted
  useEffect(() => {
    if (!venueClient || !accountPublicKey) return undefined;
    const timer = setInterval(() => {
      void refreshSnapshot(activeBurnerIndex);
      void refreshMarkets();
    }, PREDICTIONS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [accountPublicKey, activeBurnerIndex, refreshMarkets, refreshSnapshot, venueClient]);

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
