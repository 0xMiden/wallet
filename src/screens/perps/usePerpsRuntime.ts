import {
  createContext,
  createElement,
  type FC,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';

import { usePageActive } from 'app/layouts/page-active';
import { PERPS_ALERT_COOLDOWN_MS } from 'lib/alerts/constants';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import { buildFillAlertDispatch, buildMarginHealthDispatchKey, sharedFillCoalescer } from 'lib/alerts/engine';
import type { AlertDispatchInput } from 'lib/alerts/types';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { showMobileAlertNotification, showPerpsAlertNotification } from 'lib/mobile/native-notifications';
import { buildPerpsAlertMonitor, type PerpsAlertMonitor } from 'lib/perps/alerts/monitor';
import { PERPS_DEFAULT_MAINNET_API_URL, PERPS_DEFAULT_MAINNET_WS_URL } from 'lib/perps/config';
import { buildPerpsExchangeClient, type PerpsExchangeClient } from 'lib/perps/exchange-client';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { buildPerpsInfoClient, type PerpsInfoClient } from 'lib/perps/info-client';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { getPerpsExposureResetEpoch, registerPerpsWsResetHook, usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { fetchBurnerAccountSnapshot, isMissingEvmKeyError } from 'lib/perps/use-perps-exposure-bootstrap';
import { runSharedPerpsTransferReconcile } from 'lib/perps/use-perps-transfer-reconciler';
import { buildPerpsWsManager, type PerpsWsManager } from 'lib/perps/ws-manager';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsConfig } from 'lib/remote-config/schema';
import { selectPerpsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';

import type { SubscribePerpsCandles } from './usePerpsCandles';

const PERPS_RECONCILE_INTERVAL_MS = 15_000;

// Privacy-preserving alert monitor lifecycle (persists across /perps/* route unmounts; reset on lock or account switch).
interface AlertRuntimeSession {
  accountPublicKey: string;
  network: string;
  monitor: PerpsAlertMonitor;
  alertSinceMs: number;
  polledActivatedBurners: Set<string>;
  inFlightFillBurners: Set<string>;
  sinceByBurner: Map<string, number>;
  unregisterReset: () => void;
}

let activeAlertSession: AlertRuntimeSession | null = null;

function isCurrentAlertSession(session: AlertRuntimeSession): boolean {
  return (
    activeAlertSession === session &&
    useWalletStore.getState().currentAccount?.publicKey === session.accountPublicKey &&
    getEffectiveNetworkName() === session.network
  );
}

function disposeAlertSession(): void {
  const session = activeAlertSession;
  if (!session) return;
  activeAlertSession = null;
  sharedFillCoalescer.clear(`perps:${session.accountPublicKey || 'anon'}:${session.network}`);
  session.unregisterReset();
  session.monitor.reset();
}

function getOrCreateAlertSession(accountPublicKey: string, network: string): AlertRuntimeSession {
  if (activeAlertSession?.accountPublicKey === accountPublicKey && activeAlertSession.network === network) {
    return activeAlertSession;
  }
  disposeAlertSession();
  let session: AlertRuntimeSession;
  const monitor = buildPerpsAlertMonitor({
    notify: payload => {
      if (!isCurrentAlertSession(session)) return;
      const nowMs = Date.now();
      const isUrgent = payload.kind === 'liquidation-urgent';
      const isLiquidation = isUrgent || payload.kind === 'liquidation-caution';
      const coin = payload.route.startsWith('/perps/position/')
        ? payload.route.slice('/perps/position/'.length).split('?')[0]!.toUpperCase()
        : '';

      if (!isLiquidation) {
        const coalesceKey = `perps:${accountPublicKey || 'anon'}:${network}`;
        sharedFillCoalescer.push(
          coalesceKey,
          {
            coinOrTitle: coin || payload.title,
            route: payload.route,
            dedupToken: `${payload.kind}:${payload.idOffset}:${payload.route}`,
            detailedLine: payload.body
          },
          items => {
            if (!isCurrentAlertSession(session)) return;
            const emitNow = Date.now();
            const input = buildFillAlertDispatch('perps', items, { accountPublicKey, network });
            void dispatchAlertEvent(input, {
              nowMs: emitNow,
              canDeliver: () => isCurrentAlertSession(session),
              fallbackSink: (alert, canDeliver) => {
                if (!isCurrentAlertSession(session) || canDeliver?.() === false) return;
                return showPerpsAlertNotification(payload.idOffset, alert.title, alert.body, alert.route);
              }
            });
          },
          nowMs
        );
        return;
      }

      const actionRoute = `${payload.route}?action=add-margin`;
      const marginKey = coin
        ? buildMarginHealthDispatchKey(accountPublicKey, network, coin, payload.burnerAddress)
        : null;

      const liquidationInput: AlertDispatchInput = {
        entityKey: marginKey ?? `perps:${payload.kind}:${payload.idOffset}:${payload.route}`,
        dedupKey: marginKey ?? `perps_runtime:${payload.kind}:${payload.route}:${payload.idOffset}`,
        kind: isUrgent ? 'liquidation_urgent' : 'liquidation_caution',
        category: 'perps',
        severity: isUrgent ? 'urgent' : 'caution',
        accountPublicKey,
        network,
        redactedTitle: payload.title,
        redactedBody: payload.body,
        detailedTitle: payload.title,
        detailedBody: payload.body,
        route: actionRoute,
        primaryAction: {
          id: 'add_margin',
          labelKey: 'alertsActionAddMargin',
          fallbackLabel: 'Add Margin',
          route: actionRoute
        },
        ...(payload.burnerAddress ? { burnerAddress: payload.burnerAddress } : {}),
        cooldownMs: PERPS_ALERT_COOLDOWN_MS,
        isPublicMarketAlert: false
      };

      void dispatchAlertEvent(liquidationInput, {
        nowMs,
        canDeliver: () => isCurrentAlertSession(session),
        fallbackSink: (notification, canDeliver) =>
          showMobileAlertNotification(notification, () => isCurrentAlertSession(session) && canDeliver?.() !== false)
      });
    }
  });
  const unregisterReset = registerPerpsWsResetHook(() => {
    if (activeAlertSession === session) {
      disposeAlertSession();
    }
  });
  session = {
    accountPublicKey,
    network,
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
  subscribeCandles: SubscribePerpsCandles;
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

interface PerpsRuntimeLease {
  infoClient: PerpsInfoClient;
  accountPublicKey: string;
  publicOnly: boolean;
  exposureResetEpoch: number;
}

type PerpsFeedState = Pick<ReturnType<typeof usePerpsStore.getState>, 'wsStatus' | 'feedStale'>;

interface PerpsFeedIdentity {
  wsUrl: string;
  lease: PerpsRuntimeLease;
  manager: PerpsWsManager;
  status: PerpsFeedState;
}

const disconnectedFeed: PerpsFeedState = { wsStatus: 'disconnected', feedStale: false };
const perpsFeedOwners: PerpsFeedIdentity[] = [];

function readWalletAccountPublicKey(): string {
  return useWalletStore.getState().currentAccount?.publicKey ?? '';
}

function runtimeLeaseIsCurrent(committed: PerpsRuntimeLease | null, lease: PerpsRuntimeLease): boolean {
  return (
    committed === lease &&
    getPerpsExposureResetEpoch() === lease.exposureResetEpoch &&
    readWalletAccountPublicKey() === lease.accountPublicKey
  );
}

function usePerpsRuntimeInternal({
  active = true,
  publicOnly = false,
  skipTransferReconcile = false
}: UsePerpsRuntimeOptions = {}): PerpsRuntimeState {
  const pageActive = usePageActive() && active;
  const accountPublicKey = useWalletStore(state => state.currentAccount?.publicKey ?? '');
  const network = useSyncExternalStore(subscribeEffectiveEndpoints, getEffectiveNetworkName);
  const exposureResetEpoch = usePerpsStore(getPerpsExposureResetEpoch);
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

  const runtimeLease = useMemo<PerpsRuntimeLease | null>(() => {
    if (!infoClient || (!accountPublicKey && !publicOnly)) return null;
    return { infoClient, accountPublicKey, publicOnly, exposureResetEpoch };
  }, [accountPublicKey, exposureResetEpoch, infoClient, publicOnly]);
  const committedLeaseRef = useRef<PerpsRuntimeLease | null>(null);
  const committedFeedRef = useRef<PerpsFeedIdentity | null>(null);
  const snapshotSeqByBurnerRef = useRef<Map<number, number>>(new Map());
  const marketsSeqRef = useRef(0);
  const feedIsCurrent = useCallback(
    (feed: PerpsFeedIdentity) =>
      committedFeedRef.current === feed && runtimeLeaseIsCurrent(committedLeaseRef.current, feed.lease),
    []
  );
  useLayoutEffect(() => {
    const burnerSequences = snapshotSeqByBurnerRef.current;
    committedLeaseRef.current = runtimeLease;
    return () => {
      committedLeaseRef.current = null;
      burnerSequences.clear();
      marketsSeqRef.current = 0;
    };
  }, [runtimeLease]);
  // Publish before passive cleanup so a replaced socket cannot write status, staleness, or mids.
  useLayoutEffect(() => {
    const lease = committedLeaseRef.current;
    if (!lease) {
      committedFeedRef.current = null;
      return;
    }
    const feedStatus = { ...disconnectedFeed };
    const identity: PerpsFeedIdentity = {
      wsUrl,
      lease,
      status: feedStatus,
      manager: buildPerpsWsManager({
        wsUrl,
        onStatusChange: status => {
          if (!feedIsCurrent(identity)) return;
          feedStatus.wsStatus = status;
          if (perpsFeedOwners.at(-1) === identity) usePerpsStore.getState().setWsStatus(status);
        },
        onStaleChange: stale => {
          if (!feedIsCurrent(identity)) return;
          feedStatus.feedStale = stale;
          if (perpsFeedOwners.at(-1) === identity) usePerpsStore.getState().setFeedStale(stale);
        }
      })
    };
    committedFeedRef.current = identity;
    perpsFeedOwners.push(identity);
    usePerpsStore.setState(feedStatus);
    return () => {
      if (committedFeedRef.current === identity) committedFeedRef.current = null;
      const wasOwner = perpsFeedOwners.at(-1) === identity;
      perpsFeedOwners.splice(perpsFeedOwners.indexOf(identity), 1);
      if (wasOwner) {
        const replacement = perpsFeedOwners.at(-1);
        usePerpsStore.setState(
          replacement?.lease.exposureResetEpoch === getPerpsExposureResetEpoch() &&
            replacement.lease.accountPublicKey === readWalletAccountPublicKey()
            ? replacement.status
            : disconnectedFeed
        );
      }
    };
  }, [feedIsCurrent, runtimeLease, wsUrl]);

  const subscribeCandles = useCallback<SubscribePerpsCandles>(
    (coin, interval, receive) => {
      const feed = committedFeedRef.current;
      if (!feed || feed.wsUrl !== wsUrl || feed.lease !== runtimeLease || !feedIsCurrent(feed)) return () => undefined;
      return feed.manager.subscribe({ type: 'candle', coin, interval }, payload => {
        if (feedIsCurrent(feed)) receive(payload);
      });
    },
    [feedIsCurrent, runtimeLease, wsUrl]
  );

  const refreshSnapshot = useCallback(
    async (burnerIndex?: number) => {
      if (!runtimeLease || runtimeLease.publicOnly || !runtimeLease.accountPublicKey) return;
      const lease = runtimeLease;
      if (!runtimeLeaseIsCurrent(committedLeaseRef.current, lease)) return;
      const store = usePerpsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const nextSeq = (snapshotSeqByBurnerRef.current.get(targetIndex) ?? 0) + 1;
      snapshotSeqByBurnerRef.current.set(targetIndex, nextSeq);

      const existingSnap = store.burnerSnapshots[burner.index];
      const prevSnapshot =
        existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase() ? existingSnap : undefined;
      const result = await fetchBurnerAccountSnapshot(lease.infoClient, burner, prevSnapshot);

      const latestStore = usePerpsStore.getState();
      const latestBurner = latestStore.burners.find(b => b.index === targetIndex);
      if (
        !runtimeLeaseIsCurrent(committedLeaseRef.current, lease) ||
        snapshotSeqByBurnerRef.current.get(targetIndex) !== nextSeq ||
        latestBurner?.address.toLowerCase() !== burner.address.toLowerCase()
      ) {
        return;
      }

      if (result.snapshot && result.snapshot !== prevSnapshot) {
        latestStore.applyBurnerSnapshot(result.snapshot);
      }
    },
    [runtimeLease]
  );

  useEffect(() => {
    if (publicOnly || !pageActive || !accountPublicKey) return;
    void usePerpsStore.getState().hydratePrefs();
  }, [accountPublicKey, exposureResetEpoch, pageActive, publicOnly]);

  useEffect(() => {
    if (!pageActive || !accountPublicKey || !shouldListBurners) return undefined;
    let cancelled = false;
    const listedEpoch = exposureResetEpoch;
    const listedAccount = accountPublicKey;
    const store = usePerpsStore.getState();
    const listIsCurrent = () =>
      !cancelled && getPerpsExposureResetEpoch() === listedEpoch && readWalletAccountPublicKey() === listedAccount;

    const signer = buildWalletPerpsSigner();
    void signer
      .perpsListBurners(accountPublicKey)
      .then(list => {
        if (!listIsCurrent()) return;
        store.hydrateBurners(list);
      })
      .catch(err => {
        if (!listIsCurrent()) return;
        store.setBurnerLoadError(isMissingEvmKeyError(err) ? 'no-evm-key' : 'load-failed');
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, exposureResetEpoch, pageActive, shouldListBurners]);

  const refreshMarkets = useCallback(async () => {
    const feed = committedFeedRef.current;
    if (!feed || feed.lease !== runtimeLease || !feedIsCurrent(feed) || perpsFeedOwners.at(-1) !== feed) return;
    const nextSeq = ++marketsSeqRef.current;
    const isStale = () => !feedIsCurrent(feed) || perpsFeedOwners.at(-1) !== feed || marketsSeqRef.current !== nextSeq;
    setMarketsError(false);
    try {
      const { markets } = await feed.lease.infoClient.fetchMetaAndAssetCtxs();
      if (isStale()) return;
      usePerpsStore.getState().applyMarkets(markets, apiUrl);
      setMarketsError(false);
    } catch {
      if (isStale()) return;
      setMarketsError(usePerpsStore.getState().markets.length === 0);
    }
  }, [apiUrl, feedIsCurrent, runtimeLease]);

  useEffect(() => {
    const feed = committedFeedRef.current;
    if (
      !infoClient ||
      (!accountPublicKey && !publicOnly) ||
      !feed ||
      feed.wsUrl !== wsUrl ||
      feed.lease !== runtimeLease ||
      feed.lease.exposureResetEpoch !== exposureResetEpoch
    ) {
      setMarketsError(false);
      return undefined;
    }
    void refreshMarkets();

    const ws = feed.manager;
    const unsubWs = ws.subscribe({ type: 'allMids' }, payload => {
      if (!feedIsCurrent(feed) || perpsFeedOwners.at(-1) !== feed || !payload || typeof payload !== 'object') return;
      const mids = (payload as { mids?: Record<string, string> }).mids;
      if (mids && typeof mids === 'object') {
        feed.status.feedStale = false;
        usePerpsStore.getState().applyMids(mids, { apiUrl, wsUrl });
      }
    });

    const unregisterReset = registerPerpsWsResetHook(() => ws.reset());

    return () => {
      unsubWs();
      unregisterReset();
      ws.reset();
    };
  }, [
    accountPublicKey,
    apiUrl,
    exposureResetEpoch,
    feedIsCurrent,
    infoClient,
    publicOnly,
    refreshMarkets,
    runtimeLease,
    wsUrl
  ]);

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
    const session = getOrCreateAlertSession(accountPublicKey, network);
    let cancelled = false;

    const evaluateSnapshotsClearinghouse = (
      snapshots: Record<number, PerpsBurnerAccountSnapshot>,
      mids: Record<string, string>
    ) => {
      if (cancelled || !isCurrentAlertSession(session)) return;
      for (const snap of Object.values(snapshots)) {
        if (snap.activated && snap.clearinghouse) {
          session.monitor.evaluateClearinghouse(snap.clearinghouse, mids, snap.address.toLowerCase());
        }
      }
    };

    const pollBurnerFills = (snap: PerpsBurnerAccountSnapshot, force = false) => {
      if (cancelled || !isCurrentAlertSession(session) || !infoClient || !snap.activated) return;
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
          if (cancelled || !isCurrentAlertSession(session)) return;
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
  }, [accountPublicKey, exposureResetEpoch, infoClient, network, pageActive, publicOnly]);

  return useMemo(
    () => ({
      closeOnly,
      snapshot,
      perpsConfig,
      accountPublicKey,
      infoClient,
      subscribeCandles,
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
      snapshot,
      subscribeCandles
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
