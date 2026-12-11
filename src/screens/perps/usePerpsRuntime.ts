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
  useSyncExternalStore
} from 'react';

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
type PerpsFeedState = Pick<ReturnType<typeof usePerpsStore.getState>, 'wsStatus' | 'feedStale'>;
const perpsFeedOwners: PerpsFeedState[] = [];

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
  exchangeClient: PerpsExchangeClient | null;
  refreshSnapshot: (burnerIndex?: number) => Promise<void>;
}

export interface UsePerpsRuntimeOptions {
  active?: boolean;
  skipTransferReconcile?: boolean;
}

export interface PerpsRuntimeProviderProps extends UsePerpsRuntimeOptions {
  children?: ReactNode;
}

const PerpsRuntimeContext = createContext<PerpsRuntimeState | null>(null);

function usePerpsRuntimeInternal({
  active = true,
  skipTransferReconcile = false
}: UsePerpsRuntimeOptions = {}): PerpsRuntimeState {
  const accountPublicKey = useWalletStore(state => state.currentAccount?.publicKey ?? '');
  const network = useSyncExternalStore(subscribeEffectiveEndpoints, getEffectiveNetworkName);
  const accountPublicKeyRef = useRef(accountPublicKey);
  accountPublicKeyRef.current = accountPublicKey;
  const { snapshot, closeOnly, tradeAvailable, configResolved } = usePerpsAvailability();
  const effectiveCloseOnly = closeOnly || !tradeAvailable;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const perpsConfig = selectPerpsConfig(snapshot);
  const hasPerpsConfig = Boolean(perpsConfig);
  const burners = usePerpsStore(state => state.burners);
  const activeBurnerIndex = usePerpsStore(state => state.activeBurnerIndex);
  const burnersKey = useMemo(() => burners.map(b => `${b.index}:${b.address.toLowerCase()}`).join(','), [burners]);

  const apiUrl = perpsConfig?.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL;
  const wsUrl = perpsConfig?.wsBaseUrl ?? PERPS_DEFAULT_MAINNET_WS_URL;

  const infoClient = useMemo(
    () => (active && hasPerpsConfig ? buildPerpsInfoClient({ apiUrl }) : null),
    [active, apiUrl, hasPerpsConfig]
  );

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
    () =>
      !skipTransferReconcile && infoClient && exchangeClient
        ? buildDefaultPerpsFundingAdapters({ exchangeClient, infoClient })
        : [],
    [exchangeClient, infoClient, skipTransferReconcile]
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

      const existingSnap = store.burnerSnapshots[burner.index];
      const prevSnapshot =
        existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase() ? existingSnap : undefined;
      const result = await fetchBurnerAccountSnapshot(infoClient, burner, prevSnapshot);

      const latestStore = usePerpsStore.getState();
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
    },
    [accountPublicKey, infoClient]
  );

  useEffect(() => {
    if (!active) return undefined;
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
      .catch(err => {
        if (cancelled) return;
        store.setBurnerLoadError(isMissingEvmKeyError(err) ? 'no-evm-key' : 'load-failed');
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, active]);

  useEffect(() => {
    if (!infoClient || !accountPublicKey) return undefined;
    let cancelled = false;
    const feed: PerpsFeedState = { wsStatus: 'disconnected', feedStale: false };
    perpsFeedOwners.push(feed);
    const isFeedOwner = () => perpsFeedOwners.at(-1) === feed;

    void infoClient
      .fetchMetaAndAssetCtxs()
      .then(({ markets }) => {
        if (!cancelled && isFeedOwner()) {
          usePerpsStore.getState().applyMarkets(markets);
        }
      })
      .catch(() => undefined);

    const ws = buildPerpsWsManager({
      wsUrl,
      onStatusChange: status => {
        feed.wsStatus = status;
        if (isFeedOwner()) usePerpsStore.getState().setWsStatus(status);
      },
      onStaleChange: stale => {
        feed.feedStale = stale;
        if (isFeedOwner()) usePerpsStore.getState().setFeedStale(stale);
      }
    });

    const unsubWs = ws.subscribe({ type: 'allMids' }, payload => {
      if (!isFeedOwner() || !payload || typeof payload !== 'object') return;
      const mids = (payload as { mids?: Record<string, string> }).mids;
      if (mids && typeof mids === 'object') {
        usePerpsStore.getState().applyMids(mids);
      }
    });

    const unregisterReset = registerPerpsWsResetHook(() => ws.reset());

    return () => {
      cancelled = true;
      const wasOwner = isFeedOwner();
      perpsFeedOwners.splice(perpsFeedOwners.indexOf(feed), 1);
      unsubWs();
      unregisterReset();
      ws.reset();
      if (wasOwner) {
        usePerpsStore.setState(perpsFeedOwners.at(-1) ?? { wsStatus: 'disconnected', feedStale: false });
      }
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
  useEffect(() => {
    if (!configResolved || !infoClient || !exchangeClient || !accountPublicKey) return undefined;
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
    skipTransferReconcile
  ]);

  useEffect(() => {
    if (!accountPublicKey) {
      disposeAlertSession();
      return undefined;
    }
    if (!active) return undefined;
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
  }, [accountPublicKey, active, infoClient, network]);

  return useMemo(
    () => ({
      closeOnly,
      snapshot,
      perpsConfig,
      accountPublicKey,
      infoClient,
      exchangeClient,
      refreshSnapshot
    }),
    [accountPublicKey, closeOnly, exchangeClient, infoClient, perpsConfig, refreshSnapshot, snapshot]
  );
}

/**
 * Provides a shared Perps runtime across `/perps/*` routes so route transitions
 * keep one live WebSocket and avoid re-bursting Vault/REST/reconcile calls.
 */
export const PerpsRuntimeProvider: FC<PerpsRuntimeProviderProps> = ({
  active = true,
  skipTransferReconcile = false,
  children
}) => {
  const runtime = usePerpsRuntimeInternal({ active, skipTransferReconcile });
  return createElement(PerpsRuntimeContext.Provider, { value: runtime }, children);
};

/**
 * Coordinates the Perps info/exchange clients, live WebSocket mids subscription,
 * and periodic burner account snapshots for the active Miden account.
 */
export function usePerpsRuntime(): PerpsRuntimeState {
  const shared = useContext(PerpsRuntimeContext);
  const local = usePerpsRuntimeInternal({ active: shared === null });
  return shared ?? local;
}
