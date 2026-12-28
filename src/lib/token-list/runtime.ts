import isEqual from 'fast-deep-equal';

import { onStorageChanged, registerStorageReread, type StorageChangeSubscription } from 'lib/miden/front/storage';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { hasExtensionRuntime, isExtension } from 'lib/platform';
import { getStorageProvider, type StorageProvider } from 'lib/platform/storage-adapter';
import { fetchBoundedJson, readTimestampedEntry } from 'lib/remote-json';
import { backoffDelay, isCheckDue } from 'lib/versioned-document';

import { tokenListCacheKey } from './cache-key';
import { parseTokenList } from './parse';
import { bundledTokenList } from './snapshot';

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1_024;
const MAX_ATTACH_RETRIES = 3;
const MAX_REREAD_RETRIES = 3;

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
  declaredBasketIds: Set<string> | null;
  decimals: Map<string, number> | null;
  symbols: Map<string, string> | null;
}

interface ReadResult {
  list: LoadedList;
  removed: boolean;
  changed: boolean;
  stale: boolean;
}

interface TrackedSubscription {
  unsubscribe: StorageChangeSubscription;
  attached: Promise<boolean> | undefined;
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
const loaded = new Map<string, Promise<ReadResult>>();
// Read synchronously, so a row mounted after a list loaded draws it on its first render.
const settled = new Map<string, LoadedList>();
// Each app launch or popup realm checks each network once, unless a persisted cache is removed.
const attempted = new Set<string>();
const refreshing = new Map<string, Promise<void>>();
// On-demand readiness backoff, kept separate from cold startup background fetches so one immediate retry remains.
const onDemandBackoff = new Map<string, { failures: number; failedAt: number }>();
const onDemandRuns = new WeakSet<Promise<void>>();
const completedRefreshes = new Map<string, number>();
const storedEntries = new Map<string, unknown>();
const lastWritten = new Map<string, unknown>();
const generations = new Map<string, number>();
const writeGenerations = new Map<string, number>();
const issuedReadSeq = new Map<string, number>();
const subscriptions = new Map<string, TrackedSubscription>();
const needsResubscribe = new Set<string>();
const needsReread = new Set<string>();
const attachFailures = new Map<string, number>();
const rereadFailures = new Map<string, number>();
const runningReads = new WeakSet<Promise<ReadResult>>();
const listeners = new Set<(network: string) => void>();
let nextReadSeq = 0;
let rereadRegistered = false;

const generationOf = (network: string): number => generations.get(network) ?? 0;
const writeGenerationOf = (network: string): number => writeGenerations.get(network) ?? 0;

function invalidateLoaded(network: string): void {
  loaded.delete(network);
  generations.set(network, generationOf(network) + 1);
}

function bumpWriteGeneration(network: string): void {
  writeGenerations.set(network, writeGenerationOf(network) + 1);
}

function notifyListeners(network: string): void {
  listeners.forEach(listener => listener(network));
}

function markCacheRemoved(network: string): void {
  lastWritten.delete(network);
  storedEntries.delete(network);
  attempted.delete(network);
  refreshing.delete(network);
  onDemandBackoff.delete(network);
  needsReread.delete(network);
  rereadFailures.delete(network);
  invalidateLoaded(network);
  bumpWriteGeneration(network);
  settled.delete(network);
}

function handleStorageChange(network: string, newValue: unknown): void {
  if (newValue === undefined) {
    if (!storedEntries.has(network) && !loaded.has(network) && !refreshing.has(network) && !attempted.has(network)) {
      return;
    }
    markCacheRemoved(network);
    notifyListeners(network);
    return;
  }
  if (isEqual(newValue, lastWritten.get(network))) {
    if (!isEqual(newValue, storedEntries.get(network))) {
      storedEntries.set(network, newValue);
      invalidateLoaded(network);
    }
    return;
  }
  if (isEqual(newValue, storedEntries.get(network))) return;
  lastWritten.delete(network);
  invalidateLoaded(network);
  bumpWriteGeneration(network);
  const cached = readTimestampedEntry(newValue);
  const fromCache = cached ? parseTokenList(cached.body, network) : null;
  if (cached && fromCache) {
    storedEntries.set(network, newValue);
    settled.set(network, fromCache);
    onDemandBackoff.delete(network);
  } else {
    const hadPersisted = storedEntries.delete(network);
    const hadRefreshing = refreshing.delete(network);
    if (hadPersisted || hadRefreshing) attempted.delete(network);
    onDemandBackoff.delete(network);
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
      ...storedEntries.keys(),
      ...subscriptions.keys()
    ]);
    await Promise.all(
      [...networks].map(async network => {
        invalidateLoaded(network);
        const startedGeneration = generationOf(network);
        const result = await readListOnce(network);
        if (result.stale || generationOf(network) !== startedGeneration) return;
        if (!result.removed && result.list.priceAssets !== null) onDemandBackoff.delete(network);
        if (result.changed) {
          if (!result.removed) settled.set(network, result.list);
          notifyListeners(network);
        }
      })
    );
  });
}

function ensureSubscribed(network: string): Promise<boolean> | undefined {
  ensureRereadRegistered();
  if (!isExtension() || !hasExtensionRuntime()) {
    needsResubscribe.delete(network);
    return undefined;
  }
  const existing = subscriptions.get(network);
  if (existing) return existing.attached;
  if ((attachFailures.get(network) ?? 0) >= MAX_ATTACH_RETRIES) {
    needsResubscribe.delete(network);
    return undefined;
  }
  if (typeof onStorageChanged !== 'function') return undefined;
  needsResubscribe.delete(network);
  const subscription = onStorageChanged<unknown>(tokenListCacheKey(network), newValue => {
    handleStorageChange(network, newValue);
  });
  if (typeof subscription !== 'function') return undefined;
  const entry: TrackedSubscription = { unsubscribe: subscription, attached: undefined };
  const handleAttachFailure = () => {
    if (subscriptions.get(network) !== entry) return;
    entry.unsubscribe();
    subscriptions.delete(network);
    if (!hasExtensionRuntime()) {
      needsResubscribe.delete(network);
      return;
    }
    const failures = (attachFailures.get(network) ?? 0) + 1;
    attachFailures.set(network, failures);
    if (failures < MAX_ATTACH_RETRIES) {
      needsResubscribe.add(network);
    } else {
      needsResubscribe.delete(network);
    }
  };
  if (subscription.attached) {
    entry.attached = subscription.attached.then(
      ok => {
        if (ok) {
          if (subscriptions.get(network) === entry) attachFailures.delete(network);
        } else {
          handleAttachFailure();
        }
        return ok;
      },
      () => {
        handleAttachFailure();
        return false;
      }
    );
  } else {
    attachFailures.delete(network);
  }
  subscriptions.set(network, entry);
  return entry.attached;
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
  subscriptions.forEach(entry => entry.unsubscribe());
  subscriptions.clear();
  loaded.clear();
  settled.clear();
  attempted.clear();
  refreshing.clear();
  onDemandBackoff.clear();
  completedRefreshes.clear();
  storedEntries.clear();
  lastWritten.clear();
  generations.clear();
  writeGenerations.clear();
  issuedReadSeq.clear();
  needsResubscribe.clear();
  needsReread.clear();
  attachFailures.clear();
  rereadFailures.clear();
  nextReadSeq = 0;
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
    declaredBasketIds: bundled?.declaredBasketIds ?? null,
    decimals: bundled?.decimals ?? null,
    symbols: bundled?.symbols ?? null
  };
}

async function readList(network: string): Promise<ReadResult> {
  const startedGeneration = generationOf(network);
  const readSeq = ++nextReadSeq;
  issuedReadSeq.set(network, readSeq);
  const wasUnsubscribed = hasExtensionRuntime() && needsResubscribe.has(network);
  const wasRereading = needsReread.has(network);
  if (wasUnsubscribed && (rereadFailures.get(network) ?? 0) < MAX_REREAD_RETRIES) {
    needsReread.add(network);
  }
  const attached = ensureSubscribed(network);
  if (attached) await attached;
  if (generationOf(network) !== startedGeneration || readSeq < (issuedReadSeq.get(network) ?? 0)) {
    return {
      list: settled.get(network) ?? fallbackList(network, undefined),
      removed: false,
      changed: false,
      stale: true
    };
  }
  let stored: Record<string, unknown> = {};
  let readFailed = false;
  try {
    stored = await deps.storage().get([tokenListCacheKey(network), legacyCacheKey(network)]);
  } catch {
    readFailed = true;
    // Unreadable storage reads as empty, so the snapshot stands in.
  }
  if (generationOf(network) !== startedGeneration || readSeq < (issuedReadSeq.get(network) ?? 0)) {
    return {
      list: settled.get(network) ?? fallbackList(network, stored[legacyCacheKey(network)]),
      removed: false,
      changed: false,
      stale: true
    };
  }
  if (readFailed) {
    if (wasUnsubscribed || (hasExtensionRuntime() && needsResubscribe.has(network)) || wasRereading) {
      const failures = (rereadFailures.get(network) ?? 0) + 1;
      rereadFailures.set(network, failures);
      if (failures < MAX_REREAD_RETRIES) {
        needsReread.add(network);
      } else {
        needsReread.delete(network);
      }
    }
    return {
      list: settled.get(network) ?? fallbackList(network, stored[legacyCacheKey(network)]),
      removed: false,
      changed: false,
      stale: false
    };
  }
  needsReread.delete(network);
  rereadFailures.delete(network);
  const previousEntry = storedEntries.get(network);
  const rawEntry = stored[tokenListCacheKey(network)];
  const cached = readTimestampedEntry(rawEntry);
  const fromCache = cached ? parseTokenList(cached.body, network) : null;
  if (cached && fromCache) {
    storedEntries.set(network, rawEntry);
    const changed = !isEqual(previousEntry, rawEntry);
    if (changed && !isEqual(rawEntry, lastWritten.get(network))) {
      lastWritten.delete(network);
      bumpWriteGeneration(network);
    }
    return { list: fromCache, removed: false, changed, stale: false };
  }
  const removed = storedEntries.delete(network);
  if (removed) {
    lastWritten.delete(network);
    refreshing.delete(network);
    attempted.delete(network);
    settled.delete(network);
    bumpWriteGeneration(network);
  }
  return {
    list: fallbackList(network, stored[legacyCacheKey(network)]),
    removed,
    changed: removed,
    stale: false
  };
}

/** Fetches the list and stores it once it validates; rejects when it is not whole, not valid or not stored. */
async function fetchAndStore(network: string, startedWriteGeneration: number): Promise<number | null> {
  const body = await fetchBoundedJson(
    (url, init) => deps.fetch(url, { ...init, cache: 'no-cache' }),
    tokenListUrl(network),
    { maxBytes: MAX_BYTES, timeoutMs: REQUEST_TIMEOUT_MS }
  );
  // Validate the full document before replacing the persistent cache.
  const parsed = parseTokenList(body, network);
  if (parsed === null) throw new Error('the token list does not parse');
  if (writeGenerationOf(network) !== startedWriteGeneration) return null;
  const entry = { fetchedAt: deps.now(), body };
  const previousStored = storedEntries.get(network);
  const previousSettled = settled.get(network);
  lastWritten.set(network, entry);
  try {
    await deps.storage().set({ [tokenListCacheKey(network)]: entry });
  } catch (error) {
    if (lastWritten.get(network) === entry) lastWritten.delete(network);
    if (
      writeGenerationOf(network) === startedWriteGeneration &&
      !isEqual(previousStored, entry) &&
      isEqual(storedEntries.get(network), entry)
    ) {
      if (previousStored === undefined) {
        storedEntries.delete(network);
        if (previousSettled) {
          settled.set(network, previousSettled);
        } else {
          settled.delete(network);
        }
      } else {
        storedEntries.set(network, previousStored);
        const prevCached = readTimestampedEntry(previousStored);
        const prevParsed = prevCached ? parseTokenList(prevCached.body, network) : null;
        if (prevParsed) {
          settled.set(network, prevParsed);
        } else {
          settled.delete(network);
        }
      }
      invalidateLoaded(network);
      notifyListeners(network);
    }
    throw error;
  }
  if (lastWritten.get(network) === entry) lastWritten.delete(network);
  if (writeGenerationOf(network) !== startedWriteGeneration) return null;
  storedEntries.set(network, entry);
  invalidateLoaded(network);
  bumpWriteGeneration(network);
  settled.set(network, parsed);
  const committedWriteGeneration = writeGenerationOf(network);
  try {
    await deps.storage().remove([legacyCacheKey(network)]);
  } catch {
    // Left behind, it is never read: readList reaches it only when no v2 entry parses.
  }
  return committedWriteGeneration;
}

async function refresh(
  network: string,
  startedWriteGeneration: number,
  clearRefreshing: () => void,
  isOnDemand: () => boolean
): Promise<void> {
  let committedWriteGeneration: number | null;
  try {
    committedWriteGeneration = await fetchAndStore(network, startedWriteGeneration);
  } catch (error) {
    if (writeGenerationOf(network) !== startedWriteGeneration) return;
    console.warn(`[token-list] refresh failed for ${network}:`, error);
    // Record on-demand backoff synchronously before runRefresh's finally clears refreshing.
    if (isOnDemand()) {
      const previous = onDemandBackoff.get(network)?.failures ?? 0;
      onDemandBackoff.set(network, { failures: previous + 1, failedAt: deps.now() });
    }
    return;
  }
  if (committedWriteGeneration === null || writeGenerationOf(network) !== committedWriteGeneration) return;
  completedRefreshes.set(network, (completedRefreshes.get(network) ?? 0) + 1);
  onDemandBackoff.delete(network);
  clearRefreshing();
  notifyListeners(network);
}

function runRefresh(network: string): Promise<void> {
  const inFlight = refreshing.get(network);
  if (inFlight) return inFlight;
  attempted.add(network);
  const startedWriteGeneration = writeGenerationOf(network);
  let run!: Promise<void>;
  const clearRefreshing = () => {
    if (refreshing.get(network) === run) refreshing.delete(network);
  };
  run = refresh(network, startedWriteGeneration, clearRefreshing, () => onDemandRuns.has(run)).finally(clearRefreshing);
  refreshing.set(network, run);
  return run;
}

function startRefresh(network: string): void {
  if (attempted.has(network) || refreshing.has(network)) return;
  void runRefresh(network).catch(() => undefined);
}

function readListOnce(network: string): Promise<ReadResult> {
  const existing = loaded.get(network);
  const isRetry = Boolean(
    existing &&
    isExtension() &&
    ((hasExtensionRuntime() && needsResubscribe.has(network)) ||
      (needsReread.has(network) && !runningReads.has(existing)))
  );
  if (existing && !isRetry) return existing;
  const startedGeneration = generationOf(network);
  const next = readList(network);
  loaded.set(network, next);
  runningReads.add(next);
  const clearRunning = () => {
    runningReads.delete(next);
  };
  next.then(result => {
    clearRunning();
    if (result.stale || generationOf(network) !== startedGeneration) return;
    if (!result.removed && (isRetry ? result.changed : !settled.has(network))) {
      settled.set(network, result.list);
    }
    if (isRetry && result.changed) {
      notifyListeners(network);
    }
  }, clearRunning);
  return next;
}

/** Prepare the cached list without starting its network refresh. */
export function preloadTokenList(network: string): Promise<void> {
  if (network === MIDEN_NETWORK_NAME.LOCALNET) return Promise.resolve();
  const pending = readListOnce(network);
  return pending.then(
    () => undefined,
    () => {
      if (loaded.get(network) === pending) loaded.delete(network);
    }
  );
}

async function load(network: string): Promise<LoadedList> {
  let startedGeneration = generationOf(network);
  let pending = readListOnce(network);
  for (;;) {
    const result = await pending;
    if (generationOf(network) !== startedGeneration) {
      startedGeneration = generationOf(network);
      pending = readListOnce(network);
      continue;
    }
    if (result.stale) {
      const current = loaded.get(network);
      if (!current || current === pending) return result.list;
      pending = current;
      continue;
    }
    settled.set(network, result.list);
    // The attempt guard prevents more requests until the next launch or persisted cache removal.
    startRefresh(network);
    return result.list;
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
    if ((await existing).list.priceAssets === null && loaded.get(network) === existing) invalidateLoaded(network);
  } catch {
    if (loaded.get(network) === existing) invalidateLoaded(network);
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
    pending = runRefresh(network);
    onDemandRuns.add(pending);
  } else {
    onDemandRuns.add(pending);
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
