import {
  createContext,
  createElement,
  type FC,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef
} from 'react';

import { showPerpsAlertNotification } from 'lib/mobile/native-notifications';
import { buildPerpsAlertMonitor, type PerpsAlertMonitor } from 'lib/perps/alerts/monitor';
import { PERPS_DEFAULT_MAINNET_API_URL, PERPS_DEFAULT_MAINNET_WS_URL } from 'lib/perps/config';
import { buildPerpsExchangeClient, type PerpsExchangeClient } from 'lib/perps/exchange-client';
import { buildDefaultPerpsFundingAdapters } from 'lib/perps/funding/default-adapters';
import { buildPerpsInfoClient, type PerpsInfoClient } from 'lib/perps/info-client';
import { buildWalletPerpsSigner } from 'lib/perps/signing';
import { registerPerpsWsResetHook, usePerpsStore } from 'lib/perps/store';
import type { PerpsBurnerAccountSnapshot, PerpsUserFill } from 'lib/perps/types';
import { usePerpsAvailability } from 'lib/perps/use-perps-availability';
import { fetchBurnerAccountSnapshot, isMissingEvmKeyError } from 'lib/perps/use-perps-exposure-bootstrap';
import { runSharedPerpsTransferReconcile } from 'lib/perps/use-perps-transfer-reconciler';
import { buildPerpsWsManager } from 'lib/perps/ws-manager';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsConfig } from 'lib/remote-config/schema';
import { selectPerpsConfig } from 'lib/remote-config/values';
import {
  advanceRewardsReplayCursor,
  fillAlreadyAccepted,
  HYPERLIQUID_FILL_PAGE_LIMIT,
  retainUnacceptedFills,
  rewardsEngine,
  rewardsFillPairKey,
  type RewardsIngestResult,
  type RewardsReplayCursor
} from 'lib/rewards/engine';
import { getRewardsLifecycleGeneration } from 'lib/rewards/store';
import { useWalletStore } from 'lib/store';

const PERPS_RECONCILE_INTERVAL_MS = 15_000;

interface RewardsFillFlight {
  token: symbol;
}

interface RewardsBurnerBook {
  lifecycle: number;
  cursor?: RewardsReplayCursor;
  pending: PerpsUserFill[];
}

// Privacy-preserving alert monitor lifecycle (persists across /perps/* route unmounts; reset on lock or account switch).
interface AlertRuntimeSession {
  accountPublicKey: string;
  monitor: PerpsAlertMonitor;
  alertSinceMs: number;
  polledActivatedBurners: Set<string>;
  sinceByBurner: Map<string, number>;
  rewardsVenueId: string | null;
  rewardsBackfill: boolean;
  rewardsBooks: Map<string, RewardsBurnerBook>;
  fillFlights: Map<string, RewardsFillFlight>;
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

function bindPerpsRewardsVenue(session: AlertRuntimeSession, venueId: string): void {
  if (session.rewardsVenueId === venueId) return;
  const firstBind = session.rewardsVenueId === null;
  session.rewardsVenueId = venueId;
  if (firstBind) return;
  session.rewardsBooks.clear();
  session.fillFlights.clear();
  session.polledActivatedBurners.clear();
  session.rewardsBackfill = true;
}

function readRewardsIngest(value: RewardsIngestResult | void): RewardsIngestResult {
  if (value && typeof value === 'object' && typeof value.accepted === 'boolean') return value;
  return { accepted: false, acceptedFillPairs: [], unacceptedFillPairs: [], settlementCandidates: [] };
}

function dedupeFills(fills: readonly PerpsUserFill[]): PerpsUserFill[] {
  const byId = new Map<string, PerpsUserFill>();
  for (const fill of fills) {
    const key = rewardsFillPairKey(fill);
    if (!byId.has(key)) byId.set(key, fill);
  }
  return [...byId.values()];
}

function parkRewardsCursor(book: RewardsBurnerBook, timeMs: number): void {
  book.cursor = {
    timeMs,
    acceptedPairs: book.cursor?.timeMs === timeMs ? book.cursor.acceptedPairs : []
  };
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
    sinceByBurner: new Map<string, number>(),
    rewardsVenueId: null,
    rewardsBackfill: false,
    rewardsBooks: new Map(),
    fillFlights: new Map(),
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
  refreshSnapshot: (burnerIndex?: number, signal?: AbortSignal) => Promise<void>;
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
    async (burnerIndex?: number, signal?: AbortSignal) => {
      if (!infoClient || !accountPublicKey || signal?.aborted) return;
      const store = usePerpsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const existingSnap = store.burnerSnapshots[burner.index];
      const prevSnapshot =
        existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase() ? existingSnap : undefined;
      const result = await fetchBurnerAccountSnapshot(infoClient, burner, prevSnapshot);
      if (signal?.aborted) return;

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
    const session = getOrCreateAlertSession(accountPublicKey);
    const rewardsVenueId = `${apiUrl}|${wsUrl}`;
    bindPerpsRewardsVenue(session, rewardsVenueId);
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

    const pollBurnerFills = (snap: PerpsBurnerAccountSnapshot, force = false, backfill = false) => {
      if (cancelled || activeAlertSession !== session || !infoClient || !snap.activated) return;
      const burnerKey = snap.address.toLowerCase();
      const scope = `${accountPublicKey}\n${burnerKey}\n${rewardsVenueId}`;
      if (!force && session.polledActivatedBurners.has(burnerKey)) return;
      if (session.fillFlights.has(scope)) return;
      session.polledActivatedBurners.add(burnerKey);
      const token = Symbol('perps-fill');
      session.fillFlights.set(scope, { token });

      const prevSince = session.sinceByBurner.get(burnerKey) ?? session.alertSinceMs;
      const pollStartedAt = Date.now();
      const lifecycle = getRewardsLifecycleGeneration();
      const book = session.rewardsBooks.get(scope) ?? { lifecycle, pending: [] };
      if (book.lifecycle !== lifecycle) {
        book.lifecycle = lifecycle;
        book.cursor = { timeMs: 0, acceptedPairs: [] };
      }
      session.rewardsBooks.set(scope, book);
      const rewardsCursor = book.cursor?.timeMs;
      void (async () => {
        const stillOwner = () =>
          !cancelled &&
          activeAlertSession === session &&
          session.fillFlights.get(scope)?.token === token &&
          session.rewardsVenueId === rewardsVenueId;
        try {
          const fills = await infoClient.fetchUserFillsByTime(snap.address, prevSince);
          if (!stillOwner()) return;
          const maxFillTime = fills.reduce((max, fill) => Math.max(max, fill.time), -1);
          const nextSince = Math.max(prevSince, maxFillTime >= 0 ? maxFillTime + 1 : prevSince, pollStartedAt - 5_000);
          session.sinceByBurner.set(burnerKey, nextSince);
          session.monitor.evaluateFills(fills);

          let rewardsBatch = fills;
          if (rewardsCursor !== undefined && rewardsCursor !== prevSince) {
            rewardsBatch = await infoClient.fetchUserFillsByTime(snap.address, rewardsCursor);
            if (!stillOwner()) return;
          } else if (backfill && rewardsCursor === undefined && prevSince !== 0) {
            rewardsBatch = await infoClient.fetchUserFillsByTime(snap.address, 0);
            if (!stillOwner()) return;
          }
          if (!stillOwner()) return;

          const fresh = rewardsBatch.filter(fill => !fillAlreadyAccepted(book.cursor, fill));
          let presented = dedupeFills([...book.pending, ...fresh]);
          if (presented.length > HYPERLIQUID_FILL_PAGE_LIMIT) {
            const retained = retainUnacceptedFills(book.pending, fresh);
            book.pending = retained.pending;
            if (retained.cursorFloor !== null) parkRewardsCursor(book, retained.cursorFloor);
            presented = book.pending;
          }
          if (presented.length === 0) return;
          const acceptance = readRewardsIngest(
            rewardsEngine.ingestPerpsSnapshot({
              accountId: accountPublicKey,
              burnerAddress: snap.address,
              fills: presented,
              isTestnet: perpsConfig?.isTestnet !== false
            })
          );
          if (!stillOwner()) return;
          if (!acceptance.accepted) {
            const retained = retainUnacceptedFills(book.pending, presented);
            book.pending = retained.pending;
            if (retained.cursorFloor !== null) parkRewardsCursor(book, retained.cursorFloor);
            return;
          }
          const acceptedKeys = new Set(acceptance.acceptedFillPairs.map(rewardsFillPairKey));
          book.cursor = advanceRewardsReplayCursor(book.cursor, presented, acceptedKeys) ?? book.cursor;
          book.pending = retainUnacceptedFills(
            presented.filter(fill => !acceptedKeys.has(rewardsFillPairKey(fill))),
            []
          ).pending;
        } catch {
          // Ignore transient fill polling failures; next interval will retry.
        } finally {
          if (session.fillFlights.get(scope)?.token === token) {
            session.fillFlights.delete(scope);
          }
        }
      })();
    };

    const evaluateActiveFills = (snapshots: Record<number, PerpsBurnerAccountSnapshot>, force = false) => {
      const backfill = session.rewardsBackfill;
      if (backfill) session.rewardsBackfill = false;
      for (const snap of Object.values(snapshots)) {
        pollBurnerFills(snap, force, backfill);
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
  }, [accountPublicKey, active, apiUrl, infoClient, perpsConfig?.isTestnet, wsUrl]);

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
