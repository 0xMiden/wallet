import {
  fetchFromStorage,
  onStorageChanged,
  putToStorage,
  type StorageChangeSubscription
} from 'lib/miden/front/storage';
import { setMidenNameDeployment } from 'lib/miden/name/deployment';
import {
  getEffectiveNetworkName,
  getEffectiveRpcUrl,
  subscribeEffectiveEndpoints
} from 'lib/miden-chain/effective-endpoints';
import { setDocumentGuardians } from 'lib/miden-chain/guardian-registry';
import type { BoundedJsonFailure } from 'lib/remote-json';
import { backoffDelay, foregroundThreshold, isCheckDue } from 'lib/versioned-document';

import {
  BRIDGE_FEATURES,
  type BridgeFeature,
  featureAvailability,
  geoFeatureGate,
  type UnavailableReason
} from './availability';
import { deriveBridgeConfig, type DerivedBridgeConfig, type DerivedChainConfig, type Probe } from './derive';
import { bridgeConfigDerivedKey, failedDerivation, parseStoredDerived } from './derived-snapshot';
import { getE2eOverrides } from './e2e-overrides';
import {
  retainedStartupRequestFailure,
  type FeatureEligibility,
  type GeoLookup,
  type StartupEligibilityDiagnostics,
  type StartupEligibilityReason
} from './geo';
import { lookupFeatureEligibility } from './geo-lookup';
import type { BridgeConfig } from './schema';
import {
  bridgeConfigCacheKey,
  fetchAndStoreBridgeConfig,
  hasPublishedBridgeConfig,
  readStoredBridgeConfig,
  type StoredBridgeConfig
} from './source';

/**
 * `status` is 'ready' once a derivation is in memory or a refresh has settled in this realm; a ready snapshot with a
 * config always has its derivation.
 */
export interface BridgeConfigSnapshot {
  network: string;
  status: 'loading' | 'ready';
  /** True once local storage hydration has finished for the active network. */
  hydrated?: boolean;
  config: BridgeConfig | null;
  /** Only ever the derivation of `config`. */
  derived: DerivedBridgeConfig | null;
  lastFetch: { at: number; ok: boolean; error?: string } | null;
  geo?: GeoLookup;
}

export const HEALTHY_POLL_MS = 3_600_000;
export const DEGRADED_VISIBLE_POLL_MS = 60_000;
export const DEGRADED_POLL_MS = 300_000;

// Only these clear without a new document (a deploy finishing, a service coming back), so only these keep the
// 5-minute cadence going in the background. Counting 'off' and 'not-configured' would keep devnet, a network whose
// document has not shipped, and any older build that meets a chain or protocol it does not support polling every 5
// minutes for good. A held control is another matter: see pollInterval.
const RECOVERABLE: ReadonlySet<UnavailableReason> = new Set<UnavailableReason>(['not-deployed', 'service-down']);

interface NetworkState {
  network: string;
  hydration: Promise<void> | null;
  hydrated: boolean;
  refreshing: Promise<boolean> | null;
  stored: StoredBridgeConfig | null;
  derived: DerivedBridgeConfig | null;
  // Newest raw document version whose name section this realm applied.
  publishedNameVersion: number | null;
  lastFetch: BridgeConfigSnapshot['lastFetch'];
  // A refresh has settled, so a missing document is an answer rather than a wait.
  attempted: boolean;
  // When the checks last ran, in this realm or in the one whose result was adopted.
  checkedAt: number;
  // Consecutive failed fetches.
  failures: number;
  // Consecutive failed on-demand readiness checks and when the last one settled (separate from cold startup fetches).
  onDemandFailures: number;
  onDemandFailedAt: number;
  lastFailedRefresh: Promise<boolean> | null;
  // The unavailable reason last logged per feature, so each change is logged once.
  logged: Partial<Record<BridgeFeature, string>>;
  subscriptions: StorageChangeSubscription[];
  snapshot: BridgeConfigSnapshot;
}

// One entry per network, so a switch never hands one network's document to another. Every wipe but Developer Settings'
// reset keeps each network's stored document and its derivation, so a wipe leaves the entries as they are; that reset
// takes them and its caller reloads, which drops the entries.
const states = new Map<string, NetworkState>();
const listeners = new Set<() => void>();
let holds = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let schedulerInstalled = false;
let startupGeo: GeoLookup | undefined;
let startupEligibility: Promise<GeoLookup> | undefined;
let stopStartupRecovery: (() => void) | undefined;

const BACKEND_ELIGIBILITY_TTL_MS = 5 * 60_000;
export interface PerpsBackendEligibilityResult {
  allowed: boolean;
  decision?: FeatureEligibility;
  reason?: string;
}

type RawBackendEligibilityResult = { ok: true; decision: FeatureEligibility } | { ok: false; reason: string };

const backendEligibilityCache = new Map<
  string,
  {
    version: number;
    fetchedAt: number;
    result: RawBackendEligibilityResult;
  }
>();
const backendEligibilityInFlight = new Map<
  string,
  { token: number; version: number | undefined; promise: Promise<RawBackendEligibilityResult> }
>();
let backendEligibilityRequestToken = 0;
const backendEligibilityLatestTokenByNetwork = new Map<string, number>();

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function stateFor(network: string): NetworkState {
  const known = states.get(network);
  if (known) return known;
  const state: NetworkState = {
    network,
    hydration: null,
    hydrated: false,
    refreshing: null,
    stored: null,
    derived: null,
    publishedNameVersion: null,
    lastFetch: null,
    attempted: false,
    checkedAt: 0,
    failures: 0,
    onDemandFailures: 0,
    onDemandFailedAt: 0,
    lastFailedRefresh: null,
    logged: {},
    subscriptions: [],
    snapshot: {
      network,
      status: 'loading',
      hydrated: false,
      config: null,
      derived: null,
      lastFetch: null,
      ...(startupGeo ? { geo: startupGeo } : {})
    }
  };
  states.set(network, state);
  return state;
}

// Users only ever see the generic copy, so the cause of a greyed-out feature is logged here, once per change.
function logUnavailable(state: NetworkState): void {
  if (state.snapshot.status === 'loading') return;
  const overrides = getE2eOverrides();
  for (const feature of BRIDGE_FEATURES) {
    const availability = featureAvailability(feature, state.snapshot, overrides);
    const reason = availability.state === 'unavailable' ? `${availability.reason}: ${availability.detail}` : undefined;
    if (reason === state.logged[feature]) continue;
    state.logged[feature] = reason;
    if (reason) console.warn(`[remote-config] ${feature} is unavailable on ${state.network} (${reason})`);
  }
}

// The newest raw document's name section, disabled or omitted included. A version below the one already applied
// leaves that section in place. Any other version is recorded and then applied, so the same version may reapply it.
function publishName(state: NetworkState, version: number, section: BridgeConfig['midenName']): void {
  if (state.publishedNameVersion !== null && version < state.publishedNameVersion) return;
  state.publishedNameVersion = version;
  setMidenNameDeployment(state.network, section);
}

function publish(state: NetworkState): void {
  state.snapshot = {
    network: state.network,
    status: state.derived !== null || state.attempted ? 'ready' : 'loading',
    hydrated: state.hydrated,
    config: state.stored?.config ?? null,
    derived: state.derived,
    lastFetch: state.lastFetch,
    ...(startupGeo ? { geo: startupGeo } : {})
  };
  // The Guardian operators follow the accepted document. With no document there is nothing to follow, so a list this
  // realm already took stays.
  if (state.stored) setDocumentGuardians(state.network, state.stored.config.guardians);
  // The name section follows the newest raw document. With no document, a name whose high-water is set stays.
  if (state.stored) publishName(state, state.stored.config.version, state.stored.config.midenName);
  logUnavailable(state);
  listeners.forEach(listener => listener());
  arm();
}

/** The network's snapshot: the same object until something changes, as useSyncExternalStore needs. */
export function getBridgeConfigSnapshot(network: string = getEffectiveNetworkName()): BridgeConfigSnapshot {
  return stateFor(network).snapshot;
}

export function subscribeBridgeConfig(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// The stored derivation of document `version`; one of another version, or one storage cannot return, reads as missing.
async function readDerived(network: string, version: number): Promise<DerivedBridgeConfig | null> {
  try {
    return parseStoredDerived(await fetchFromStorage<unknown>(bridgeConfigDerivedKey(network)), network, version);
  } catch (error) {
    console.warn(`[remote-config] could not read the derived snapshot for ${network}:`, error);
    return null;
  }
}

async function readPair(network: string): Promise<Pick<NetworkState, 'stored' | 'derived'>> {
  const stored = await readStoredBridgeConfig(network);
  return { stored, derived: stored ? await readDerived(network, stored.config.version) : null };
}

function forgetAll(): void {
  states.forEach(state => {
    state.subscriptions.forEach(unsubscribe => unsubscribe());
    setMidenNameDeployment(state.network, undefined);
  });
  states.clear();
  clearTimer();
  listeners.forEach(listener => listener());
}

function hydrate(state: NetworkState): Promise<void> {
  if (state.hydration) return state.hydration;
  const reread = () => void rehydrate(state);
  state.subscriptions = [
    onStorageChanged(bridgeConfigCacheKey(state.network), reread),
    onStorageChanged(bridgeConfigDerivedKey(state.network), reread)
  ];
  state.hydration = (async () => {
    // Attached before the read, so a commit another realm makes while it is out is heard.
    await Promise.all(state.subscriptions.map(subscription => subscription.attached));
    const { stored, derived } = await readPair(state.network);
    state.stored = stored;
    state.derived = derived;
    state.lastFetch = stored ? { at: stored.fetchedAt, ok: true } : null;
    state.checkedAt = stored ? Math.max(stored.fetchedAt, derived?.derivedAt ?? 0) : 0;
    state.hydrated = true;
    publish(state);
  })();
  return state.hydration;
}

// Another realm's commit. The name section follows the newest raw document before derivation arrives and the bridge
// snapshot still waits. Its document is taken only together with its own derivation, and only when it is newer
// than this realm's; a document whose derivation has not landed yet waits for it. Values this realm read for the same
// version are kept as a re-derivation here keeps them. A removal is ignored: the document is network configuration,
// not wallet data, and the copy in memory stays valid until a newer version replaces it.
async function rehydrate(state: NetworkState): Promise<void> {
  await state.hydration;
  const { stored, derived } = await readPair(state.network);
  if (stored) publishName(state, stored.config.version, stored.config.midenName);
  if (!stored || !derived) return;
  const current = state.stored;
  if (current && stored.config.version < current.config.version) return;
  if (
    current &&
    state.derived &&
    stored.config.version === current.config.version &&
    derived.derivedAt <= state.derived.derivedAt
  ) {
    return;
  }
  state.stored = stored;
  state.derived = keepValuesRead(derived, state.derived, sameSolver(stored.config, current?.config));
  state.failures = 0;
  state.lastFetch = { at: stored.fetchedAt, ok: true };
  state.checkedAt = Math.max(stored.fetchedAt, derived.derivedAt);
  publish(state);
}

const newer = (a: StoredBridgeConfig | null, b: StoredBridgeConfig | null) =>
  a && (!b || a.config.version >= b.config.version) ? a : b;

const sameSolver = (next: BridgeConfig, current: BridgeConfig | undefined) =>
  next.swap?.etaUrl !== undefined && next.swap.etaUrl === current?.swap?.etaUrl;

async function derive(
  config: BridgeConfig,
  midenRpcUrl: string
): Promise<{ derived: DerivedBridgeConfig; store: boolean }> {
  try {
    return { derived: await deriveBridgeConfig(config, { midenRpcUrl: () => midenRpcUrl }), store: true };
  } catch (error) {
    console.warn(`[remote-config] derivation failed for ${config.network}:`, error);
    // Kept to this realm: every other realm goes on with its own last derivation rather than this stand-in.
    return { derived: failedDerivation(config, errorMessage(error), Date.now()), store: false };
  }
}

const kept = <T>(next: Probe<T>, previous: Probe<T>): Probe<T> =>
  next.state === 'error' && previous.state === 'ok' ? previous : next;

// A read that failed says nothing new about a value of the same document, so a transient failure keeps the value
// last read on that chain (the native-ETH faucet that prices and matches bridged ETH, say). A confirmed absence still
// clears it, and liveness (allocator, indexer) always reports the latest read. A first read of a faucet still has no
// scale, so the deposit picker omits the token while a send keeps the id, and a same-version refresh keeps the last
// scaled read of that faucet id. Across a version only the swap registry is kept, and only while the new document
// names the same solver: it prices IETH and IBTC for the spending cap, and the solver, not the document, decides
// what it lists.
function keepValuesRead(
  next: DerivedBridgeConfig,
  previous: DerivedBridgeConfig | null,
  solverUnchanged: boolean
): DerivedBridgeConfig {
  if (!previous || previous.network !== next.network) return next;
  if (previous.version !== next.version) {
    return solverUnchanged && next.swap && previous.swap
      ? { ...next, swap: { pairs: kept(next.swap.pairs, previous.swap.pairs) } }
      : next;
  }
  const chains: Record<number, DerivedChainConfig> = {};
  for (const [id, chain] of Object.entries(next.chains)) {
    const before = previous.chains[Number(id)];
    chains[Number(id)] = before
      ? {
          agglayer: {
            rollupId: kept(chain.agglayer.rollupId, before.agglayer.rollupId),
            tokens: kept(chain.agglayer.tokens, before.agglayer.tokens),
            evmNetworkId: kept(chain.agglayer.evmNetworkId, before.agglayer.evmNetworkId),
            l1BridgeCode: kept(chain.agglayer.l1BridgeCode, before.agglayer.l1BridgeCode),
            depositTokens: kept(chain.agglayer.depositTokens, before.agglayer.depositTokens)
          },
          epoch: {
            tokens: Object.fromEntries(
              Object.entries(chain.epoch.tokens).map(([symbol, read]) => {
                const earlier = before.epoch.tokens[symbol];
                const keptRead = earlier ? kept(read, earlier) : read;
                // Same faucet id, newly unscaled: the last scaled read of that id still stands.
                if (
                  earlier &&
                  keptRead === read &&
                  read.state === 'ok' &&
                  read.value.midenFaucetId !== undefined &&
                  read.value.midenDecimals === undefined &&
                  earlier.state === 'ok' &&
                  earlier.value.midenFaucetId === read.value.midenFaucetId &&
                  earlier.value.midenSymbol !== undefined &&
                  earlier.value.midenDecimals !== undefined
                ) {
                  return [symbol, earlier];
                }
                return [symbol, keptRead];
              })
            )
          }
        }
      : chain;
  }
  return {
    ...next,
    chains,
    epoch: {
      ...next.epoch,
      market: kept(next.epoch.market, previous.epoch.market),
      midenUsdcFaucet: kept(next.epoch.midenUsdcFaucet, previous.epoch.midenUsdcFaucet),
      // The Earn vault catalogue too: a positions host that is down for one check must not empty the Earn screens.
      vaults: kept(next.epoch.vaults, previous.epoch.vaults)
    },
    // The swap registry too: a solver that is down for one check must not empty the token pickers.
    ...(next.swap && previous.swap ? { swap: { pairs: kept(next.swap.pairs, previous.swap.pairs) } } : {})
  };
}

async function refresh(state: NetworkState): Promise<boolean> {
  // The RPC of the network this refresh is for: a switch while the fetch is out must not point its reads elsewhere.
  const midenRpcUrl = getEffectiveRpcUrl();
  let fetched: StoredBridgeConfig | null = null;
  let lastFetch: NonNullable<BridgeConfigSnapshot['lastFetch']>;
  try {
    fetched = await fetchAndStoreBridgeConfig(state.network);
    lastFetch = { at: fetched.fetchedAt, ok: true };
  } catch (error) {
    // The last accepted document stays in use, a 404 included: a transient one from the CDN must not erase a live
    // config. Only the attempt is recorded.
    console.warn(`[remote-config] refresh failed for ${state.network}:`, error);
    lastFetch = { at: Date.now(), ok: false, error: errorMessage(error) };
  }
  // The checks re-run whether or not the fetch landed, against the newest document this network has accepted. Without a
  // fetch that is storage's as well as memory's: a refresh dropped across a switch, or another realm, may have stored
  // one memory never took.
  const target = fetched
    ? newer(fetched, state.stored)
    : newer(await readStoredBridgeConfig(state.network), state.stored);
  if (target && states.get(state.network) === state) {
    publishName(state, target.config.version, target.config.midenName);
  }
  const result = target ? await derive(target.config, midenRpcUrl) : null;
  // What another realm read for this version and stored counts as read here, so storing this run never loses it.
  const storedDerived = target && result ? await readDerived(state.network, target.config.version) : null;
  // Across a switch the captured RPC need not be this network's, so the derivation is dropped, not trusted. The
  // fetched document stays stored, and this network's next check derives it: from its own fetch, or read from storage
  // when that fetch fails.
  if (getEffectiveNetworkName() !== state.network) return false;
  // A newer document adopted from another realm while this ran stays; the run still counts as a check.
  const superseded = state.stored !== null && target !== null && state.stored.config.version > target.config.version;
  // storedDerived is the target's own version, so only the outer call can cross a version.
  const derived =
    result && target
      ? keepValuesRead(
          keepValuesRead(result.derived, storedDerived, true),
          state.derived,
          sameSolver(target.config, state.stored?.config)
        )
      : null;
  if (!superseded) {
    state.stored = target;
    state.derived = derived;
  }
  state.failures = fetched ? 0 : state.failures + 1;
  state.lastFetch = lastFetch;
  state.attempted = true;
  state.checkedAt = Date.now();
  publish(state);
  if (!superseded && result?.store) {
    void putToStorage(bridgeConfigDerivedKey(state.network), derived).catch(error =>
      console.warn(`[remote-config] could not store the derived snapshot for ${state.network}:`, error)
    );
  }
  return true;
}

function startRefresh(state: NetworkState): Promise<boolean> {
  if (!state.refreshing) {
    clearTimer();
    const pending: Promise<boolean> = refresh(state).finally(() => {
      if (state.refreshing === pending) {
        state.refreshing = null;
        arm();
      }
    });
    state.refreshing = pending;
  }
  return state.refreshing;
}

function unavailableReasons(snapshot: BridgeConfigSnapshot): UnavailableReason[] {
  const overrides = getE2eOverrides();
  const earnGate = geoFeatureGate('earn', snapshot.geo);
  const reasons = BRIDGE_FEATURES.flatMap(feature => {
    const availability = featureAvailability(feature, snapshot, overrides);
    if (availability.state !== 'unavailable' || availability.reason === 'pending') return [];
    // Eligibility has its own startup lookup and recovery, independent of document polling.
    const fromStartupDecision =
      feature === 'earnDeposit' && earnGate?.state === 'unavailable' && earnGate.reason === availability.reason;
    return fromStartupDecision ? [] : [availability.reason];
  });
  // Swap is not a switched feature, but a failed read of the solver's pairs clears the same way: the solver comes back.
  const swapDown: UnavailableReason[] = snapshot.derived?.swap?.pairs.state === 'error' ? ['service-down'] : [];
  // So does a failed read of the Earn vault catalogue. The Earn market comes from the same requests, but a stored
  // catalogue that does not read back fails the catalogue alone and leaves the market readable.
  const vaultsDown: UnavailableReason[] = snapshot.derived?.epoch.vaults.state === 'error' ? ['service-down'] : [];
  return [...reasons, ...swapDown, ...vaultsDown];
}

function pollInterval(state: NetworkState): number {
  if (state.failures > 0) return backoffDelay(state.failures);
  const reasons = unavailableReasons(state.snapshot);
  // A greyed-out control on an active page recovers within about a minute whatever greyed it, a switch turned on or
  // a value newly configured included. A hold left over once nothing is unavailable buys nothing.
  if (holds > 0 && reasons.length > 0) return DEGRADED_VISIBLE_POLL_MS;
  return reasons.some(reason => RECOVERABLE.has(reason)) ? DEGRADED_POLL_MS : HEALTHY_POLL_MS;
}

function isDue(state: NetworkState, threshold: number): boolean {
  if (state.refreshing) return false;
  // Nothing to show and nothing has failed yet: there is no age to wait out.
  if (state.failures === 0 && (!state.stored || !state.derived)) return true;
  return isCheckDue(state.checkedAt, threshold);
}

function clearTimer(): void {
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
}

function fire(): void {
  timer = undefined;
  void check('timer');
}

function settleUnconfigured(state: NetworkState): BridgeConfigSnapshot {
  if (!state.attempted) {
    state.attempted = true;
    publish(state);
  }
  return state.snapshot;
}

// One timer per realm, for the network current when it is set; none while the document is hidden.
function arm(): void {
  clearTimer();
  if (!schedulerInstalled || document.visibilityState === 'hidden') return;
  const state = states.get(getEffectiveNetworkName());
  if (!state?.hydration) {
    // The network changed and nothing has read the new one yet.
    timer = setTimeout(fire, 0);
    return;
  }
  if (!state.hydrated || state.refreshing) return;
  if (!hasPublishedBridgeConfig(state.network) && !state.stored && state.attempted) return;
  timer = setTimeout(fire, Math.max(0, state.checkedAt + pollInterval(state) - Date.now()));
}

async function check(kind: 'timer' | 'foreground'): Promise<void> {
  const state = await hydrateCurrent();
  if (document.visibilityState === 'hidden') return;
  if (!hasPublishedBridgeConfig(state.network) && !state.stored) {
    settleUnconfigured(state);
    return;
  }
  const interval = pollInterval(state);
  // On open and on a return to the foreground, a healthy copy counts as stale after 15 minutes, not 60.
  const threshold = kind === 'foreground' ? foregroundThreshold(interval) : interval;
  if (isDue(state, threshold)) await startRefresh(state);
  else arm();
}

function onVisibilityChange(): void {
  if (document.visibilityState === 'hidden') clearTimer();
  else void check('foreground');
}

// Pages, mobile and desktop poll while visible; a realm with no document (the service worker) never does.
function ensureScheduler(): void {
  if (schedulerInstalled || typeof document === 'undefined') return;
  schedulerInstalled = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
  void check('foreground');
}

async function hydrateNetwork(network: string): Promise<NetworkState> {
  for (;;) {
    const state = stateFor(network);
    await hydrate(state);
    // The network can change, and a test reset can forget the entry, while the read is out.
    if (states.get(network) === state) return state;
  }
}

async function hydrateCurrent(): Promise<NetworkState> {
  for (;;) {
    const state = await hydrateNetwork(getEffectiveNetworkName());
    if (state.network === getEffectiveNetworkName() && states.get(state.network) === state) return state;
  }
}

/**
 * Hydrates the stored document and its derivation for the effective network into memory, so every reader can take
 * them synchronously, and starts a refresh when due without awaiting it. Never waits for the network: with nothing
 * stored it starts the first fetch and resolves while still loading. Never rejects.
 */
export async function initBridgeConfig(): Promise<BridgeConfigSnapshot> {
  const state = await hydrateCurrent();
  if (!hasPublishedBridgeConfig(state.network) && !state.stored) return settleUnconfigured(state);
  // Every realm refreshes an hour-old copy on use; the service worker, which has no scheduler, depends on it.
  if (isDue(state, state.failures > 0 ? backoffDelay(state.failures) : HEALTHY_POLL_MS)) void startRefresh(state);
  ensureScheduler();
  return state.snapshot;
}

/** Wait for the first document when no document is stored. */
export async function ensureBridgeConfig(): Promise<BridgeConfigSnapshot> {
  for (;;) {
    const state = await hydrateCurrent();
    if (!hasPublishedBridgeConfig(state.network) && !state.stored) return settleUnconfigured(state);
    if (!state.stored) await startRefresh(state);
    if (getEffectiveNetworkName() !== state.network) continue;
    ensureScheduler();
    return state.snapshot;
  }
}

/**
 * Hydrate `network`'s stored bridge config and await a refresh when `isReady` reports missing or incomplete data.
 * Skips the network check on networks without a published config unless a document is already stored.
 */
export async function ensureBridgeConfigForNetwork(
  network: string,
  isReady: (snapshot: BridgeConfigSnapshot) => boolean
): Promise<BridgeConfigSnapshot> {
  const state = await hydrateNetwork(network);
  if (!hasPublishedBridgeConfig(network) && !state.stored) {
    return settleUnconfigured(state);
  }
  if (getEffectiveNetworkName() === network) {
    if (!isReady(state.snapshot)) {
      let pending = state.refreshing;
      if (!pending) {
        if (state.onDemandFailures > 0 && !isCheckDue(state.onDemandFailedAt, backoffDelay(state.onDemandFailures))) {
          return state.snapshot;
        }
        pending = startRefresh(state);
      }
      const completed = await pending;
      if (completed && getEffectiveNetworkName() === network && states.get(network) === state) {
        if (isReady(state.snapshot)) {
          state.onDemandFailures = 0;
          state.onDemandFailedAt = 0;
          state.lastFailedRefresh = null;
        } else if (state.lastFailedRefresh !== pending) {
          state.lastFailedRefresh = pending;
          state.onDemandFailures += 1;
          state.onDemandFailedAt = Date.now();
        }
      }
    } else {
      state.onDemandFailures = 0;
      state.onDemandFailedAt = 0;
      state.lastFailedRefresh = null;
      // Preserve initBridgeConfig's on-use staleness refresh for documentless realms (the service worker).
      if (isDue(state, state.failures > 0 ? backoffDelay(state.failures) : HEALTHY_POLL_MS)) {
        void startRefresh(state);
      }
    }
    ensureScheduler();
  }
  return state.snapshot;
}

/** Keep a valid decision for the page lifetime. A failed startup may recover once when connectivity returns. */
export function initFeatureEligibility(): Promise<GeoLookup> {
  if (startupEligibility) return startupEligibility;
  const startupNetwork = getEffectiveNetworkName();
  let canRecover = false;
  startupGeo = { state: 'loading' };

  const recover = () => {
    if (!navigator.onLine) return;
    const initial = startupEligibility;
    // A reconnect can arrive before startup finishes recording the failure.
    void initial?.then(failed => {
      if (startupEligibility !== initial || !canRecover || failed.state !== 'failed' || !navigator.onLine) return;
      stopStartupRecovery?.();
      if (getEffectiveNetworkName() !== startupNetwork) return;
      startupEligibility = recoverStartupEligibility(startupNetwork, failed);
    });
  };

  if (typeof window !== 'undefined') {
    const onVisible = () => {
      if (document.visibilityState === 'visible') recover();
    };
    window.addEventListener('online', recover);
    document.addEventListener('visibilitychange', onVisible);
    stopStartupRecovery = () => {
      window.removeEventListener('online', recover);
      document.removeEventListener('visibilitychange', onVisible);
      stopStartupRecovery = undefined;
    };
  }
  startupEligibility = (async (): Promise<GeoLookup> => {
    let geo: GeoLookup;
    const diagnostics: StartupEligibilityDiagnostics = {
      startupEligibilityStage: 'config_initialization',
      startupEligibilityReason: 'config_unavailable',
      startupEligibilityRetry: 'not_attempted'
    };
    const onFailure = (reason: StartupEligibilityReason, requestFailure?: BoundedJsonFailure) => {
      diagnostics.startupEligibilityReason = reason;
      canRecover =
        reason === 'request_failed' &&
        (requestFailure === 'transport_error' || requestFailure === 'timeout' || requestFailure === 'body_read_error');
      const startupEligibilityRequestFailure = retainedStartupRequestFailure(reason, requestFailure);
      if (startupEligibilityRequestFailure)
        diagnostics.startupEligibilityRequestFailure = startupEligibilityRequestFailure;
      else delete diagnostics.startupEligibilityRequestFailure;
    };
    try {
      const snapshot = await ensureBridgeConfig();
      let decision: FeatureEligibility | null = null;
      if (snapshot.config) {
        diagnostics.startupEligibilityStage = 'eligibility_lookup';
        diagnostics.startupEligibilityReason = 'unexpected';
        decision = await lookupFeatureEligibility(snapshot.network, snapshot.config.version, { onFailure });
      }
      if (!snapshot.config && snapshot.lastFetch?.ok === false) canRecover = true;
      if (!decision && snapshot.config) {
        const state = states.get(snapshot.network);
        if (state) {
          await startRefresh(state);
          const refreshed = state.snapshot;
          if (refreshed.config && refreshed.config.version > snapshot.config.version) {
            diagnostics.startupEligibilityStage = 'eligibility_retry';
            diagnostics.startupEligibilityReason = 'unexpected';
            diagnostics.startupEligibilityRetry = 'retry_failed';
            canRecover = false;
            decision = await lookupFeatureEligibility(refreshed.network, refreshed.config.version, { onFailure });
          } else if (refreshed.lastFetch?.ok === false) {
            diagnostics.startupEligibilityRetry = 'refresh_failed';
            if (!canRecover) {
              diagnostics.startupEligibilityStage = 'config_refresh';
              diagnostics.startupEligibilityReason = 'config_unavailable';
              delete diagnostics.startupEligibilityRequestFailure;
            }
          } else {
            diagnostics.startupEligibilityRetry = 'config_not_advanced';
          }
        }
      }
      if (snapshot.network !== startupNetwork) canRecover = false;
      geo = decision ? { state: 'ready', ...decision } : { state: 'failed', diagnostics: { ...diagnostics } };
    } catch {
      diagnostics.startupEligibilityReason =
        diagnostics.startupEligibilityStage === 'config_initialization' ? 'config_initialization_failed' : 'unexpected';
      delete diagnostics.startupEligibilityRequestFailure;
      geo = { state: 'failed', diagnostics: { ...diagnostics } };
    }
    if (geo.state === 'ready' || !canRecover) stopStartupRecovery?.();
    startupGeo = geo;
    states.forEach(state => publish(state));
    return geo;
  })();
  states.forEach(state => publish(state));
  return startupEligibility;
}

async function recoverStartupEligibility(
  network: string,
  failed: Extract<GeoLookup, { state: 'failed' }>
): Promise<GeoLookup> {
  let networkChanged = false;
  const stopWatchingNetwork = subscribeEffectiveEndpoints(() => {
    if (getEffectiveNetworkName() !== network) networkChanged = true;
  });
  const isCurrent = () => !networkChanged && getEffectiveNetworkName() === network && startupGeo === failed;

  try {
    const state = await hydrateCurrent();
    if (state.network !== network || !isCurrent()) return failed;
    const pendingRefresh = state.refreshing;
    const refreshed =
      pendingRefresh &&
      (await pendingRefresh.then(
        () => state.lastFetch?.ok,
        () => false
      ));
    if (!isCurrent()) return failed;
    if (!refreshed) await startRefresh(state).catch(() => undefined);

    const config = state.snapshot.config;
    if (!config || !isCurrent()) return failed;
    const decision = await lookupFeatureEligibility(network, config.version);
    if (!decision || !isCurrent()) return failed;

    const geo: GeoLookup = { state: 'ready', ...decision };
    startupGeo = geo;
    states.forEach(state => publish(state));
    return geo;
  } catch {
    return failed;
  } finally {
    stopWatchingNetwork();
  }
}

/** Test-only: fetches and re-derives now, awaited. */
export async function _refreshBridgeConfigForTest(): Promise<BridgeConfigSnapshot> {
  const state = await hydrateCurrent();
  await startRefresh(state);
  return stateFor(state.network).snapshot;
}

/** A page realm calls this after it changes the effective network: readers re-read, and the new network loads. */
export function followEffectiveNetwork(): void {
  listeners.forEach(listener => listener());
  void initBridgeConfig().then(arm);
}

/** A greyed-out control on an active page holds the 60 s cadence while it is held. */
export function holdFastPoll(): () => void {
  holds += 1;
  arm();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    arm();
  };
}

export function _resetBridgeConfigRuntimeForTest(): void {
  listeners.clear();
  forgetAll();
  holds = 0;
  if (schedulerInstalled) document.removeEventListener('visibilitychange', onVisibilityChange);
  schedulerInstalled = false;
  stopStartupRecovery?.();
  startupGeo = undefined;
  startupEligibility = undefined;
  backendEligibilityCache.clear();
  backendEligibilityInFlight.clear();
  backendEligibilityRequestToken = 0;
  backendEligibilityLatestTokenByNetwork.clear();
}

function projectBackendEligibility(
  raw: RawBackendEligibilityResult,
  feature: 'perps' | 'predictions'
): PerpsBackendEligibilityResult {
  if (!raw.ok) return { allowed: false, reason: raw.reason };
  const allowed = raw.decision.allowed.wallet === true && raw.decision.allowed[feature] === true;
  return {
    allowed,
    decision: raw.decision,
    ...(allowed ? {} : { reason: 'restricted' })
  };
}

async function resolveSharedBackendEligibility(
  options: { forceRefresh?: boolean } = {}
): Promise<RawBackendEligibilityResult> {
  const network = getEffectiveNetworkName();
  const currentVersion = states.get(network)?.snapshot.config?.version;
  const cached = backendEligibilityCache.get(network);
  const now = Date.now();
  if (
    !options.forceRefresh &&
    cached &&
    currentVersion !== undefined &&
    cached.version === currentVersion &&
    now - cached.fetchedAt < BACKEND_ELIGIBILITY_TTL_MS
  ) {
    return cached.result;
  }

  const existing = !options.forceRefresh ? backendEligibilityInFlight.get(network) : undefined;
  if (existing && existing.version === currentVersion) return existing.promise;

  const token = ++backendEligibilityRequestToken;
  backendEligibilityLatestTokenByNetwork.set(network, token);
  const updateInFlightVersion = (version: number) => {
    const entry = backendEligibilityInFlight.get(network);
    if (entry?.token === token) {
      entry.version = version;
    }
  };

  let run: Promise<RawBackendEligibilityResult> | undefined;
  run = (async (): Promise<RawBackendEligibilityResult> => {
    try {
      const snapshot = await ensureBridgeConfig();
      if (snapshot.network !== network) {
        return { ok: false, reason: 'network_mismatch' };
      }
      if (!snapshot.config) {
        return { ok: false, reason: 'config_unavailable' };
      }
      let activeVersion = snapshot.config.version;
      updateInFlightVersion(activeVersion);
      let failureReason: StartupEligibilityReason | undefined;
      let decision = await lookupFeatureEligibility(snapshot.network, activeVersion, {
        onFailure: reason => {
          failureReason = reason;
        }
      });
      if (!decision && failureReason === 'version_mismatch') {
        const state = states.get(snapshot.network);
        if (state) {
          await startRefresh(state);
          const refreshed = state.snapshot;
          if (refreshed.config && refreshed.config.version > activeVersion) {
            activeVersion = refreshed.config.version;
            updateInFlightVersion(activeVersion);
            failureReason = undefined;
            decision = await lookupFeatureEligibility(refreshed.network, activeVersion, {
              onFailure: reason => {
                failureReason = reason;
              }
            });
          }
        }
      }
      const latestVersion = states.get(network)?.snapshot.config?.version;
      if (latestVersion !== undefined && latestVersion > activeVersion) {
        activeVersion = latestVersion;
        updateInFlightVersion(activeVersion);
        failureReason = undefined;
        decision = await lookupFeatureEligibility(network, activeVersion, {
          onFailure: reason => {
            failureReason = reason;
          }
        });
      }
      if (!decision) {
        return { ok: false, reason: failureReason ?? 'eligibility_unavailable' };
      }
      const raw: RawBackendEligibilityResult = { ok: true, decision };
      if (
        token >= (backendEligibilityLatestTokenByNetwork.get(snapshot.network) ?? 0) &&
        getEffectiveNetworkName() === snapshot.network
      ) {
        backendEligibilityCache.set(snapshot.network, {
          version: activeVersion,
          fetchedAt: Date.now(),
          result: raw
        });
      }
      return raw;
    } catch {
      return { ok: false, reason: 'unexpected' };
    } finally {
      if (backendEligibilityInFlight.get(network)?.token === token) {
        backendEligibilityInFlight.delete(network);
      }
    }
  })();

  backendEligibilityInFlight.set(network, { token, version: currentVersion, promise: run });
  return run;
}

/**
 * Lazy fail-closed Service Worker eligibility check for Perps backend signing calls.
 * Shares the 5-minute cached feature decision per network + config version with Predictions.
 */
export async function ensurePerpsBackendEligibility(
  options: { forceRefresh?: boolean } = {}
): Promise<PerpsBackendEligibilityResult> {
  return projectBackendEligibility(await resolveSharedBackendEligibility(options), 'perps');
}

/**
 * Lazy fail-closed Service Worker eligibility check for Predictions backend signing calls.
 * Shares the 5-minute cached feature decision per network + config version with Perps.
 */
export async function ensurePredictionsBackendEligibility(
  options: { forceRefresh?: boolean } = {}
): Promise<PerpsBackendEligibilityResult> {
  return projectBackendEligibility(await resolveSharedBackendEligibility(options), 'predictions');
}
