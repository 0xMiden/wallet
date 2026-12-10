import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import {
  fetchFromStorage,
  inStorageTurn,
  onStorageChanged,
  putToStorage,
  registerStorageReread
} from 'lib/miden/front/storage';
import { normalizedFaucetId } from 'lib/miden/swap/faucet-ids';
import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { buildPredictionsPrefsStorageKey } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';
import { isRecord } from 'lib/update/guards';

import type { MarketKind, MarketLensId, WatchlistItem, WatchlistSnapshot } from './types';

export const MARKETS_WATCHLIST_STORAGE_KEY = 'markets_watchlist_v1';
export const MAX_RECENT_MARKET_SEARCHES = 5;

export function buildWatchlistStorageKey(accountPublicKey?: string | null, networkScope?: string | null): string {
  const acct = accountPublicKey?.trim().toLowerCase();
  if (!acct) return MARKETS_WATCHLIST_STORAGE_KEY;
  const net = networkScope?.trim().toLowerCase() || 'default';
  return `${MARKETS_WATCHLIST_STORAGE_KEY}:${acct}:${net}`;
}

export interface PersistedWatchlistData {
  version: 1;
  items: WatchlistItem[];
  recentSearches: string[];
  migratedPredictions?: boolean;
}

export function normalizeWatchlistId(kind: MarketKind, id: string): string {
  const trimmed = id.trim();
  if (!trimmed) return '';
  if (kind === 'spot') return normalizedFaucetId(trimmed);
  return trimmed;
}

export function makeWatchlistKey(kind: MarketKind, id: string): string {
  return `${kind}:${normalizeWatchlistId(kind, id)}`;
}

function sanitizeWatchlistSnapshot(raw: unknown): WatchlistSnapshot | undefined {
  if (!isRecord(raw) || typeof raw.title !== 'string' || !raw.title.trim()) return undefined;
  return {
    title: raw.title.trim(),
    ...(typeof raw.subtitle === 'string' && raw.subtitle.trim() ? { subtitle: raw.subtitle.trim() } : {}),
    ...(typeof raw.priceText === 'string' && raw.priceText.trim() ? { priceText: raw.priceText.trim() } : {}),
    ...(typeof raw.changePct === 'number' && Number.isFinite(raw.changePct) ? { changePct: raw.changePct } : {})
  };
}

function sanitizeWatchlistItem(raw: unknown): WatchlistItem | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = raw.kind;
  const id = raw.id;
  if (kind !== 'spot' && kind !== 'perps' && kind !== 'predictions') return undefined;
  if (typeof id !== 'string' || !id.trim()) return undefined;
  const normalizedId = normalizeWatchlistId(kind, id);
  const addedAt = typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? raw.addedAt : 0;
  const snapshot = sanitizeWatchlistSnapshot(raw.snapshot);
  return {
    key: makeWatchlistKey(kind, normalizedId),
    kind,
    id: normalizedId,
    addedAt,
    ...(snapshot ? { snapshot } : {})
  };
}

function parsePersistedWatchlist(raw: unknown): PersistedWatchlistData | undefined {
  if (!isRecord(raw)) return undefined;
  const items: WatchlistItem[] = [];
  const seen = new Set<string>();
  if (Array.isArray(raw.items)) {
    for (const entry of raw.items) {
      const item = sanitizeWatchlistItem(entry);
      if (item && !seen.has(item.key)) {
        seen.add(item.key);
        items.push(item);
      }
    }
  }
  const recentSearches: string[] = [];
  const seenQueries = new Set<string>();
  if (Array.isArray(raw.recentSearches)) {
    for (const entry of raw.recentSearches) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed || seenQueries.has(lower)) continue;
      seenQueries.add(lower);
      recentSearches.push(trimmed);
      if (recentSearches.length >= MAX_RECENT_MARKET_SEARCHES) break;
    }
  }
  return {
    version: 1,
    items,
    recentSearches,
    migratedPredictions: raw.migratedPredictions === true
  };
}

function extractLegacyPredictionWatchlist(raw: unknown): number[] {
  if (!isRecord(raw) || !Array.isArray(raw.watchlist)) return [];
  return raw.watchlist.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0);
}

export interface MarketsWatchlistState {
  hydrated: boolean;
  storageKey: string;
  items: WatchlistItem[];
  recentSearches: string[];
  activeLens: MarketLensId;
  routeLensOverride: { pathname: string; lens: MarketLensId } | null;
  setActiveLens: (lens: MarketLensId) => void;
  setRouteLensOverride: (override: { pathname: string; lens: MarketLensId } | null) => void;
  isWatchlisted: (kind: MarketKind, id: string) => boolean;
  toggleWatchlist: (kind: MarketKind, id: string, snapshot?: WatchlistSnapshot) => Promise<boolean>;
  removeMany: (kind: MarketKind, ids: readonly string[]) => Promise<void>;
  seedStarterWatchlist: (entries: ReadonlyArray<{ kind: MarketKind; id: string }>) => Promise<void>;
  updateSnapshots: (snapshots: Readonly<Record<string, WatchlistSnapshot>>) => Promise<void>;
  addRecentSearch: (query: string) => Promise<void>;
  clearRecentSearches: () => Promise<void>;
  hydrate: (scope?: { accountPublicKey?: string | null; networkScope?: string | null }) => Promise<void>;
  resetOnLock: () => void;
  resetPrefs: () => void;
}

let lastWatchlistScope: { accountPublicKey?: string | null; networkScope?: string | null } | undefined;
let unsubScopedWatchlistStorage: (() => void) | null = null;
let subscribedStorageKey: string | null = null;
let hydrateEpoch = 0;
let writeEpoch = 0;
let itemsMutationSeq = 0;
let searchMutationSeq = 0;
let itemsDirty = false;
let searchesDirty = false;
let inFlightHydrate: { storageKey: string; epoch: number; promise: Promise<void> } | null = null;

function resetWatchlistScope(): void {
  hydrateEpoch += 1;
  writeEpoch += 1;
  itemsDirty = false;
  searchesDirty = false;
  inFlightHydrate = null;
  lastWatchlistScope = undefined;
  if (unsubScopedWatchlistStorage) {
    unsubScopedWatchlistStorage();
    unsubScopedWatchlistStorage = null;
  }
  subscribedStorageKey = null;
}

async function rereadWatchlistFromStorage(): Promise<void> {
  if (lastWatchlistScope === undefined || isWalletScopeDisallowed(getWalletScopeSnapshot())) {
    return;
  }
  hydrateEpoch += 1;
  inFlightHydrate = null;
  useMarketsWatchlistStore.setState({ hydrated: false });
  await useMarketsWatchlistStore.getState().hydrate(lastWatchlistScope);
}

function ensureWatchlistStorageListener(storageKey: string): void {
  if (typeof registerStorageReread === 'function') {
    registerStorageReread(rereadWatchlistFromStorage);
  }
  if (subscribedStorageKey === storageKey) return;
  if (unsubScopedWatchlistStorage) {
    unsubScopedWatchlistStorage();
    unsubScopedWatchlistStorage = null;
  }
  subscribedStorageKey = storageKey;
  if (storageKey === MARKETS_WATCHLIST_STORAGE_KEY) return;
  if (typeof onStorageChanged !== 'function') return;
  unsubScopedWatchlistStorage = onStorageChanged<unknown>(storageKey, nextValue => {
    if (isWalletScopeDisallowed(getWalletScopeSnapshot())) return;
    if (useMarketsWatchlistStore.getState().storageKey !== storageKey) return;
    if (nextValue === undefined) {
      writeEpoch += 1;
      hydrateEpoch += 1;
      inFlightHydrate = null;
      itemsDirty = false;
      searchesDirty = false;
      itemsMutationSeq += 1;
      searchMutationSeq += 1;
      useMarketsWatchlistStore.setState({ items: [], recentSearches: [], hydrated: true });
      return;
    }
    const parsed = parsePersistedWatchlist(nextValue);
    if (!parsed) {
      if (!itemsDirty && !searchesDirty) {
        itemsMutationSeq += 1;
        searchMutationSeq += 1;
        useMarketsWatchlistStore.setState({ items: [], recentSearches: [], hydrated: true });
      }
      return;
    }
    const patch: Partial<MarketsWatchlistState> = { hydrated: true };
    if (!itemsDirty) {
      itemsMutationSeq += 1;
      patch.items = parsed.items;
    }
    if (!searchesDirty) {
      searchMutationSeq += 1;
      patch.recentSearches = parsed.recentSearches;
    }
    useMarketsWatchlistStore.setState(patch);
  });
}

async function persistSnapshot(
  storageKey: string,
  startHydrateEpoch: number,
  startWriteEpoch: number,
  options: { migratedPredictions?: boolean; touchItems?: boolean; touchSearches?: boolean } = {}
): Promise<void> {
  await inStorageTurn(storageKey, async () => {
    if (
      hydrateEpoch !== startHydrateEpoch ||
      writeEpoch !== startWriteEpoch ||
      useMarketsWatchlistStore.getState().storageKey !== storageKey ||
      isWalletScopeDisallowed(getWalletScopeSnapshot())
    ) {
      return;
    }
    const live = useMarketsWatchlistStore.getState();
    const capturedItemsSeq = itemsMutationSeq;
    const capturedSearchSeq = searchMutationSeq;
    try {
      await putToStorage(
        storageKey,
        toPersisted({ items: live.items, recentSearches: live.recentSearches }, options.migratedPredictions ?? true)
      );
    } finally {
      if (writeEpoch === startWriteEpoch && hydrateEpoch === startHydrateEpoch) {
        if (options.touchItems && itemsMutationSeq === capturedItemsSeq) {
          itemsDirty = false;
        }
        if (options.touchSearches && searchMutationSeq === capturedSearchSeq) {
          searchesDirty = false;
        }
      }
    }
  });
}

function toPersisted(
  state: Pick<MarketsWatchlistState, 'items' | 'recentSearches'>,
  migratedPredictions = true
): PersistedWatchlistData {
  return {
    version: 1,
    items: state.items,
    recentSearches: state.recentSearches,
    migratedPredictions
  };
}

interface WatchlistScope {
  accountPublicKey?: string | null;
  networkScope?: string | null;
}

interface WalletScopeSnapshot {
  hasWalletStore: boolean;
  status?: WalletStatus;
  accountPublicKey: string | null;
}

function getWalletScopeSnapshot(): WalletScopeSnapshot {
  if (typeof useWalletStore?.getState !== 'function') {
    return { hasWalletStore: false, accountPublicKey: null };
  }
  const state = useWalletStore.getState();
  return {
    hasWalletStore: true,
    status: state.status,
    accountPublicKey: state.currentAccount?.publicKey ?? null
  };
}

function isWalletScopeDisallowed(wallet: WalletScopeSnapshot): boolean {
  if (!wallet.hasWalletStore) return false;
  if (wallet.status === WalletStatus.Locked) return true;
  if (wallet.status === WalletStatus.Ready && !wallet.accountPublicKey) return true;
  if (wallet.accountPublicKey && wallet.status !== WalletStatus.Ready) return true;
  return false;
}

type SyncMutationResolution =
  | { status: 'rejected' }
  | { status: 'ready'; storageKey: string }
  | {
      status: 'needs_hydrate';
      storageKey: string;
      scope: WatchlistScope;
      startEpoch: number;
      expectedAccountKey: string | null;
      wasWalletReady: boolean;
    };

function resolveWatchlistStorageKey(scope?: WatchlistScope): string {
  const acct = scope?.accountPublicKey;
  const net = scope?.networkScope ?? (acct ? getEffectiveNetworkName() : undefined);
  return buildWatchlistStorageKey(acct, net);
}

function resolveMutationScopeSync(get: () => MarketsWatchlistState): SyncMutationResolution {
  const wallet = getWalletScopeSnapshot();
  if (isWalletScopeDisallowed(wallet)) {
    return { status: 'rejected' };
  }

  let targetScope = lastWatchlistScope;
  const isWalletReady =
    wallet.hasWalletStore && wallet.status === WalletStatus.Ready && Boolean(wallet.accountPublicKey);
  if (isWalletReady && wallet.accountPublicKey) {
    targetScope = {
      accountPublicKey: wallet.accountPublicKey,
      networkScope: getEffectiveNetworkName()
    };
  }

  const expectedStorageKey = targetScope ? resolveWatchlistStorageKey(targetScope) : get().storageKey;

  if (isWalletReady && expectedStorageKey === MARKETS_WATCHLIST_STORAGE_KEY) {
    return { status: 'rejected' };
  }

  if (targetScope && (!get().hydrated || get().storageKey !== expectedStorageKey)) {
    return {
      status: 'needs_hydrate',
      storageKey: expectedStorageKey,
      scope: targetScope,
      startEpoch: hydrateEpoch,
      expectedAccountKey: wallet.accountPublicKey,
      wasWalletReady: isWalletReady
    };
  }

  return { status: 'ready', storageKey: expectedStorageKey };
}

async function hydrateAndValidateMutationScope(
  get: () => MarketsWatchlistState,
  pending: Extract<SyncMutationResolution, { status: 'needs_hydrate' }>
): Promise<{ storageKey: string } | null> {
  await get().hydrate(pending.scope);
  if (hydrateEpoch !== pending.startEpoch || get().storageKey !== pending.storageKey || !get().hydrated) {
    return null;
  }
  const postWallet = getWalletScopeSnapshot();
  if (postWallet.hasWalletStore) {
    if (postWallet.status === WalletStatus.Locked) return null;
    if (postWallet.accountPublicKey && postWallet.status !== WalletStatus.Ready) return null;
    if (pending.wasWalletReady) {
      if (postWallet.status !== WalletStatus.Ready || !postWallet.accountPublicKey) return null;
      if (postWallet.accountPublicKey.trim().toLowerCase() !== pending.expectedAccountKey?.trim().toLowerCase()) {
        return null;
      }
    }
  }
  return { storageKey: pending.storageKey };
}

export const useMarketsWatchlistStore = create<MarketsWatchlistState>()(
  subscribeWithSelector((set, get) => ({
    hydrated: false,
    storageKey: MARKETS_WATCHLIST_STORAGE_KEY,
    items: [],
    recentSearches: [],
    activeLens: 'pulse',
    routeLensOverride: null,

    setActiveLens(activeLens) {
      set({ activeLens });
    },

    setRouteLensOverride(next) {
      const prev = get().routeLensOverride;
      if (prev?.pathname === next?.pathname && prev?.lens === next?.lens) return;
      set({ routeLensOverride: next });
    },

    isWatchlisted(kind, id) {
      const targetKey = makeWatchlistKey(kind, id);
      return get().items.some(item => item.key === targetKey);
    },

    async toggleWatchlist(kind, id, snapshot) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return false;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return false;
      const normalizedId = normalizeWatchlistId(kind, id);
      if (!normalizedId) return false;
      const sanitizedSnapshot = sanitizeWatchlistSnapshot(snapshot);
      const targetKey = makeWatchlistKey(kind, normalizedId);
      const current = get().items;
      const exists = current.some(item => item.key === targetKey);
      const nextItems = exists
        ? current.filter(item => item.key !== targetKey)
        : [
            {
              key: targetKey,
              kind,
              id: normalizedId,
              addedAt: Date.now(),
              ...(sanitizedSnapshot ? { snapshot: sanitizedSnapshot } : {})
            },
            ...current
          ];

      itemsDirty = true;
      itemsMutationSeq += 1;
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, { touchItems: true }).catch(
        () => undefined
      );
      return !exists;
    },

    async removeMany(kind, ids) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      const dropKeys = new Set(
        ids
          .map(id => normalizeWatchlistId(kind, id))
          .filter(Boolean)
          .map(id => makeWatchlistKey(kind, id))
      );
      if (dropKeys.size === 0) return;
      const nextItems = get().items.filter(item => !dropKeys.has(item.key));
      if (nextItems.length === get().items.length) return;
      itemsDirty = true;
      itemsMutationSeq += 1;
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, { touchItems: true }).catch(
        () => undefined
      );
    },

    async seedStarterWatchlist(entries) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      const current = get().items;
      const seen = new Set(current.map(item => item.key));
      const appended: WatchlistItem[] = [];
      const now = Date.now();
      for (const entry of entries) {
        const normalizedId = normalizeWatchlistId(entry.kind, entry.id);
        if (!normalizedId) continue;
        const key = makeWatchlistKey(entry.kind, normalizedId);
        if (seen.has(key)) continue;
        seen.add(key);
        appended.push({ key, kind: entry.kind, id: normalizedId, addedAt: now });
      }
      if (appended.length === 0) return;
      const nextItems = [...current, ...appended];
      itemsDirty = true;
      itemsMutationSeq += 1;
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, { touchItems: true }).catch(
        () => undefined
      );
    },

    async updateSnapshots(snapshots) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      let dirty = false;
      const nextItems = get().items.map(item => {
        const sanitized = sanitizeWatchlistSnapshot(snapshots[item.key]);
        if (!sanitized) return item;
        const prevSnap = item.snapshot;
        if (
          prevSnap &&
          prevSnap.title === sanitized.title &&
          prevSnap.subtitle === sanitized.subtitle &&
          prevSnap.priceText === sanitized.priceText &&
          Object.is(prevSnap.changePct, sanitized.changePct)
        ) {
          return item;
        }
        dirty = true;
        return {
          ...item,
          snapshot: sanitized
        };
      });
      if (!dirty) return;
      itemsDirty = true;
      itemsMutationSeq += 1;
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      set({ items: nextItems });
      await persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, { touchItems: true }).catch(
        () => undefined
      );
    },

    async addRecentSearch(query) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      const trimmed = query.trim();
      if (!trimmed) return;
      const nextSearches = [
        trimmed,
        ...get().recentSearches.filter(q => q.toLowerCase() !== trimmed.toLowerCase())
      ].slice(0, MAX_RECENT_MARKET_SEARCHES);
      searchesDirty = true;
      searchMutationSeq += 1;
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      set({ recentSearches: nextSearches });
      await persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, { touchSearches: true }).catch(
        () => undefined
      );
    },

    async clearRecentSearches() {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      if (get().recentSearches.length === 0) return;
      searchesDirty = true;
      searchMutationSeq += 1;
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      set({ recentSearches: [] });
      await persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, { touchSearches: true }).catch(
        () => undefined
      );
    },

    async hydrate(scope) {
      const initialWallet = getWalletScopeSnapshot();
      if (isWalletScopeDisallowed(initialWallet)) return;
      const effectiveScope: WatchlistScope = {
        accountPublicKey: scope?.accountPublicKey ?? lastWatchlistScope?.accountPublicKey,
        networkScope: scope?.networkScope ?? lastWatchlistScope?.networkScope
      };
      const acct = effectiveScope.accountPublicKey;
      const net = effectiveScope.networkScope ?? (acct ? getEffectiveNetworkName() : undefined);
      const nextStorageKey = resolveWatchlistStorageKey({ accountPublicKey: acct, networkScope: net });
      if (
        initialWallet.hasWalletStore &&
        initialWallet.status === WalletStatus.Ready &&
        nextStorageKey === MARKETS_WATCHLIST_STORAGE_KEY
      ) {
        return;
      }
      if (scope !== undefined) {
        lastWatchlistScope = scope;
      }
      if (get().hydrated && get().storageKey === nextStorageKey) return;
      if (inFlightHydrate && inFlightHydrate.storageKey === nextStorageKey && inFlightHydrate.epoch === hydrateEpoch) {
        return inFlightHydrate.promise;
      }

      const startEpoch = hydrateEpoch;
      const startWriteEpoch = writeEpoch;
      const startItemsSeq = itemsMutationSeq;
      const startSearchSeq = searchMutationSeq;
      const isAborted = () =>
        hydrateEpoch !== startEpoch ||
        get().storageKey !== nextStorageKey ||
        isWalletScopeDisallowed(getWalletScopeSnapshot());

      if (get().storageKey !== nextStorageKey) {
        set({
          storageKey: nextStorageKey,
          hydrated: false,
          items: [],
          recentSearches: []
        });
      }
      ensureWatchlistStorageListener(nextStorageKey);

      const runPromise = (async () => {
        const storedRaw = await fetchFromStorage<unknown>(nextStorageKey).catch(() => null);
        if (isAborted()) return;
        const parsed = parsePersistedWatchlist(storedRaw);
        let shouldPersistMigrated = !parsed?.migratedPredictions;

        let items = parsed?.items ?? [];
        const recentSearches = parsed?.recentSearches ?? [];

        if (!parsed?.migratedPredictions) {
          const predictionsLegacyKey = buildPredictionsPrefsStorageKey(acct, net ?? getEffectiveNetworkName());
          const legacyRaw = await fetchFromStorage<unknown>(predictionsLegacyKey).catch(() => null);
          if (isAborted()) return;
          const migratedIds = new Set<number>(extractLegacyPredictionWatchlist(legacyRaw));
          if (migratedIds.size > 0) {
            const existingKeys = new Set(items.map(i => i.key));
            const now = Date.now();
            const migrated: WatchlistItem[] = [];
            for (const outcomeId of migratedIds) {
              const id = String(outcomeId);
              const key = makeWatchlistKey('predictions', id);
              if (!existingKeys.has(key)) {
                existingKeys.add(key);
                migrated.push({ key, kind: 'predictions', id, addedAt: now });
              }
            }
            items = [...items, ...migrated];
            shouldPersistMigrated = true;
          }
        }

        if (isAborted()) return;
        const finalItems = itemsMutationSeq !== startItemsSeq ? get().items : items;
        const finalRecentSearches = searchMutationSeq !== startSearchSeq ? get().recentSearches : recentSearches;
        set({ items: finalItems, recentSearches: finalRecentSearches, hydrated: true });

        if (shouldPersistMigrated && (finalItems.length > 0 || finalRecentSearches.length > 0 || parsed)) {
          await persistSnapshot(nextStorageKey, startEpoch, startWriteEpoch, { migratedPredictions: true }).catch(
            () => undefined
          );
        }
      })().finally(() => {
        if (inFlightHydrate?.promise === runPromise) {
          inFlightHydrate = null;
        }
      });

      inFlightHydrate = { storageKey: nextStorageKey, epoch: startEpoch, promise: runPromise };
      return runPromise;
    },

    resetOnLock() {
      resetWatchlistScope();
      set({
        hydrated: false,
        storageKey: MARKETS_WATCHLIST_STORAGE_KEY,
        items: [],
        recentSearches: [],
        activeLens: 'pulse',
        routeLensOverride: null
      });
    },

    resetPrefs() {
      resetWatchlistScope();
      set({
        hydrated: false,
        storageKey: MARKETS_WATCHLIST_STORAGE_KEY,
        items: [],
        recentSearches: [],
        activeLens: 'pulse',
        routeLensOverride: null
      });
    }
  }))
);

if (typeof useWalletStore?.subscribe === 'function') {
  useWalletStore.subscribe(
    state => state.status,
    status => {
      if (status !== WalletStatus.Ready) {
        useMarketsWatchlistStore.getState().resetOnLock();
      }
    }
  );
  useWalletStore.subscribe(
    state => state.currentAccount?.publicKey ?? null,
    () => {
      useMarketsWatchlistStore.getState().resetOnLock();
    }
  );
}

if (typeof onStorageCleared === 'function') {
  onStorageCleared(() => {
    useMarketsWatchlistStore.getState().resetPrefs();
  });
}

if (typeof subscribeEffectiveEndpoints === 'function') {
  subscribeEffectiveEndpoints(() => {
    useMarketsWatchlistStore.getState().resetOnLock();
  });
}
