import { useCallback, useEffect, useMemo, useRef } from 'react';

import { useAccount } from 'lib/miden/front';
import { showPerpsAlertNotification } from 'lib/mobile/native-notifications';
import { buildPerpsAlertMonitor, type PerpsAlertMonitor } from 'lib/perps/alerts/monitor';
import { PERPS_DEFAULT_MAINNET_API_URL, PERPS_DEFAULT_MAINNET_WS_URL } from 'lib/perps/config';
import { buildPerpsExchangeClient, type PerpsExchangeClient } from 'lib/perps/exchange-client';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { reconcilePerpsTransfers } from 'lib/perps/funding/reconciler';
import { buildPerpsInfoClient, type PerpsInfoClient } from 'lib/perps/info-client';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { registerPerpsWsResetHook, usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { buildPerpsWsManager } from 'lib/perps/ws-manager';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsConfig } from 'lib/remote-config/schema';
import { selectPerpsConfig } from 'lib/remote-config/values';

const PERPS_RECONCILE_INTERVAL_MS = 15_000;

export interface PerpsRuntimeState {
  closeOnly: boolean;
  snapshot: BridgeConfigSnapshot;
  perpsConfig: PerpsConfig | null;
  accountPublicKey: string;
  infoClient: PerpsInfoClient | null;
  exchangeClient: PerpsExchangeClient | null;
  refreshSnapshot: (burnerIndex?: number) => Promise<void>;
}

/**
 * Coordinates the Perps info/exchange clients, live WebSocket mids subscription,
 * and periodic burner account snapshots for the active Miden account.
 */
export function usePerpsRuntime(): PerpsRuntimeState {
  const account = useAccount();
  const accountPublicKey = account.publicKey;
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;
  const { snapshot, closeOnly } = usePerpsAvailability();
  const perpsConfig = selectPerpsConfig(snapshot);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnersKey = useMemo(() => burners.map(b => `${b.index}:${b.address.toLowerCase()}`).join(','), [burners]);

  const apiUrl = perpsConfig?.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL;
  const wsUrl = perpsConfig?.wsBaseUrl ?? PERPS_DEFAULT_MAINNET_WS_URL;

  const infoClient = useMemo(() => (perpsConfig ? buildPerpsInfoClient({ apiUrl }) : null), [apiUrl, perpsConfig]);

  const exchangeClient = useMemo(
    () =>
      infoClient
        ? buildPerpsExchangeClient({
            apiUrl,
            infoClient,
            signer: buildWalletPerpsSigner()
          })
        : null,
    [apiUrl, infoClient]
  );

  const fundingAdapters = useMemo(
    () => (infoClient && exchangeClient ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient }) : []),
    [exchangeClient, infoClient]
  );

  useEffect(() => {
    usePerpsStore.getState().setCloseOnly(closeOnly);
  }, [closeOnly]);

  const refreshSnapshot = useCallback(
    async (burnerIndex?: number) => {
      if (!infoClient || !accountPublicKey) return;
      const store = usePerpsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const [chResult, spotResult, ordersResult, roleResult] = await Promise.allSettled([
        infoClient.fetchClearinghouseState(burner.address),
        infoClient.fetchSpotClearinghouseState(burner.address),
        infoClient.fetchFrontendOpenOrders(burner.address),
        infoClient.fetchUserRole(burner.address)
      ]);

      const latestStore = usePerpsStore.getState();
      const latestBurner = latestStore.burners.find(b => b.index === targetIndex);
      if (
        accountPublicKeyRef.current !== accountPublicKey ||
        latestBurner?.address.toLowerCase() !== burner.address.toLowerCase()
      ) {
        return;
      }

      const clearinghouse = chResult.status === 'fulfilled' ? chResult.value : null;
      const spot = spotResult.status === 'fulfilled' ? spotResult.value : null;
      const openOrders = ordersResult.status === 'fulfilled' ? ordersResult.value : [];
      const userRole = roleResult.status === 'fulfilled' ? roleResult.value : 'missing';

      const usdcSpot = spot?.balances.find(b => b.coin.toUpperCase() === 'USDC')?.total ?? '0';

      const snap: PerpsBurnerAccountSnapshot = {
        burnerIndex: burner.index,
        address: burner.address,
        userRole,
        activated: userRole !== 'missing',
        accountValueUsd: clearinghouse?.marginSummary.accountValue ?? '0',
        withdrawableUsd: clearinghouse?.withdrawable ?? '0',
        spotUsdcUsd: usdcSpot,
        clearinghouse,
        openOrders,
        updatedAt: Date.now()
      };

      store.applyBurnerSnapshot(snap);
    },
    [accountPublicKey, infoClient]
  );

  useEffect(() => {
    let cancelled = false;
    const store = usePerpsStore.getState();
    void store.hydratePrefs();

    if (!accountPublicKey) return undefined;

    const signer = buildWalletPerpsSigner();
    void signer
      .perpsListBurners(accountPublicKey)
      .then(list => {
        if (cancelled) return;
        store.hydrateBurners(list);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey]);

  useEffect(() => {
    if (!infoClient || !accountPublicKey) return undefined;
    let cancelled = false;

    void infoClient
      .fetchMetaAndAssetCtxs()
      .then(({ markets }) => {
        if (!cancelled) {
          usePerpsStore.getState().applyMarkets(markets);
        }
      })
      .catch(() => undefined);

    const ws = buildPerpsWsManager({
      wsUrl,
      onStatusChange: status => {
        if (!cancelled) usePerpsStore.getState().setWsStatus(status);
      },
      onStaleChange: stale => {
        if (!cancelled) usePerpsStore.getState().setFeedStale(stale);
      }
    });

    const unsubWs = ws.subscribe({ type: 'allMids' }, payload => {
      if (cancelled || !payload || typeof payload !== 'object') return;
      const mids = (payload as { mids?: Record<string, string> }).mids;
      if (mids && typeof mids === 'object') {
        usePerpsStore.getState().applyMids(mids);
      }
    });

    const unregisterReset = registerPerpsWsResetHook(() => ws.reset());

    return () => {
      cancelled = true;
      unsubWs();
      unregisterReset();
      ws.reset();
    };
  }, [accountPublicKey, infoClient, wsUrl]);

  // Hydrate snapshots for all listed burners once Vault returns the burner list or a new burner is added.
  useEffect(() => {
    if (!infoClient || !accountPublicKey || !burnersKey) return;
    const indices = burnersKey.split(',').map(entry => Number(entry.split(':')[0]));
    void Promise.allSettled(indices.map(idx => refreshSnapshot(idx)));
  }, [accountPublicKey, burnersKey, infoClient, refreshSnapshot]);

  // Refresh the active burner snapshot whenever the user switches to a different trading address.
  const prevAccountPublicKeyRef = useRef<string>(accountPublicKey);
  const prevActiveBurnerRef = useRef<number>(activeBurnerIndex);
  useEffect(() => {
    if (prevAccountPublicKeyRef.current !== accountPublicKey) {
      prevAccountPublicKeyRef.current = accountPublicKey;
      prevActiveBurnerRef.current = activeBurnerIndex;
      return;
    }
    if (prevActiveBurnerRef.current === activeBurnerIndex) return;
    prevActiveBurnerRef.current = activeBurnerIndex;
    if (!infoClient || !accountPublicKey || burners.length === 0) return;
    void refreshSnapshot(activeBurnerIndex);
  }, [accountPublicKey, activeBurnerIndex, burners.length, infoClient, refreshSnapshot]);

  // Reconcile pending funding transfers and CLOID order journals on mount, burner changes, and interval.
  const reconcileInFlightRef = useRef<Promise<unknown> | null>(null);
  useEffect(() => {
    if (!infoClient || !exchangeClient || !accountPublicKey) return undefined;
    let cancelled = false;
    const network = perpsConfig?.isTestnet ? 'testnet' : 'mainnet';

    const runReconcile = () => {
      if (cancelled) return;
      if (!reconcileInFlightRef.current) {
        const task = reconcilePerpsTransfers({
          accountId: accountPublicKey,
          network,
          closeOnly,
          adapters: fundingAdapters,
          infoClient,
          exchangeClient,
          snapshot
        })
          .catch(() => undefined)
          .finally(() => {
            if (reconcileInFlightRef.current === task) {
              reconcileInFlightRef.current = null;
            }
          });
        reconcileInFlightRef.current = task;
      }

      const currentBurners = usePerpsStore.getState().burners;
      for (const burner of currentBurners) {
        void exchangeClient.reconcilePendingOrders(burner.address).catch(() => undefined);
      }
    };

    runReconcile();
    const timer = setInterval(runReconcile, PERPS_RECONCILE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    accountPublicKey,
    activeBurnerIndex,
    burnersKey,
    closeOnly,
    exchangeClient,
    fundingAdapters,
    infoClient,
    perpsConfig?.isTestnet,
    snapshot
  ]);

  // Privacy-preserving alert monitor lifecycle (reset on unmount or account switch).
  const alertMonitorRef = useRef<PerpsAlertMonitor | null>(null);
  const alertSinceRef = useRef<number>(Date.now());

  useEffect(() => {
    if (!accountPublicKey) {
      alertMonitorRef.current = null;
      return undefined;
    }
    alertSinceRef.current = Date.now();
    const monitor = buildPerpsAlertMonitor({
      notify: payload => {
        void showPerpsAlertNotification(payload.idOffset, payload.title, payload.body, payload.route);
      }
    });
    alertMonitorRef.current = monitor;
    return () => {
      monitor.reset();
      if (alertMonitorRef.current === monitor) {
        alertMonitorRef.current = null;
      }
    };
  }, [accountPublicKey]);

  useEffect(() => {
    const monitor = alertMonitorRef.current;
    if (!accountPublicKey || !monitor) return undefined;
    let cancelled = false;
    const polledActivatedBurners = new Set<string>();
    const inFlightFillBurners = new Set<string>();
    const sinceByBurner = new Map<string, number>();

    const evaluateSnapshotsClearinghouse = (
      snapshots: Record<number, PerpsBurnerAccountSnapshot>,
      mids: Record<string, string>
    ) => {
      for (const snap of Object.values(snapshots)) {
        if (snap.activated && snap.clearinghouse) {
          monitor.evaluateClearinghouse(snap.clearinghouse, mids, snap.address.toLowerCase());
        }
      }
    };

    const pollBurnerFills = (snap: PerpsBurnerAccountSnapshot, force = false) => {
      if (!infoClient || !snap.activated) return;
      const burnerKey = snap.address.toLowerCase();
      if (!force && polledActivatedBurners.has(burnerKey)) return;
      if (inFlightFillBurners.has(burnerKey)) return;
      polledActivatedBurners.add(burnerKey);
      inFlightFillBurners.add(burnerKey);

      const prevSince = sinceByBurner.get(burnerKey) ?? alertSinceRef.current;
      const pollStartedAt = Date.now();
      void (async () => {
        try {
          const fills = await infoClient.fetchUserFillsByTime(snap.address, prevSince);
          if (cancelled) return;
          const maxFillTime = fills.reduce((max, fill) => Math.max(max, fill.time), -1);
          const nextSince = Math.max(prevSince, maxFillTime >= 0 ? maxFillTime + 1 : prevSince, pollStartedAt - 5_000);
          sinceByBurner.set(burnerKey, nextSince);
          monitor.evaluateFills(fills);
        } catch {
          // Ignore transient fill polling failures; next interval will retry.
        } finally {
          inFlightFillBurners.delete(burnerKey);
        }
      })();
    };

    const evaluateActiveFills = (snapshots: Record<number, PerpsBurnerAccountSnapshot>, force = false) => {
      for (const snap of Object.values(snapshots)) {
        pollBurnerFills(snap, force);
      }
    };

    const initialState = usePerpsStore.getState();
    evaluateSnapshotsClearinghouse(initialState.burnerSnapshots, initialState.mids);
    evaluateActiveFills(initialState.burnerSnapshots);

    const unsubSnapshots = usePerpsStore.subscribe(
      state => state.burnerSnapshots,
      snapshots => {
        if (cancelled) return;
        evaluateSnapshotsClearinghouse(snapshots, usePerpsStore.getState().mids);
        evaluateActiveFills(snapshots);
      }
    );

    const unsubMids = usePerpsStore.subscribe(
      state => state.mids,
      mids => {
        if (cancelled) return;
        evaluateSnapshotsClearinghouse(usePerpsStore.getState().burnerSnapshots, mids);
      }
    );

    const fillsTimer = setInterval(() => {
      if (!cancelled) {
        evaluateActiveFills(usePerpsStore.getState().burnerSnapshots, true);
      }
    }, PERPS_RECONCILE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(fillsTimer);
      unsubSnapshots();
      unsubMids();
    };
  }, [accountPublicKey, infoClient]);

  return {
    closeOnly,
    snapshot,
    perpsConfig,
    accountPublicKey,
    infoClient,
    exchangeClient,
    refreshSnapshot
  };
}
