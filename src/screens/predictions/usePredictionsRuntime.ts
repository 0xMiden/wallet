import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { usePageActive } from 'app/layouts/page-active';
import { dispatchAlertEvent } from 'lib/alerts/dispatcher';
import { buildFillAlertDispatch, sharedFillCoalescer } from 'lib/alerts/engine';
import type { AlertDispatchInput } from 'lib/alerts/types';
import { useAccount } from 'lib/miden/front';
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { showPredictionsAlertNotification } from 'lib/mobile/native-notifications';
import type { PerpsUserFill } from 'lib/perps/types';
import { buildPredictionsAlertMonitor, type PredictionsAlertMonitor } from 'lib/predictions/alerts/monitor';
import {
  PREDICTIONS_DEFAULT_MAINNET_API_URL,
  PREDICTIONS_DEFAULT_MAINNET_WS_URL,
  predictionsProviderKey
} from 'lib/predictions/config';
import type { PredictionsFundingAdapter } from 'lib/predictions/funding/adapter';
import { buildDefaultPredictionsFundingAdapters } from 'lib/predictions/funding/default-adapters';
import { buildWalletPredictionsSigner } from 'lib/predictions/signing';
import { registerPredictionsWsResetHook, usePredictionsStore } from 'lib/predictions/store';
import type {
  PredictionBurnerAccountSnapshot,
  PredictionHoldingPosition,
  PredictionSettledOutcome
} from 'lib/predictions/types';
import { usePredictionsAvailability } from 'lib/predictions/use-predictions-availability';
import {
  fetchPredictionBurnerAccountSnapshot,
  isMissingEvmKeyError
} from 'lib/predictions/use-predictions-exposure-bootstrap';
import type { PredictionVenueClient } from 'lib/predictions/venue';
import { parseOutcomeCoin } from 'lib/predictions/venues/hyperliquid-hip4/encoding';
import { createPredictionVenueClient } from 'lib/predictions/venues/hyperliquid-hip4/venue-client';
import { getBridgeConfigSnapshot, type BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PredictionsConfig } from 'lib/remote-config/schema';
import { selectPredictionsConfig } from 'lib/remote-config/values';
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
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

const PREDICTIONS_POLL_INTERVAL_MS = 15_000;
const SETTLEMENT_BASIS_LOOKBACK_MS = 24 * 60 * 60 * 1000;

interface RewardsFillFlight {
  token: symbol;
  gen: number;
}

interface RewardsBurnerBook {
  lifecycle: number;
  cursor?: RewardsReplayCursor;
  pending: PerpsUserFill[];
  signature?: string;
  signatureLifecycle?: number;
}

interface AlertRuntimeSession {
  accountPublicKey: string;
  network: string;
  providerKey: string;
  monitor: PredictionsAlertMonitor;
  alertSinceMs: number;
  sinceByBurner: Map<string, number>;
  rewardsBooks: Map<string, RewardsBurnerBook>;
  fillFlights: Map<string, RewardsFillFlight>;
  unregisterReset: () => void;
}

let activeAlertSession: AlertRuntimeSession | null = null;

interface InFlightSnapshotEntry {
  controller: AbortController;
  waiters: Set<symbol>;
  promise: Promise<void>;
  fillOwner?: symbol;
}

interface SharedVenueClientEntry {
  key: string;
  client: PredictionVenueClient;
  activeLeases: Set<symbol>;
  handoffHolders: Set<symbol>;
  pollerAccountKey: string | null;
  pollerTimer: ReturnType<typeof setInterval> | null;
  pollerCallbacks: Map<symbol, { run: () => void; publicOnly: boolean }>;
  marketsLoading: boolean;
  marketsError: boolean;
  marketsFetchInFlight: Promise<void> | null;
  marketsStatusListeners: Set<() => void>;
  snapshotInFlight: Map<string, InFlightSnapshotEntry>;
  snapshotGen: Map<string, number>;
  hydratedBurnersAccount: string | null;
  hydratedBurnersKey: string | null;
  disposed: boolean;
}

const sharedVenueClients = new Map<string, SharedVenueClientEntry>();
const resetListeners = new Set<() => void>();

function notifyMarketsStatus(entry: SharedVenueClientEntry): void {
  for (const listener of Array.from(entry.marketsStatusListeners)) {
    listener();
  }
}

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
  entry.activeLeases.clear();
  entry.handoffHolders.clear();
  if (entry.pollerTimer !== null) {
    clearInterval(entry.pollerTimer);
    entry.pollerTimer = null;
  }
  entry.pollerCallbacks.clear();
  entry.pollerAccountKey = null;
  entry.marketsFetchInFlight = null;
  entry.marketsLoading = false;
  entry.marketsStatusListeners.clear();
  for (const inFlight of entry.snapshotInFlight.values()) {
    inFlight.controller.abort();
  }
  entry.snapshotInFlight.clear();
  entry.snapshotGen.clear();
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
  for (const listener of Array.from(resetListeners)) {
    listener();
  }
});

function disposeAlertSession(): void {
  const session = activeAlertSession;
  if (!session) return;
  activeAlertSession = null;
  sharedFillCoalescer.clear(`predictions:${session.accountPublicKey || 'anon'}:${session.network}`);
  session.unregisterReset();
  session.monitor.reset();
}

function retirePredictionsFillOwner(token: symbol | undefined): void {
  const session = activeAlertSession;
  if (!session || token === undefined) return;
  for (const [scope, flight] of session.fillFlights) {
    if (flight.token === token) session.fillFlights.delete(scope);
  }
}

function rewardsBook(session: AlertRuntimeSession, scope: string): RewardsBurnerBook {
  const lifecycle = getRewardsLifecycleGeneration();
  const existing = session.rewardsBooks.get(scope);
  if (existing) {
    if (existing.lifecycle !== lifecycle) {
      existing.lifecycle = lifecycle;
      existing.cursor = undefined;
      existing.signature = undefined;
      existing.signatureLifecycle = undefined;
    }
    return existing;
  }
  const created: RewardsBurnerBook = { lifecycle, pending: [] };
  session.rewardsBooks.set(scope, created);
  return created;
}

function readRewardsIngest(value: RewardsIngestResult | void): RewardsIngestResult {
  if (value && typeof value === 'object' && typeof value.accepted === 'boolean') return value;
  return { accepted: false, acceptedFillPairs: [], unacceptedFillPairs: [], settlementCandidates: [] };
}

function positiveUsd(value: string | undefined): boolean {
  if (value === undefined) return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0;
}

function venueSettlement(
  holding: PredictionHoldingPosition,
  venueSettled: Readonly<Record<number, PredictionSettledOutcome>>
): PredictionSettledOutcome | undefined {
  return holding.settled ?? venueSettled[holding.outcomeId];
}

function settlementSignature(
  holdings: readonly PredictionHoldingPosition[],
  venueSettled: Readonly<Record<number, PredictionSettledOutcome>>
): string {
  return holdings
    .filter(holding => Number(holding.shares) > 0)
    .map(holding => {
      const settled = venueSettlement(holding, venueSettled);
      if (!settled) return '';
      const sidePx = settled.settledPxBySide[holding.side] ?? '';
      return [
        holding.outcomeId,
        holding.side,
        holding.shares,
        holding.entryNtlUsd ?? '',
        sidePx,
        settled.settledAt ?? '',
        settled.winningSide ?? '',
        settled.settleFractionSide0
      ].join(':');
    })
    .filter(part => part.length > 0)
    .sort()
    .join('|');
}

function needsBasisLookup(holding: PredictionHoldingPosition, settled: PredictionSettledOutcome): boolean {
  const hasEntry = positiveUsd(holding.entryNtlUsd);
  const hasTime = typeof settled.settledAt === 'number' && Number.isFinite(settled.settledAt) && settled.settledAt > 0;
  return !hasEntry || !hasTime;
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

function isCurrentProvider(providerKey: string, network: string): boolean {
  return (
    getEffectiveNetworkName() === network &&
    predictionsProviderKey(selectPredictionsConfig(getBridgeConfigSnapshot())) === providerKey
  );
}

function isCurrentWalletScope(accountPublicKey: string, providerKey: string, network: string): boolean {
  const wallet = useWalletStore.getState();
  return (
    wallet.status === WalletStatus.Ready &&
    wallet.currentAccount?.publicKey === accountPublicKey &&
    isCurrentProvider(providerKey, network)
  );
}

function getOrCreateAlertSession(accountPublicKey: string, network: string, providerKey: string): AlertRuntimeSession {
  if (
    activeAlertSession &&
    activeAlertSession.accountPublicKey === accountPublicKey &&
    activeAlertSession.network === network &&
    activeAlertSession.providerKey === providerKey
  ) {
    return activeAlertSession;
  }
  disposeAlertSession();
  let session: AlertRuntimeSession;
  const canDeliver = () =>
    activeAlertSession === session && isCurrentWalletScope(accountPublicKey, providerKey, network);
  const monitor = buildPredictionsAlertMonitor({
    notify: payload => {
      if (!canDeliver()) return;
      const nowMs = Date.now();
      const isSettled = payload.kind === 'settled';

      if (!isSettled) {
        const coalesceKey = `predictions:${accountPublicKey || 'anon'}:${network}`;
        sharedFillCoalescer.push(
          coalesceKey,
          {
            coinOrTitle: payload.title,
            route: payload.route,
            dedupToken: `${payload.kind}:${payload.idOffset}:${payload.route}`,
            detailedLine: payload.body
          },
          items => {
            if (!canDeliver()) return;
            const emitNow = Date.now();
            const input = buildFillAlertDispatch('predictions', items, { accountPublicKey, network });
            void dispatchAlertEvent(input, {
              nowMs: emitNow,
              canDeliver,
              fallbackSink: (alert, canShow) => {
                if (!canDeliver() || canShow?.() === false) return;
                return showPredictionsAlertNotification(payload.idOffset, alert.title, alert.body, alert.route);
              }
            });
          },
          nowMs
        );
        return;
      }

      const outcomeId = payload.route.startsWith('/predictions/event/')
        ? payload.route.slice('/predictions/event/'.length).split('?')[0]
        : '';
      const identity = outcomeId
        ? `predictions_settled:${accountPublicKey}:${network}:${outcomeId}`
        : `predictions_runtime:${accountPublicKey}:${network}:${payload.kind}:${payload.route}:${payload.idOffset}`;

      const settledInput: AlertDispatchInput = {
        entityKey: identity,
        dedupKey: identity,
        kind: 'prediction_settled',
        category: 'predictions',
        severity: 'normal',
        accountPublicKey,
        network,
        redactedTitle: payload.title,
        redactedBody: payload.body,
        detailedTitle: payload.title,
        detailedBody: payload.body,
        route: payload.route,
        primaryAction: {
          id: 'claim',
          labelKey: 'alertsActionViewMarket',
          fallbackLabel: 'View Market',
          route: payload.route
        },
        cooldownMs: 365 * 24 * 60 * 60 * 1000,
        isPublicMarketAlert: false
      };

      void dispatchAlertEvent(settledInput, {
        nowMs,
        canDeliver,
        fallbackSink: (alert, canShow) => {
          if (!canDeliver() || canShow?.() === false) return;
          return showPredictionsAlertNotification(
            alert.notificationId % 1_000_000_000,
            alert.title,
            alert.body,
            alert.route
          );
        }
      });
    }
  });
  const unregisterReset = registerPredictionsWsResetHook(() => {
    if (activeAlertSession === session) {
      disposeAlertSession();
    }
  });
  session = {
    accountPublicKey,
    network,
    providerKey,
    monitor,
    alertSinceMs: Date.now(),
    sinceByBurner: new Map<string, number>(),
    rewardsBooks: new Map(),
    fillFlights: new Map(),
    unregisterReset
  };
  activeAlertSession = session;
  return session;
}

export interface UsePredictionsRuntimeOptions {
  active?: boolean;
  publicOnly?: boolean;
  skipAlerts?: boolean;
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
  refreshSnapshot: (burnerIndex?: number, signal?: AbortSignal, options?: { force?: boolean }) => Promise<void>;
  refreshMarkets: () => Promise<void>;
}

/**
 * Coordinates the Predictions venue client, funding adapters, burner snapshots,
 * live WebSocket connection lifecycle, and lockscreen-redacted alerts for `/predictions*`.
 */
export function usePredictionsRuntime(options: UsePredictionsRuntimeOptions = {}): PredictionsRuntimeState {
  const active = options.active ?? true;
  const publicOnly = options.publicOnly ?? false;
  const skipAlerts = options.skipAlerts ?? false;
  const account = useAccount();
  const accountPublicKey = account.publicKey;

  const { snapshot, closeOnly, tradeAvailable, canOpenPredictions } = usePredictionsAvailability();
  const predictionsConfig = selectPredictionsConfig(snapshot);
  const venueId = predictionsConfig?.venue ?? 'hyperliquid-hip4';
  const apiUrl = predictionsConfig?.apiUrl ?? PREDICTIONS_DEFAULT_MAINNET_API_URL;
  const wsUrl = predictionsConfig?.wsBaseUrl ?? PREDICTIONS_DEFAULT_MAINNET_WS_URL;
  const venueNetwork = predictionsConfig?.isTestnet ? 'testnet' : 'mainnet';

  const pageActive = usePageActive() && active;
  const burners = usePredictionsStore(s => s.burners);
  const burnersLoaded = usePredictionsStore(s => s.loaded);
  const shouldListBurners = !publicOnly;
  const activeBurnerIndex = usePredictionsStore(s => s.activeBurnerIndex);
  const markets = usePredictionsStore(s => s.markets);
  const burnersKey = useMemo(() => burners.map(b => `${b.index}:${b.address.toLowerCase()}`).join(','), [burners]);

  const [entryRevision, setEntryRevision] = useState(0);
  const [committedEntry, setCommittedEntry] = useState<SharedVenueClientEntry | null>(null);
  const [, setMarketsStatusTick] = useState(0);
  const pollerTokenRef = useRef(Symbol('predictions-poller'));
  const holderToken = pollerTokenRef.current;
  const prevAccountRef = useRef(accountPublicKey);
  const [burnersListedAccount, setBurnersListedAccount] = useState<string | null>(() => accountPublicKey || null);
  const burnersReadyForAccount =
    Boolean(accountPublicKey) &&
    prevAccountRef.current === accountPublicKey &&
    (burnersListedAccount === accountPublicKey || burnersLoaded);
  const burnersReadyRef = useRef(burnersReadyForAccount);
  burnersReadyRef.current = burnersReadyForAccount;

  useEffect(() => {
    const onReset = () => setEntryRevision(rev => rev + 1);
    resetListeners.add(onReset);
    return () => {
      resetListeners.delete(onReset);
    };
  }, []);

  const canUseVenue = pageActive && (Boolean(accountPublicKey) || publicOnly) && (!publicOnly || canOpenPredictions);
  const venueKey = canUseVenue ? predictionsProviderKey(predictionsConfig) : null;
  const liveExistingEntry = useMemo(() => {
    if (!venueKey) return null;
    const existing = sharedVenueClients.get(venueKey);
    if (existing && !existing.disposed) {
      existing.handoffHolders.add(holderToken);
      return existing;
    }
    return null;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- entryRevision forces re-evaluation after resetOnLock
  }, [entryRevision, holderToken, venueKey]);

  useEffect(() => {
    return () => {
      liveExistingEntry?.handoffHolders.delete(holderToken);
    };
  }, [holderToken, liveExistingEntry]);

  const venueEntry =
    venueKey === null
      ? null
      : committedEntry && !committedEntry.disposed && committedEntry.key === venueKey
        ? committedEntry
        : liveExistingEntry;
  const venueClient = venueEntry?.client ?? null;

  useEffect(() => {
    if (!venueEntry || venueEntry.disposed) return undefined;
    const listener = () => setMarketsStatusTick(t => t + 1);
    venueEntry.marketsStatusListeners.add(listener);
    return () => {
      venueEntry.marketsStatusListeners.delete(listener);
    };
  }, [venueEntry]);

  const marketsLoading = venueEntry ? venueEntry.marketsLoading && markets.length === 0 : false;
  const marketsError = venueEntry ? venueEntry.marketsError : false;

  const fundingAdapters = useMemo(
    () => (venueClient ? buildDefaultPredictionsFundingAdapters({ venueClient }) : []),
    [venueClient]
  );

  useEffect(() => {
    if (!publicOnly && pageActive) {
      usePredictionsStore.getState().setCloseOnly(closeOnly);
    }
  }, [closeOnly, pageActive, publicOnly]);

  const refreshMarkets = useCallback(async () => {
    if (!venueEntry || venueEntry.disposed || (!accountPublicKey && !publicOnly)) return;
    const network = getEffectiveNetworkName();
    if (!isCurrentProvider(venueEntry.key, network)) return;
    if (venueEntry.marketsFetchInFlight) {
      return venueEntry.marketsFetchInFlight;
    }
    const run = (async () => {
      venueEntry.marketsError = false;
      venueEntry.marketsLoading = usePredictionsStore.getState().markets.length === 0;
      notifyMarketsStatus(venueEntry);
      try {
        const marketSnapshot = await venueEntry.client.fetchMarkets();
        if (venueEntry.disposed || !isCurrentProvider(venueEntry.key, network)) return;
        usePredictionsStore.getState().applyMarkets(marketSnapshot.outcomes, marketSnapshot.groups, apiUrl);
        venueEntry.marketsError = false;
      } catch {
        if (!venueEntry.disposed && isCurrentProvider(venueEntry.key, network)) {
          venueEntry.marketsError = usePredictionsStore.getState().markets.length === 0;
        }
      } finally {
        venueEntry.marketsFetchInFlight = null;
        if (!venueEntry.disposed) {
          venueEntry.marketsLoading = false;
        }
        notifyMarketsStatus(venueEntry);
      }
    })();
    venueEntry.marketsFetchInFlight = run;
    return run;
  }, [accountPublicKey, apiUrl, publicOnly, venueEntry]);

  const refreshSnapshot = useCallback(
    async (burnerIndex?: number, signal?: AbortSignal, options?: { force?: boolean }) => {
      if (!venueEntry || venueEntry.disposed || publicOnly || !accountPublicKey || signal?.aborted) return;
      const alertNetwork = getEffectiveNetworkName();
      const isCurrentScope = () => isCurrentWalletScope(accountPublicKey, venueEntry.key, alertNetwork);
      if (!isCurrentScope()) return;
      if (!burnersReadyRef.current && !options?.force) return;
      const store = usePredictionsStore.getState();
      const targetIndex = burnerIndex ?? store.activeBurnerIndex;
      const burner = store.burners.find(b => b.index === targetIndex);
      if (!burner) return;

      const flightKey = `${alertNetwork}:${accountPublicKey}:${targetIndex}:${burner.address.toLowerCase()}`;
      const existing = venueEntry.snapshotInFlight.get(flightKey);
      if (existing && (existing.controller.signal.aborted || options?.force)) {
        if (options?.force) {
          retirePredictionsFillOwner(existing.fillOwner);
          existing.controller.abort();
        }
        if (venueEntry.snapshotInFlight.get(flightKey) === existing) {
          venueEntry.snapshotInFlight.delete(flightKey);
        }
      }

      const waitWithSignal = async (entry: InFlightSnapshotEntry): Promise<void> => {
        if (signal?.aborted) return;
        const waiter = Symbol('snapshot-waiter');
        entry.waiters.add(waiter);
        let onAbort = () => {};
        const cleanupWaiter = () => {
          signal?.removeEventListener('abort', onAbort);
          if (entry.waiters.delete(waiter) && entry.waiters.size === 0) {
            if (venueEntry.snapshotInFlight.get(flightKey) === entry) {
              retirePredictionsFillOwner(entry.fillOwner);
              entry.controller.abort();
              venueEntry.snapshotInFlight.delete(flightKey);
            }
          }
        };
        try {
          if (!signal) {
            await entry.promise;
            return;
          }
          await new Promise<void>(resolve => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              resolve();
            };
            onAbort = () => {
              cleanupWaiter();
              done();
            };
            signal.addEventListener('abort', onAbort, { once: true });
            void entry.promise.then(done, done);
          });
        } finally {
          cleanupWaiter();
        }
      };

      const activeExisting = !options?.force ? venueEntry.snapshotInFlight.get(flightKey) : undefined;
      if (activeExisting && !activeExisting.controller.signal.aborted) {
        await waitWithSignal(activeExisting);
        return;
      }

      const sharedController = new AbortController();
      const gen = (venueEntry.snapshotGen.get(flightKey) ?? 0) + 1;
      venueEntry.snapshotGen.set(flightKey, gen);

      let entry!: InFlightSnapshotEntry;
      const runPromise = (async () => {
        try {
          const existingSnap = store.burnerSnapshots[burner.index];
          const prevSnapshot: PredictionBurnerAccountSnapshot | undefined =
            existingSnap && existingSnap.address.toLowerCase() === burner.address.toLowerCase()
              ? existingSnap
              : undefined;
          const result = await fetchPredictionBurnerAccountSnapshot(
            venueEntry.client,
            burner,
            store.markets,
            prevSnapshot,
            sharedController.signal
          );
          if (
            venueEntry.disposed ||
            sharedController.signal.aborted ||
            !result.ok ||
            venueEntry.snapshotGen.get(flightKey) !== gen
          ) {
            return;
          }

          const latestStore = usePredictionsStore.getState();
          const latestBurner = latestStore.burners.find(b => b.index === targetIndex);
          if (
            !isCurrentScope() ||
            latestStore.sessionEpoch !== store.sessionEpoch ||
            latestBurner?.address.toLowerCase() !== burner.address.toLowerCase()
          ) {
            return;
          }

          void venueEntry.client.reconcilePendingOrders?.(burner.address).catch(() => undefined);

          if (sharedController.signal.aborted) return;
          if (result.snapshot && result.snapshot !== prevSnapshot) {
            latestStore.applyBurnerSnapshot(result.snapshot);
          }
          if (sharedController.signal.aborted) return;
          if (Object.keys(result.settledOutcomes).length > 0) {
            latestStore.applySettledOutcomes(result.settledOutcomes);
          }

          if (!skipAlerts && result.snapshot?.activated) {
            const session = getOrCreateAlertSession(accountPublicKey, alertNetwork, venueEntry.key);
            const heldOutcomeIds = result.snapshot.holdings.map(h => h.outcomeId);
            if (heldOutcomeIds.length > 0 && Object.keys(result.settledOutcomes).length > 0) {
              session.monitor.evaluateSettlements(result.settledOutcomes, heldOutcomeIds);
            }
            const venueSettled = result.settledOutcomes;
            const settledHoldingSig = settlementSignature(result.snapshot.holdings, venueSettled);
            const scope = `${accountPublicKey}\n${burner.address.toLowerCase()}\n${venueEntry.key}`;
            const book = rewardsBook(session, scope);
            const fillOwner = Symbol('pred-fill');
            entry.fillOwner = fillOwner;
            const addrKey = burner.address.toLowerCase();
            let rewardsFills: PerpsUserFill[] = [];
            let basisFills: PerpsUserFill[] = [];
            let allowWrite = false;
            const ownsFlight = () => session.fillFlights.get(scope)?.token === fillOwner;
            const writable = () =>
              !venueEntry.disposed &&
              !sharedController.signal.aborted &&
              activeAlertSession === session &&
              venueEntry.snapshotGen.get(flightKey) === gen &&
              isCurrentScope() &&
              ownsFlight();
            if (!session.fillFlights.has(scope)) {
              session.fillFlights.set(scope, { token: fillOwner, gen });
              const alertStart = session.sinceByBurner.get(addrKey) ?? session.alertSinceMs;
              const rewardsStart = book.cursor?.timeMs ?? 0;
              try {
                const fills = await venueEntry.client.fetchUserFillsByTime(
                  burner.address,
                  Math.min(alertStart, rewardsStart),
                  undefined,
                  sharedController.signal
                );
                if (writable()) {
                  const alertFills = fills.filter(fill => fill.time >= alertStart);
                  if (alertFills.length > 0) {
                    const maxTime = alertFills.reduce((max, item) => Math.max(max, item.time), alertStart);
                    session.sinceByBurner.set(addrKey, maxTime + 1);
                    session.monitor.evaluateFills(alertFills);
                  }
                  rewardsFills = fills;
                  const missing = result.snapshot.holdings.filter(holding => {
                    if (!(Number(holding.shares) > 0)) return false;
                    const settled = venueSettlement(holding, venueSettled);
                    return settled !== undefined && needsBasisLookup(holding, settled);
                  });
                  if (missing.length > 0 && writable()) {
                    const end = Date.now();
                    const lookedUp = await venueEntry.client.fetchUserFillsByTime(
                      burner.address,
                      Math.max(0, end - SETTLEMENT_BASIS_LOOKBACK_MS),
                      end,
                      sharedController.signal
                    );
                    if (writable()) {
                      const wanted = new Set(missing.map(holding => `${holding.outcomeId}:${holding.side}`));
                      basisFills = lookedUp.filter(fill => {
                        const parsed = parseOutcomeCoin(fill.coin);
                        return parsed !== null && wanted.has(`${parsed.outcomeId}:${parsed.side}`);
                      });
                    }
                  }
                }
                allowWrite = writable();
              } catch {
                allowWrite = writable();
              } finally {
                if (session.fillFlights.get(scope)?.token === fillOwner) {
                  session.fillFlights.delete(scope);
                }
              }
            }
            if (allowWrite && result.snapshot) {
              const fresh = rewardsFills.filter(fill => !fillAlreadyAccepted(book.cursor, fill));
              let presented = dedupeFills([...book.pending, ...fresh]);
              if (presented.length > HYPERLIQUID_FILL_PAGE_LIMIT) {
                const retained = retainUnacceptedFills(book.pending, fresh);
                book.pending = retained.pending;
                if (retained.cursorFloor !== null) parkRewardsCursor(book, retained.cursorFloor);
                presented = book.pending;
              }
              const hasNewSettlement =
                settledHoldingSig.length > 0 &&
                (book.signatureLifecycle !== getRewardsLifecycleGeneration() || book.signature !== settledHoldingSig);
              if (presented.length > 0 || hasNewSettlement) {
                const acceptance = readRewardsIngest(
                  rewardsEngine.ingestPredictionsSnapshot({
                    accountId: accountPublicKey,
                    burnerAddress: burner.address,
                    fills: presented,
                    basisFills,
                    holdings: result.snapshot.holdings,
                    settledOutcomes: venueSettled,
                    isTestnet: predictionsConfig?.isTestnet !== false,
                    minOrderNotionalUsd: predictionsConfig?.minOrderNotionalUsd
                  })
                );
                if (!acceptance.accepted) {
                  const retained = retainUnacceptedFills(book.pending, presented);
                  book.pending = retained.pending;
                  if (retained.cursorFloor !== null) parkRewardsCursor(book, retained.cursorFloor);
                } else {
                  const acceptedKeys = new Set(acceptance.acceptedFillPairs.map(rewardsFillPairKey));
                  book.cursor = advanceRewardsReplayCursor(book.cursor, presented, acceptedKeys) ?? book.cursor;
                  book.pending = retainUnacceptedFills(
                    presented.filter(fill => !acceptedKeys.has(rewardsFillPairKey(fill))),
                    []
                  ).pending;
                  const sufficient =
                    acceptance.settlementCandidates.length > 0 &&
                    acceptance.settlementCandidates.every(candidate => candidate.sufficientEvidence);
                  if (sufficient && settledHoldingSig.length > 0) {
                    book.signature = settledHoldingSig;
                    book.signatureLifecycle = getRewardsLifecycleGeneration();
                  }
                }
              }
            }
          }
        } finally {
          if (venueEntry.snapshotInFlight.get(flightKey) === entry) {
            venueEntry.snapshotInFlight.delete(flightKey);
          }
        }
      })();

      entry = {
        controller: sharedController,
        waiters: new Set<symbol>(),
        promise: runPromise
      };
      venueEntry.snapshotInFlight.set(flightKey, entry);
      await waitWithSignal(entry);
    },
    [
      accountPublicKey,
      predictionsConfig?.isTestnet,
      predictionsConfig?.minOrderNotionalUsd,
      publicOnly,
      skipAlerts,
      venueEntry
    ]
  );

  // Hydrate persisted prefs scoped by account and network
  useEffect(() => {
    if (publicOnly || !pageActive || !accountPublicKey) return;
    void usePredictionsStore.getState().hydratePrefs({
      accountPublicKey,
      networkScope: snapshot.network ?? apiUrl
    });
  }, [accountPublicKey, apiUrl, entryRevision, pageActive, publicOnly, snapshot.network]);

  // Hydrate burner metadata cleanly, resetting prior account burners on account switch
  useEffect(() => {
    if (!shouldListBurners || !pageActive) return undefined;
    let cancelled = false;
    const store = usePredictionsStore.getState();
    const accountSwitched = prevAccountRef.current !== accountPublicKey;
    prevAccountRef.current = accountPublicKey;
    if (accountSwitched) {
      setBurnersListedAccount(null);
      usePredictionsStore.setState({
        loaded: false,
        burners: [],
        activeBurnerIndex: 0,
        burnerSnapshots: {},
        settledOutcomes: {},
        burnerLoadError: null
      });
    }
    if (!accountPublicKey) return undefined;

    const signer = buildWalletPredictionsSigner();
    void signer
      .predictionsListBurners(accountPublicKey)
      .then(list => {
        if (!cancelled) {
          store.hydrateBurners(list);
          setBurnersListedAccount(accountPublicKey);
        }
      })
      .catch(err => {
        if (!cancelled) {
          store.setBurnerLoadError(isMissingEvmKeyError(err) ? 'no-evm-key' : 'load-failed');
        }
      });

    return () => {
      cancelled = true;
    };
  }, [accountPublicKey, entryRevision, pageActive, shouldListBurners]);

  // Sync loading indicator if another stacked screen already populated markets
  useEffect(() => {
    if (venueEntry && !venueEntry.disposed && markets.length > 0 && venueEntry.marketsLoading) {
      venueEntry.marketsLoading = false;
      notifyMarketsStatus(venueEntry);
    }
  }, [markets.length, venueEntry]);

  // Commit-phase shared venue client allocation & WS lifecycle with same-commit parent/child handoff retention
  useEffect(() => {
    if (!venueKey) {
      setCommittedEntry(prev => (prev === null ? prev : null));
      return undefined;
    }
    let entry = sharedVenueClients.get(venueKey);
    if (!entry || entry.disposed) {
      entry = {
        key: venueKey,
        client: createPredictionVenueClient(venueId, {
          apiUrl,
          network: venueNetwork,
          wsUrl,
          signer: buildWalletPredictionsSigner(),
          onWsStatusChange: status => usePredictionsStore.getState().setWsStatus(status),
          onWsStaleChange: stale => usePredictionsStore.getState().setFeedStale(stale)
        }),
        activeLeases: new Set<symbol>(),
        handoffHolders: new Set<symbol>(),
        pollerAccountKey: null,
        pollerTimer: null,
        pollerCallbacks: new Map(),
        marketsLoading: usePredictionsStore.getState().markets.length === 0,
        marketsError: false,
        marketsFetchInFlight: null,
        marketsStatusListeners: new Set(),
        snapshotInFlight: new Map(),
        snapshotGen: new Map(),
        hydratedBurnersAccount: null,
        hydratedBurnersKey: null,
        disposed: false
      };
      sharedVenueClients.set(venueKey, entry);
    }
    const leasedEntry = entry;
    leasedEntry.handoffHolders.delete(holderToken);
    leasedEntry.activeLeases.add(holderToken);
    setCommittedEntry(prev => (prev === leasedEntry ? prev : leasedEntry));
    return () => {
      leasedEntry.handoffHolders.delete(holderToken);
      leasedEntry.activeLeases.delete(holderToken);
      if (leasedEntry.activeLeases.size === 0 && !leasedEntry.disposed) {
        if (leasedEntry.handoffHolders.size > 0) {
          queueMicrotask(() => {
            if (leasedEntry.activeLeases.size === 0 && !leasedEntry.disposed) {
              disposeSharedVenueEntry(leasedEntry);
            }
          });
        } else {
          disposeSharedVenueEntry(leasedEntry);
        }
      }
    };
  }, [apiUrl, entryRevision, holderToken, venueId, venueKey, venueNetwork, wsUrl]);

  // Single initial markets fetch + shared 15s poller while >= 1 active Predictions screen is visible
  useEffect(() => {
    if (!venueEntry || (!accountPublicKey && !publicOnly) || !pageActive || venueEntry.disposed) return undefined;
    const pollerToken = pollerTokenRef.current;
    const controller = new AbortController();
    const wasIdle = venueEntry.pollerCallbacks.size === 0;
    const wasPrivateIdle =
      !publicOnly && ![...venueEntry.pollerCallbacks.values()].some(callback => !callback.publicOnly);
    const needsInitialLoad =
      wasIdle ||
      venueEntry.pollerAccountKey !== accountPublicKey ||
      (usePredictionsStore.getState().markets.length === 0 && !venueEntry.marketsFetchInFlight);
    if (wasIdle && venueEntry.pollerAccountKey !== null && venueEntry.pollerAccountKey !== accountPublicKey) {
      try {
        venueEntry.client.getWsConnection().reset();
      } catch {
        // The replacement poller still needs to start if the old connection cannot reset.
      }
    }
    venueEntry.pollerAccountKey = accountPublicKey;
    venueEntry.pollerCallbacks.set(pollerToken, {
      publicOnly,
      run: () => {
        if (!publicOnly && accountPublicKey && burnersReadyRef.current) {
          void refreshSnapshot(usePredictionsStore.getState().activeBurnerIndex, controller.signal);
        }
        void refreshMarkets();
      }
    });
    if (needsInitialLoad) {
      void refreshMarkets();
    }
    if ((wasIdle || wasPrivateIdle) && !publicOnly && accountPublicKey && burnersReadyRef.current) {
      void refreshSnapshot(usePredictionsStore.getState().activeBurnerIndex, controller.signal);
    }
    if (venueEntry.pollerTimer === null) {
      venueEntry.pollerTimer = setInterval(() => {
        const callbacks = Array.from(venueEntry.pollerCallbacks.values());
        const latestPrivate = [...callbacks].reverse().find(c => !c.publicOnly);
        const latest = latestPrivate ?? callbacks[callbacks.length - 1];
        latest?.run();
      }, PREDICTIONS_POLL_INTERVAL_MS);
    }
    return () => {
      controller.abort();
      venueEntry.pollerCallbacks.delete(pollerToken);
      if (venueEntry.pollerCallbacks.size > 0) return;
      if (venueEntry.pollerTimer !== null) {
        clearInterval(venueEntry.pollerTimer);
        venueEntry.pollerTimer = null;
      }
      // The venue lease owns final socket disposal; retain the outgoing account for the next poller.
    };
  }, [accountPublicKey, pageActive, publicOnly, refreshMarkets, refreshSnapshot, venueEntry]);

  // Hydrate snapshots across listed burners once per (account, burnersKey) while active
  useEffect(() => {
    if (
      !venueEntry ||
      publicOnly ||
      !accountPublicKey ||
      !burnersReadyForAccount ||
      !burnersKey ||
      !pageActive ||
      venueEntry.disposed
    ) {
      return undefined;
    }
    if (venueEntry.hydratedBurnersAccount === accountPublicKey && venueEntry.hydratedBurnersKey === burnersKey) {
      return undefined;
    }
    venueEntry.hydratedBurnersAccount = accountPublicKey;
    venueEntry.hydratedBurnersKey = burnersKey;
    const controller = new AbortController();
    let completed = false;
    const indices = burnersKey.split(',').map(entry => Number(entry.split(':')[0]));
    void Promise.allSettled(indices.map(idx => refreshSnapshot(idx, controller.signal))).then(() => {
      if (!controller.signal.aborted) {
        completed = true;
      }
    });
    return () => {
      controller.abort();
      if (
        !completed &&
        venueEntry.hydratedBurnersAccount === accountPublicKey &&
        venueEntry.hydratedBurnersKey === burnersKey
      ) {
        venueEntry.hydratedBurnersAccount = null;
        venueEntry.hydratedBurnersKey = null;
      }
    };
  }, [accountPublicKey, burnersKey, burnersReadyForAccount, pageActive, publicOnly, refreshSnapshot, venueEntry]);

  // Fetch active burner snapshot immediately on switcher selection if missing while active
  useEffect(() => {
    if (
      publicOnly ||
      !venueEntry ||
      !accountPublicKey ||
      !burnersReadyForAccount ||
      !pageActive ||
      venueEntry.disposed
    ) {
      return undefined;
    }
    if (!usePredictionsStore.getState().burnerSnapshots[activeBurnerIndex]) {
      const controller = new AbortController();
      void refreshSnapshot(activeBurnerIndex, controller.signal);
      return () => {
        controller.abort();
      };
    }
    return undefined;
  }, [
    accountPublicKey,
    activeBurnerIndex,
    burnersReadyForAccount,
    pageActive,
    publicOnly,
    refreshSnapshot,
    venueEntry
  ]);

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
