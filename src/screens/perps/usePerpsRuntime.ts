import {
  createContext,
  createElement,
  type FC,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';

import { usePageActive } from 'app/layouts/page-active';
import { showPerpsAlertNotification } from 'lib/mobile/native-notifications';
import { buildPerpsAlertMonitor, type PerpsAlertMonitor } from 'lib/perps/alerts/monitor';
import { PERPS_DEFAULT_MAINNET_API_URL, PERPS_DEFAULT_MAINNET_WS_URL } from 'lib/perps/config';
import { buildPerpsExchangeClient, type PerpsExchangeClient } from 'lib/perps/exchange-client';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { buildPerpsInfoClient, type PerpsInfoClient } from 'lib/perps/info-client';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { registerPerpsWsResetHook, usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { fetchBurnerAccountSnapshot, isMissingEvmKeyError } from 'lib/perps/use-perps-exposure-bootstrap';
import { runSharedPerpsTransferReconcile } from 'lib/perps/use-perps-transfer-reconciler';
import { buildPerpsWsManager } from 'lib/perps/ws-manager';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsConfig } from 'lib/remote-config/schema';
import { selectPerpsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';

const PERPS_RECONCILE_INTERVAL_MS = 15_000;

// Privacy-preserving alert monitor lifecycle (persists across /perps/* route unmounts; reset on lock or account switch).
interface AlertRuntimeSession {
  accountPublicKey: string;
  monitor: PerpsAlertMonitor;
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
  const monitor = buildPerpsAlertMonitor({
    notify: payload => {
      void showPerpsAlertNotification(payload.idOffset, payload.title, payload.body, payload.route);
    }
  });
  let session: AlertRuntimeSession;
  const unregisterReset = registerPerpsWsResetHook(() => {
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

export interface PerpsRuntimeState {
  closeOnly: boolean;
  snapshot: BridgeConfigSnapshot;
  perpsConfig: PerpsConfig | null;
  accountPublicKey: string;
  infoClient: PerpsInfoClient | null;
  exchangeClient: PerpsExchangeClient | null;
  marketsError: boolean;
  refreshSnapshot: (burnerIndex?: number) => Promise<void>;
  refreshMarkets: () => Promise<void>;
}

export interface UsePerpsRuntimeOptions {
  active?: boolean;
  publicOnly?: boolean;
  skipTransferReconcile?: boolean;
}

export interface PerpsRuntimeProviderProps extends UsePerpsRuntimeOptions {
  children?: ReactNode;
}

const PerpsRuntimeContext = createContext<PerpsRuntimeState | null>(null);

function usePerpsRuntimeInternal({
  active = true,
  publicOnly = false,
  skipTransferReconcile = false
}: UsePerpsRuntimeOptions = {}): PerpsRuntimeState {
  const pageActive = usePageActive() && active;
  const accountPublicKey = useWalletStore(state => state.currentAccount?.publicKey ?? '');
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;
  const {
    snapshot,
    closeOnly,
    tradeAvailable,
    canOpenPerps = tradeAvailable || closeOnly,
    configResolved
  } = usePerpsAvailability();
  const effectiveCloseOnly = closeOnly || !tradeAvailable;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const perpsConfig = selectPerpsConfig(snapshot);
  const hasPerpsConfig = Boolean(perpsConfig);
  const burners = usePerpsStore(state => state.burners);
  const shouldListBurners = !publicOnly;
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnersKey = useMemo(() => burners.map(b => `${b.index}:${b.address.toLowerCase()}`).join(','), [burners]);

  const apiUrl = perpsConfig?.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL;
  const wsUrl = perpsConfig?.wsBaseUrl ?? PERPS_DEFAULT_MAINNET_WS_URL;

  const [marketsError, setMarketsError] = useState(false);

  const infoClient = useMemo(
    () =>
      pageActive && (!publicOnly || canOpenPerps) && (Boolean(accountPublicKey) || publicOnly) && hasPerpsConfig
        ? buildPerpsInfoClient({ apiUrl })
        : null,
    [accountPublicKey, apiUrl, canOpenPerps, hasPerpsConfig, pageActive, publicOnly]
  );

  const exchangeClient = useMemo(
    () =>
      !publicOnly && infoClient
        ? buildPerpsExchangeClient({
            apiUrl,
            infoClient,
            signer: buildWalletPerpsSigner()
          })
        : null,
    [apiUrl, infoClient, publicOnly]
  );

  const fundingAdapters = useMemo(
    () =>
      !skipTransferReconcile && infoClient && exchangeClient
        ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient })
        : [],
    [exchangeClient, infoClient, skipTransferReconcile]
  );

  useEffect(() => {
    if (!publicOnly && pageActive) {
      usePerpsStore.getState().setCloseOnly(closeOnly);
    }
  }, [closeOnly, pageActive, publicOnly]);

  const runtimeEpochRef = useRef(0);
  const snapshotSeqByBurnerRef = useRef<Map<number, number>>(new Map());
  const marketsSeqRef = useRef(0);
  useEffect(() => {
    const seqMap = snapshotSeqByBurnerRef.current;
    return () => {
      runtimeEpochRef.current += 1;
      seqMap.clear();
    };
  }, [accountPublicKey, infoClient, publicOnly]);

  const refreshSnapshot = useCallback(
    async (burnerIndex?: number) => {
      if (publicOnly || !infoClient || !accountPublicKey) return;
      const requestEpoch = runtimeEpochRef.current;
      const store = usePerpsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const nextSeq = (snapshotSeqByBurnerRef.current.get(targetIndex) ?? 0) + 1;
      snapshotSeqByBurnerRef.current.set(targetIndex, nextSeq);

      const existingSnap = store.burnerSnapshots[burner.index];
      const prevSnapshot =
        existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase() ? existingSnap : undefined;
      const result = await fetchBurnerAccountSnapshot(infoClient, burner, prevSnapshot);

      const latestStore = usePerpsStore.getState();
      const latestBurner = latestStore.burners.find(b => b.index === targetIndex);
      if (
        runtimeEpochRef.current !== requestEpoch ||
        snapshotSeqByBurnerRef.current.get(targetIndex) !== nextSeq ||
        accountPublicKeyRef.current !== accountPublicKey ||
        latestBurner?.address.toLowerCase() !== burner.address.toLowerCase()
      ) {
        return;
      }

      if (result.snapshot && result.snapshot !== prevSnapshot) {
        latestStore.applyBurnerSnapshot(result.snapshot);
      }
    },
    [accountPublicKey, infoClient, publicOnly]
  );

  useEffect(() => {
    if (publicOnly || !pageActive || !accountPublicKey) return;
    void usePerpsStore.getState().hydratePrefs();
  }, [accountPublicKey, pageActive, publicOnly]);

  useEffect(() => {
    if (!pageActive || !accountPublicKey || !shouldListBurners) return undefined;
    let cancelled = false;
    const store = usePerpsStore.getState();

    const signer = buildWalletPerpsSigner();
    void signer
      .perpsListBurners(accountPublicKey)
      .then(list => {
        if (cancelled) return;
        store.hydrateBurners(list);
      })
      .catch(err => {
        if (cancelled) return;
        store.setBurnerLoadError(isMissingEvmKeyError(err) ? 'no-evm-key' : 'load-failed');
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, pageActive, shouldListBurners]);

  const refreshMarkets = useCallback(async () => {
    if (!infoClient || (!accountPublicKey && !publicOnly)) return;
    const requestEpoch = runtimeEpochRef.current;
    const capturedAccount = accountPublicKey;
    const nextSeq = ++marketsSeqRef.current;
    const isStale = () =>
      runtimeEpochRef.current !== requestEpoch ||
      marketsSeqRef.current !== nextSeq ||
      accountPublicKeyRef.current !== capturedAccount;
    setMarketsError(false);
    try {
      const { markets } = await infoClient.fetchMetaAndAssetCtxs();
      if (isStale()) return;
      usePerpsStore.getState().applyMarkets(markets, apiUrl);
      setMarketsError(false);
    } catch {
      if (isStale()) return;
      setMarketsError(usePerpsStore.getState().markets.length === 0);
    }
  }, [accountPublicKey, apiUrl, infoClient, publicOnly]);

  useEffect(() => {
    if (!infoClient || (!accountPublicKey && !publicOnly)) {
      setMarketsError(false);
      return undefined;
    }
    const midsSource = { apiUrl, wsUrl };
    let cancelled = false;
    void refreshMarkets();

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
        usePerpsStore.getState().applyMids(mids, midsSource);
      }
    });

    const unregisterReset = registerPerpsWsResetHook(() => ws.reset());

    return () => {
      cancelled = true;
      unsubWs();
      unregisterReset();
      ws.reset();
    };
  }, [accountPublicKey, apiUrl, infoClient, publicOnly, refreshMarkets, wsUrl]);

  // Hydrate snapshots for all listed burners once Vault returns the burner list or a new burner is added.
  useEffect(() => {
    if (publicOnly || !infoClient || !accountPublicKey || !burnersKey) return;
    const indices = burnersKey.split(',').map(entry => Number(entry.split(':')[0]));
    void Promise.allSettled(indices.map(idx => refreshSnapshot(idx)));
  }, [accountPublicKey, burnersKey, infoClient, publicOnly, refreshSnapshot]);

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
    if (publicOnly || !infoClient || !accountPublicKey || burners.length === 0) return;
    void refreshSnapshot(activeBurnerIndex);
  }, [accountPublicKey, activeBurnerIndex, burners.length, infoClient, publicOnly, refreshSnapshot]);

  // Reconcile pending funding transfers and CLOID order journals on mount, burner changes, and interval.
  useEffect(() => {
    if (publicOnly || !configResolved || !infoClient || !exchangeClient || !accountPublicKey) return undefined;
    let cancelled = false;
    const network = perpsConfig?.isTestnet ? 'testnet' : 'mainnet';

    const runReconcile = () => {
      if (cancelled) return;
      if (!skipTransferReconcile) {
        void runSharedPerpsTransferReconcile({
          accountId: accountPublicKey,
          network,
          closeOnly: effectiveCloseOnly,
          adapters: fundingAdapters,
          infoClient,
          exchangeClient,
          snapshot: snapshotRef.current
        }).catch(() => undefined);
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
    burnersKey,
    configResolved,
    effectiveCloseOnly,
    exchangeClient,
    fundingAdapters,
    infoClient,
    perpsConfig?.isTestnet,
    publicOnly,
    skipTransferReconcile
  ]);

  useEffect(() => {
    if (!accountPublicKey) {
      disposeAlertSession();
      return undefined;
    }
    if (publicOnly || !pageActive || !infoClient) return undefined;
    const session = getOrCreateAlertSession(accountPublicKey);
    let cancelled = false;

    const evaluateSnapshotsClearinghouse = (
      snapshots: Record<number, PerpsBurnerAccountSnapshot>,
      mids: Record<string, string>
    ) => {
      if (cancelled || activeAlertSession !== session) return;
      for (const snap of Object.values(snapshots)) {
        if (snap.activated && snap.clearinghouse) {
          session.monitor.evaluateClearinghouse(snap.clearinghouse, mids, snap.address.toLowerCase());
        }
      }
    };

    const pollBurnerFills = (snap: PerpsBurnerAccountSnapshot, force = false) => {
      if (cancelled || activeAlertSession !== session || !infoClient || !snap.activated) return;
      const burnerKey = snap.address.toLowerCase();
      if (!force && session.polledActivatedBurners.has(burnerKey)) return;
      if (session.inFlightFillBurners.has(burnerKey)) return;
      session.polledActivatedBurners.add(burnerKey);
      session.inFlightFillBurners.add(burnerKey);

      const prevSince = session.sinceByBurner.get(burnerKey) ?? session.alertSinceMs;
      const pollStartedAt = Date.now();
      void (async () => {
        try {
          const fills = await infoClient.fetchUserFillsByTime(snap.address, prevSince);
          if (cancelled || activeAlertSession !== session) return;
          const maxFillTime = fills.reduce((max, fill) => Math.max(max, fill.time), -1);
          const nextSince = Math.max(prevSince, maxFillTime >= 0 ? maxFillTime + 1 : prevSince, pollStartedAt - 5_000);
          session.sinceByBurner.set(burnerKey, nextSince);
          session.monitor.evaluateFills(fills);
        } catch {
          // Ignore transient fill polling failures; next interval will retry.
        } finally {
          session.inFlightFillBurners.delete(burnerKey);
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
  }, [accountPublicKey, infoClient, pageActive, publicOnly]);

  return useMemo(
    () => ({
      closeOnly,
      snapshot,
      perpsConfig,
      accountPublicKey,
      infoClient,
      exchangeClient,
      marketsError,
      refreshSnapshot,
      refreshMarkets
    }),
    [
      accountPublicKey,
      closeOnly,
      exchangeClient,
      infoClient,
      marketsError,
      perpsConfig,
      refreshMarkets,
      refreshSnapshot,
      snapshot
    ]
  );
}

/**
 * Provides a shared Perps runtime across `/perps/*` routes so route transitions
 * keep one live WebSocket and avoid re-bursting Vault/REST/reconcile calls.
 */
export const PerpsRuntimeProvider: FC<PerpsRuntimeProviderProps> = ({
  active = true,
  publicOnly = false,
  skipTransferReconcile = false,
  children
}) => {
  const runtime = usePerpsRuntimeInternal({ active, publicOnly, skipTransferReconcile });
  return createElement(PerpsRuntimeContext.Provider, { value: active ? runtime : null }, children);
};

/**
 * Coordinates the Perps info/exchange clients, live WebSocket mids subscription,
 * and periodic burner account snapshots for the active Miden account.
 */
export function usePerpsRuntime(options?: UsePerpsRuntimeOptions): PerpsRuntimeState {
  const shared = useContext(PerpsRuntimeContext);
  const local = usePerpsRuntimeInternal({
    active: shared === null && (options?.active ?? true),
    publicOnly: options?.publicOnly,
    skipTransferReconcile: options?.skipTransferReconcile
  });
  return shared ?? local;
}
