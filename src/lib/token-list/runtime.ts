import isEqual from 'fast-deep-equal';

import { onStorageChanged, registerStorageReread, type StorageChangeSubscription } from 'lib/miden/front/storage';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { isExtension } from 'lib/platform';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { fetchBoundedJson, readTimestampedEntry } from 'lib/remote-json';

import { tokenListCacheKey } from './cache-key';
import { parseTokenList } from './parse';
import { bundledTokenList } from './snapshot';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1_024;

const tokenListUrl = (network: string) => `https://raw.githubusercontent.com/0xMiden/token-list/main/${network}.json`;
// Read the old cache only when the current cache is not valid.
const legacyCacheKey = (network: string) => `token_list_cache_v1:${network}`;

interface Dependencies {
  storage: () => StorageProvider;
  fetch: typeof fetch;
  now: () => number;
}

interface LoadedList {
  ids: Set<string> | null;
  logos: Map<string, string> | null;
  priceAssets: Map<string, string> | null;
  faucetsBySymbol: Map<string, string> | null;
  baskets: Map<string, string[]> | null;
  decimals: Map<string, number> | null;
  symbols: Map<string, string> | null;
}

const defaults = (): Dependencies => ({
  storage: getStorageProvider,
  fetch: (...args) => fetch(...args),
  now: Date.now
});
let deps = defaults();
// One read and parse per network per realm, shared by every row's hook until a refresh lands. It
// holds the ids as the list spells them: an encoding depends on the active network, which can change
// while a read is pending, so the hook normalizes at compare time.
const loaded = new Map<string, Promise<LoadedList>>();
// Read synchronously, so a row mounted after a list loaded draws it on its first render.
const settled = new Map<string, LoadedList>();
// Each app launch or popup realm checks each network once, unless a persisted cache is removed.
const attempted = new Set<string>();
const refreshing = new Map<string, Promise<void>>();
const hadPersistedCache = new Set<string>();
const storedEntries = new Map<string, unknown>();
const lastWritten = new Map<string, unknown>();
const generations = new Map<string, number>();
const subscriptions = new Map<string, StorageChangeSubscription>();
const skipNextClearedRemoval = new Set<string>();
const listeners = new Set<(network: string) => void>();
let rereadRegistered = false;

const generationOf = (network: string): number => generations.get(network) ?? 0;

function invalidateLoaded(network: string): void {
  loaded.delete(network);
  generations.set(network, generationOf(network) + 1);
}

function notifyListeners(network: string): void {
  listeners.forEach(listener => listener(network));
}

function markCacheRemoved(network: string): void {
  lastWritten.delete(network);
  storedEntries.delete(network);
  hadPersistedCache.delete(network);
  attempted.delete(network);
  invalidateLoaded(network);
  settled.delete(network);
}

function handleStorageChange(network: string, newValue: unknown): void {
  if (newValue === undefined) {
    if (skipNextClearedRemoval.delete(network)) return;
    if (!hadPersistedCache.has(network) && !loaded.has(network)) return;
    markCacheRemoved(network);
    notifyListeners(network);
    return;
  }
  skipNextClearedRemoval.delete(network);
  if (isEqual(newValue, lastWritten.get(network)) || isEqual(newValue, storedEntries.get(network))) return;
  lastWritten.delete(network);
  invalidateLoaded(network);
  const cached = readTimestampedEntry(newValue);
  const fromCache = cached ? parseTokenList(cached.body, network) : null;
  if (cached && fromCache) {
    storedEntries.set(network, newValue);
    hadPersistedCache.add(network);
    settled.set(network, fromCache);
  } else {
    storedEntries.delete(network);
    if (hadPersistedCache.delete(network)) attempted.delete(network);
    settled.delete(network);
  }
  notifyListeners(network);
}

function ensureRereadRegistered(): void {
  if (rereadRegistered || typeof registerStorageReread !== 'function') return;
  rereadRegistered = true;
  registerStorageReread(async () => {
    const networks = new Set<string>([
      ...loaded.keys(),
      ...settled.keys(),
      ...attempted,
      ...hadPersistedCache,
      ...subscriptions.keys()
    ]);
    await Promise.all(
      [...networks].map(async network => {
        subscriptions.get(network)?.();
        subscriptions.delete(network);
        invalidateLoaded(network);
        const previousHadPersisted = hadPersistedCache.has(network);
        const previousEntry = storedEntries.get(network);
        const list = await readList(network);
        const currentEntry = storedEntries.get(network);
        const removed = previousHadPersisted && !hadPersistedCache.has(network);
        const changed = removed || !isEqual(previousEntry, currentEntry);
        if (removed) {
          settled.delete(network);
          lastWritten.delete(network);
          attempted.delete(network);
          if (!isExtension()) skipNextClearedRemoval.add(network);
        } else if (changed) {
          skipNextClearedRemoval.delete(network);
          settled.set(network, list);
        } else {
          skipNextClearedRemoval.delete(network);
        }
        if (changed) notifyListeners(network);
      })
    );
  });
}

function ensureSubscribed(network: string): Promise<boolean> | undefined {
  ensureRereadRegistered();
  const existing = subscriptions.get(network);
  if (existing) return existing.attached;
  if (typeof onStorageChanged !== 'function') return undefined;
  const subscription = onStorageChanged<unknown>(tokenListCacheKey(network), newValue => {
    handleStorageChange(network, newValue);
  });
  if (typeof subscription !== 'function') return undefined;
  subscriptions.set(network, subscription);
  return subscription.attached;
}

/** Test-only: swap the storage, fetch and clock, and clear the loaded lists, refresh attempts and listeners. */
export function _resetTokenListForTest(
  overrides: { storage?: StorageProvider; fetch?: typeof fetch; now?: () => number } = {}
): void {
  const base = defaults();
  const { storage } = overrides;
  deps = {
    storage: storage ? () => storage : base.storage,
    fetch: overrides.fetch ?? base.fetch,
    now: overrides.now ?? base.now
  };
  subscriptions.forEach(unsubscribe => unsubscribe());
  subscriptions.clear();
  loaded.clear();
  settled.clear();
  attempted.clear();
  refreshing.clear();
  hadPersistedCache.clear();
  storedEntries.clear();
  lastWritten.clear();
  generations.clear();
  skipNextClearedRemoval.clear();
  listeners.clear();
}

export function onTokenListUpdated(listener: (network: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function fallbackList(network: string, legacyValue: unknown): LoadedList {
  const legacy = readTimestampedEntry(legacyValue);
  const fromLegacy = legacy ? parseTokenList(legacy.body, network) : null;
  if (fromLegacy) return fromLegacy;
  const bundled = parseTokenList(bundledTokenList(network), network);
  return {
    ids: bundled?.ids ?? null,
    logos: bundled?.logos ?? null,
    priceAssets: bundled?.priceAssets ?? null,
    faucetsBySymbol: bundled?.faucetsBySymbol ?? null,
    baskets: bundled?.baskets ?? null,
    decimals: bundled?.decimals ?? null,
    symbols: bundled?.symbols ?? null
  };
}

async function readList(network: string): Promise<LoadedList> {
  const attached = ensureSubscribed(network);
  if (attached) await attached;
  const startedGeneration = generationOf(network);
  let stored: Record<string, unknown> = {};
  let readFailed = false;
  try {
    stored = await deps.storage().get([tokenListCacheKey(network), legacyCacheKey(network)]);
  } catch {
    readFailed = true;
    // Unreadable storage reads as empty, so the snapshot stands in.
  }
  const rawEntry = stored[tokenListCacheKey(network)];
  const cached = readTimestampedEntry(rawEntry);
  const fromCache = cached ? parseTokenList(cached.body, network) : null;
  if (cached && fromCache) {
    if (generationOf(network) === startedGeneration) {
      storedEntries.set(network, rawEntry);
      hadPersistedCache.add(network);
    }
    return fromCache;
  }
  if (!readFailed && generationOf(network) === startedGeneration) {
    storedEntries.delete(network);
    if (hadPersistedCache.delete(network)) {
      attempted.delete(network);
    }
  }
  return fallbackList(network, stored[legacyCacheKey(network)]);
}

/** Fetches the list and stores it once it validates; rejects when it is not whole, not valid or not stored. */
async function fetchAndStore(network: string): Promise<LoadedList> {
  const body = await fetchBoundedJson(
    (url, init) => deps.fetch(url, { ...init, cache: 'no-cache' }),
    tokenListUrl(network),
    { maxBytes: MAX_BYTES, timeoutMs: REQUEST_TIMEOUT_MS }
  );
  // Validate the full document before replacing the persistent cache.
  const parsed = parseTokenList(body, network);
  if (parsed === null) throw new Error('the token list does not parse');
  const entry = { fetchedAt: deps.now(), body };
  lastWritten.set(network, entry);
  try {
    await deps.storage().set({ [tokenListCacheKey(network)]: entry });
  } catch (error) {
    if (lastWritten.get(network) === entry) lastWritten.delete(network);
    throw error;
  }
  storedEntries.set(network, entry);
  hadPersistedCache.add(network);
  skipNextClearedRemoval.delete(network);
  try {
    await deps.storage().remove([legacyCacheKey(network)]);
  } catch {
    // Left behind, it is never read: readList reaches it only when no v2 entry parses.
  }
  return parsed;
}

async function refresh(network: string): Promise<void> {
  let parsed: LoadedList;
  try {
    parsed = await fetchAndStore(network);
  } catch (error) {
    console.warn(`[token-list] refresh failed for ${network}:`, error);
    return;
  }
  // Forgotten before the notice, so the loads it sets off read what was just stored.
  invalidateLoaded(network);
  settled.set(network, parsed);
  notifyListeners(network);
}

function startRefresh(network: string): void {
  if (attempted.has(network) || refreshing.has(network)) return;
  attempted.add(network);
  const run = refresh(network).finally(() => {
    if (refreshing.get(network) === run) refreshing.delete(network);
  });
  refreshing.set(network, run);
  run.catch(() => undefined);
}

function readListOnce(network: string): Promise<LoadedList> {
  let pending = loaded.get(network);
  if (!pending) {
    pending = readList(network);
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
  for (;;) {
    const startedGeneration = generationOf(network);
    const list = await readListOnce(network);
    if (generationOf(network) === startedGeneration) {
      settled.set(network, list);
      // The attempt guard prevents more requests until the next launch or persisted cache removal.
      startRefresh(network);
      return list;
    }
  }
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

/** The price asset for each faucet in the verified list. Symbols keep their full prefix. */
export async function loadTokenPriceAssets(network: string): Promise<Map<string, string> | null> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return (await load(network)).priceAssets;
}

/** The faucet id the verified list gives each symbol on `network` (`TokenList.faucetsBySymbol`), as the list spells it. */
export async function loadTokenFaucetsBySymbol(network: string): Promise<Map<string, string> | null> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return null;
  return (await load(network)).faucetsBySymbol;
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
