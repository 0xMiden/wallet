import { onStorageChanged, type StorageChangeSubscription } from 'lib/miden/front/storage';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { fetchBoundedJson, readTimestampedEntry } from 'lib/remote-json';
import { backoffDelay, isCheckDue } from 'lib/versioned-document';

import { parseTokenList } from './parse';
import { bundledTokenList } from './snapshot';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1_024;

const tokenListUrl = (network: string) => `https://raw.githubusercontent.com/0xMiden/token-list/main/${network}.json`;
const cacheKey = (network: string) => `token_list_cache_v2:${network}`;
// Read the old cache only when the current cache is not valid.
const legacyCacheKey = (network: string) => `token_list_cache_v1:${network}`;

type StorageChangeListener = (key: string, callback: () => void) => StorageChangeSubscription;

interface Dependencies {
  storage: () => StorageProvider;
  fetch: typeof fetch;
  now: () => number;
  onStorageChanged: StorageChangeListener;
}

interface LoadedList {
  ids: Set<string> | null;
  logos: Map<string, string> | null;
  priceAssets: Map<string, string> | null;
  faucetsBySymbol: Map<string, string> | null;
  baskets: Map<string, string[]> | null;
  declaredBasketIds: Set<string> | null;
  decimals: Map<string, number> | null;
  symbols: Map<string, string> | null;
}

const defaults = (): Dependencies => ({
  storage: getStorageProvider,
  fetch: (...args) => fetch(...args),
  now: Date.now,
  onStorageChanged
});
let deps = defaults();
// One read and parse per network per realm, shared by every row's hook until a refresh lands. It
// holds the ids as the list spells them: an encoding depends on the active network, which can change
// while a read is pending, so the hook normalizes at compare time.
const loaded = new Map<string, Promise<LoadedList>>();
// Read synchronously, so a row mounted after a list loaded draws it on its first render.
const settled = new Map<string, LoadedList>();
// Each app launch or popup realm checks each network once.
const attempted = new Set<string>();
const refreshing = new Map<string, Promise<void>>();
// On-demand readiness backoff, kept separate from cold startup background fetches so one immediate retry remains.
const onDemandBackoff = new Map<string, { failures: number; failedAt: number }>();
const onDemandNetworks = new Set<string>();
const completedRefreshes = new Map<string, number>();
const listeners = new Set<(network: string) => void>();
const storageSubscriptions = new Map<string, StorageChangeSubscription>();
const rereadVersions = new Map<string, number>();
let resetGeneration = 0;

/** Test-only: swap the storage, fetch, clock, and change hook, and clear loaded lists, attempts and listeners. */
export function _resetTokenListForTest(
  overrides: {
    storage?: StorageProvider;
    fetch?: typeof fetch;
    now?: () => number;
    onStorageChanged?: StorageChangeListener;
  } = {}
): void {
  const base = defaults();
  const { storage } = overrides;
  resetGeneration += 1;
  storageSubscriptions.forEach(sub => sub());
  storageSubscriptions.clear();
  rereadVersions.clear();
  deps = {
    storage: storage ? () => storage : base.storage,
    fetch: overrides.fetch ?? base.fetch,
    now: overrides.now ?? base.now,
    onStorageChanged: overrides.onStorageChanged ?? base.onStorageChanged
  };
  loaded.clear();
  settled.clear();
  attempted.clear();
  refreshing.clear();
  onDemandBackoff.clear();
  onDemandNetworks.clear();
  completedRefreshes.clear();
  listeners.clear();
}

export function onTokenListUpdated(listener: (network: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

async function readList(network: string): Promise<LoadedList> {
  let stored: Record<string, unknown> = {};
  try {
    stored = await deps.storage().get([cacheKey(network), legacyCacheKey(network)]);
  } catch {
    // Unreadable storage reads as empty, so the snapshot stands in.
  }
  const cached = readTimestampedEntry(stored[cacheKey(network)]);
  const fromCache = cached ? parseTokenList(cached.body, network) : null;
  // Use only a cache entry that passes validation.
  if (cached && fromCache) return fromCache;
  const legacy = readTimestampedEntry(stored[legacyCacheKey(network)]);
  const fromLegacy = legacy ? parseTokenList(legacy.body, network) : null;
  if (fromLegacy) return fromLegacy;
  const bundled = parseTokenList(bundledTokenList(network), network);
  return {
    ids: bundled?.ids ?? null,
    logos: bundled?.logos ?? null,
    priceAssets: bundled?.priceAssets ?? null,
    faucetsBySymbol: bundled?.faucetsBySymbol ?? null,
    baskets: bundled?.baskets ?? null,
    declaredBasketIds: bundled?.declaredBasketIds ?? null,
    decimals: bundled?.decimals ?? null,
    symbols: bundled?.symbols ?? null
  };
}

/** Fetches the list and stores it once it validates; rejects when it is not whole, not valid or not stored. */
async function fetchAndStore(network: string): Promise<void> {
  const body = await fetchBoundedJson(
    (url, init) => deps.fetch(url, { ...init, cache: 'no-cache' }),
    tokenListUrl(network),
    { maxBytes: MAX_BYTES, timeoutMs: REQUEST_TIMEOUT_MS }
  );
  // Validate the full document before replacing the persistent cache.
  if (parseTokenList(body, network) === null) throw new Error('the token list does not parse');
  await deps.storage().set({ [cacheKey(network)]: { fetchedAt: deps.now(), body } });
  try {
    await deps.storage().remove([legacyCacheKey(network)]);
  } catch {
    // Left behind, it is never read: readList reaches it only when no v2 entry parses.
  }
}

async function refresh(network: string): Promise<void> {
  try {
    await fetchAndStore(network);
  } catch (error) {
    console.warn(`[token-list] refresh failed for ${network}:`, error);
    // Record on-demand backoff synchronously before runRefresh's finally clears refreshing.
    if (onDemandNetworks.delete(network)) {
      const previous = onDemandBackoff.get(network)?.failures ?? 0;
      onDemandBackoff.set(network, { failures: previous + 1, failedAt: deps.now() });
    }
    return;
  }
  onDemandNetworks.delete(network);
  completedRefreshes.set(network, (completedRefreshes.get(network) ?? 0) + 1);
  // Forgotten before the notice, so the loads it sets off read what was just stored.
  loaded.delete(network);
  onDemandBackoff.delete(network);
  listeners.forEach(listener => listener(network));
}

function runRefresh(network: string): Promise<void> {
  const inFlight = refreshing.get(network);
  if (inFlight) return inFlight;
  attempted.add(network);
  const pending = refresh(network).finally(() => {
    if (refreshing.get(network) === pending) refreshing.delete(network);
  });
  refreshing.set(network, pending);
  return pending;
}

function startRefresh(network: string): void {
  if (attempted.has(network)) return;
  void runRefresh(network).catch(() => undefined);
}

async function rereadFromStorage(network: string): Promise<void> {
  const generation = resetGeneration;
  const version = (rereadVersions.get(network) ?? 0) + 1;
  rereadVersions.set(network, version);
  let stored: Record<string, unknown> = {};
  try {
    stored = await deps.storage().get([cacheKey(network)]);
  } catch {
    return;
  }
  if (generation !== resetGeneration || rereadVersions.get(network) !== version) return;
  const cached = readTimestampedEntry(stored[cacheKey(network)]);
  const fromCache = cached ? parseTokenList(cached.body, network) : null;
  if (!cached || !fromCache) return;
  loaded.set(network, Promise.resolve(fromCache));
  settled.set(network, fromCache);
  onDemandBackoff.delete(network);
  listeners.forEach(listener => listener(network));
}

function ensureStorageSubscription(network: string): StorageChangeSubscription | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return undefined;
  const existing = storageSubscriptions.get(network);
  if (existing) return existing;
  if (typeof deps.onStorageChanged !== 'function') return undefined;
  const generation = resetGeneration;
  const sub = deps.onStorageChanged(cacheKey(network), () => {
    void rereadFromStorage(network);
  });
  storageSubscriptions.set(network, sub);
  if (sub.attached) {
    void sub.attached
      .catch(() => false)
      .then(attached => {
        if (!attached && resetGeneration === generation && storageSubscriptions.get(network) === sub) {
          sub();
          storageSubscriptions.delete(network);
        }
      });
  }
  return sub;
}

function readListOnce(network: string): Promise<LoadedList> {
  let pending = loaded.get(network);
  if (!pending) {
    const sub = ensureStorageSubscription(network);
    const attached = sub?.attached;
    pending = attached ? attached.catch(() => false).then(() => readList(network)) : readList(network);
    loaded.set(network, pending);
  }
  return pending;
}

/** Prepare the cached list without starting its network refresh. */
export function preloadTokenList(network: string): void {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return;
  const pending = readListOnce(network);
  void pending.catch(() => {
    if (loaded.get(network) === pending) loaded.delete(network);
  });
}

async function load(network: string): Promise<LoadedList> {
  const pending = readListOnce(network);
  const list = await pending;
  const previous = settled.get(network);
  // Never let an older pre-refresh read or a transient storage-error null fallback overwrite a valid settled list.
  if (loaded.get(network) !== pending) return previous ?? list;
  if (list.priceAssets !== null || !previous || previous.priceAssets === null) {
    settled.set(network, list);
  }
  // The attempt guard prevents more requests until the next launch.
  startRefresh(network);
  return settled.get(network) ?? list;
}

/**
 * Return cached ids, then bundled ids, or null when no list is available.
 * Start one background check per network per app launch. Localnet has no list.
 */
export async function loadVerifiedFaucetIds(network: string): Promise<Set<string> | null> {
  // Localnet faucet ids are minted per machine, so no published list can name them.
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return (await load(network)).ids;
}

/** The logos the verified list gives its tokens on `network`, read, cached and refreshed with the ids. */
export async function loadTokenLogos(network: string): Promise<Map<string, string> | null> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return (await load(network)).logos;
}

/** What `loadVerifiedFaucetIds` last resolved to for `network` in this realm, or `undefined` before any load settled. */
export function peekVerifiedFaucetIds(network: string): Set<string> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.ids;
}

/** What `loadTokenLogos` last resolved to for `network` in this realm, or `undefined` before any load settled. */
export function peekTokenLogos(network: string): Map<string, string> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.logos;
}

export type TokenPriceAssetsReadiness = 'ready' | 'none' | 'unavailable';

/** The price asset for each faucet in the verified list. Symbols keep their full prefix. */
export async function loadTokenPriceAssets(network: string): Promise<Map<string, string> | null> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return (await load(network)).priceAssets;
}

async function dropNullLoaded(network: string): Promise<void> {
  const existing = loaded.get(network);
  if (!existing) return;
  try {
    if ((await existing).priceAssets === null && loaded.get(network) === existing) loaded.delete(network);
  } catch {
    if (loaded.get(network) === existing) loaded.delete(network);
  }
}

/**
 * Load verified price assets for `network`, waiting on a network fetch when no cached or bundled list exists yet, so
 * callers can tell a localnet opt-out (`none`) apart from missing list data (`unavailable`).
 */
export async function ensureTokenPriceAssets(network: string): Promise<TokenPriceAssetsReadiness> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return 'none';
  const beforeRefresh = completedRefreshes.get(network) ?? 0;
  await dropNullLoaded(network);
  let priceAssets = (await load(network)).priceAssets;
  if (priceAssets !== null) {
    onDemandBackoff.delete(network);
    return 'ready';
  }
  if (!refreshing.get(network) && (completedRefreshes.get(network) ?? 0) !== beforeRefresh) {
    await dropNullLoaded(network);
    priceAssets = (await load(network)).priceAssets;
    if (priceAssets !== null) {
      onDemandBackoff.delete(network);
      return 'ready';
    }
  }
  let pending = refreshing.get(network);
  if (!pending) {
    const backoff = onDemandBackoff.get(network);
    if (backoff && !isCheckDue(backoff.failedAt, backoffDelay(backoff.failures), deps.now())) {
      return 'unavailable';
    }
    onDemandNetworks.add(network);
    pending = runRefresh(network);
  } else {
    onDemandNetworks.add(network);
  }
  await pending;
  await dropNullLoaded(network);
  priceAssets = (await load(network)).priceAssets;
  if (priceAssets !== null) {
    onDemandBackoff.delete(network);
    return 'ready';
  }
  return 'unavailable';
}

/** The faucet id the verified list gives each symbol on `network` (`TokenList.faucetsBySymbol`), as the list spells it. */
export async function loadTokenFaucetsBySymbol(network: string): Promise<Map<string, string> | null> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return (await load(network)).faucetsBySymbol;
}

export interface TokenPriceAllowlistSnapshot {
  priceAssets: Map<string, string> | null | undefined;
  declaredBasketIds: Set<string> | null | undefined;
}

/** Price assets and declared basket ids from a single settled list entry for `network`. */
export function peekTokenPriceAllowlistSnapshot(network: string): TokenPriceAllowlistSnapshot {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return { priceAssets: null, declaredBasketIds: null };
  const entry = settled.get(network);
  return { priceAssets: entry?.priceAssets, declaredBasketIds: entry?.declaredBasketIds };
}

/** The last loaded price assets, or undefined before the first load completes. */
export function peekTokenPriceAssets(network: string): Map<string, string> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.priceAssets;
}

/**
 * The constituents of each basket token in the last loaded list (`TokenList.baskets`), by faucet id as the list spells
 * it, or undefined before the first load completes. Loaded with the price assets.
 */
export function peekTokenBaskets(network: string): Map<string, string[]> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.baskets;
}

/**
 * Every faucet id declaring a non-nullish `basket` field in the last loaded list (`TokenList.declaredBasketIds`),
 * including entries omitted from `baskets`, or undefined before the first load completes.
 */
export function peekDeclaredBasketFaucetIds(network: string): Set<string> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.declaredBasketIds;
}

/** Each listed token's decimals (`TokenList.decimals`), by faucet id as the list spells it, or undefined before. */
export function peekTokenDecimals(network: string): Map<string, number> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.decimals;
}

/**
 * Each listed token's symbol (`TokenList.symbols`), by faucet id as the list spells it, or undefined before the first
 * load completes. Loaded with the price assets.
 */
export function peekTokenSymbols(network: string): Map<string, string> | null | undefined {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return settled.get(network)?.symbols;
}
