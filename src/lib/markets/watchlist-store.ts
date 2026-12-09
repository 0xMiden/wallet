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
import { getEffectiveNetworkName } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { PREDICTIONS_PREFS_STORAGE_KEY } from 'lib/predictions/config';
import { buildPredictionsPrefsStorageKey, type PredictionsPersistedPrefs } from 'lib/predictions/store';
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

function buildLegacyWatchlistStorageKey(accountPublicKey?: string | null): string | null {
  const acct = accountPublicKey?.trim().toLowerCase();
  return acct ? `${MARKETS_WATCHLIST_STORAGE_KEY}:${acct}` : null;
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
  if (!isRecord(raw) || !Array.isArray((raw as Partial<PredictionsPersistedPrefs>).watchlist)) return [];
  return (raw as Partial<PredictionsPersistedPrefs>).watchlist!.filter(
    (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
  );
}

export interface MarketsWatchlistState {
  hydrated: boolean;
  storageKey: string;
  items: WatchlistItem[];
  recentSearches: string[];
  activeLens: MarketLensId;
  setActiveLens: (lens: MarketLensId) => void;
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
let itemsMutationSeq = 0;
let searchMutationSeq = 0;

function resetWatchlistScope(): void {
  hydrateEpoch += 1;
  lastWatchlistScope = undefined;
  if (unsubScopedWatchlistStorage) {
    unsubScopedWatchlistStorage();
    unsubScopedWatchlistStorage = null;
  }
  subscribedStorageKey = null;
}

async function rereadWatchlistFromStorage(): Promise<void> {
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
    if (useMarketsWatchlistStore.getState().storageKey !== storageKey) return;
    const parsed = parsePersistedWatchlist(nextValue);
    if (!parsed) {
      useMarketsWatchlistStore.setState({ items: [], recentSearches: [], hydrated: true });
      return;
    }
    useMarketsWatchlistStore.setState({
      items: parsed.items,
      recentSearches: parsed.recentSearches,
      hydrated: true
    });
  });
}

async function persistSnapshot(storageKey: string, data: PersistedWatchlistData): Promise<void> {
  await inStorageTurn(storageKey, async () => {
    await putToStorage(storageKey, data);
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

export const useMarketsWatchlistStore = create<MarketsWatchlistState>()(
  subscribeWithSelector((set, get) => ({
    hydrated: false,
    storageKey: MARKETS_WATCHLIST_STORAGE_KEY,
    items: [],
    recentSearches: [],
    activeLens: 'pulse',

    setActiveLens(activeLens) {
      set({ activeLens });
    },

    isWatchlisted(kind, id) {
      const targetKey = makeWatchlistKey(kind, id);
      return get().items.some(item => item.key === targetKey);
    },

    async toggleWatchlist(kind, id, snapshot) {
      if (!get().hydrated && lastWatchlistScope) {
        await get().hydrate(lastWatchlistScope);
      }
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

      itemsMutationSeq += 1;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot(
        get().storageKey,
        toPersisted({ items: nextItems, recentSearches: get().recentSearches })
      ).catch(() => undefined);
      return !exists;
    },

    async removeMany(kind, ids) {
      if (!get().hydrated && lastWatchlistScope) {
        await get().hydrate(lastWatchlistScope);
      }
      const dropKeys = new Set(
        ids
          .map(id => normalizeWatchlistId(kind, id))
          .filter(Boolean)
          .map(id => makeWatchlistKey(kind, id))
      );
      if (dropKeys.size === 0) return;
      const nextItems = get().items.filter(item => !dropKeys.has(item.key));
      if (nextItems.length === get().items.length) return;
      itemsMutationSeq += 1;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot(
        get().storageKey,
        toPersisted({ items: nextItems, recentSearches: get().recentSearches })
      ).catch(() => undefined);
    },

    async seedStarterWatchlist(entries) {
      if (!get().hydrated && lastWatchlistScope) {
        await get().hydrate(lastWatchlistScope);
      }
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
      itemsMutationSeq += 1;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot(
        get().storageKey,
        toPersisted({ items: nextItems, recentSearches: get().recentSearches })
      ).catch(() => undefined);
    },

    async updateSnapshots(snapshots) {
      if (!get().hydrated && lastWatchlistScope) {
        await get().hydrate(lastWatchlistScope);
      }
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
      itemsMutationSeq += 1;
      set({ items: nextItems });
      await persistSnapshot(
        get().storageKey,
        toPersisted({ items: nextItems, recentSearches: get().recentSearches })
      ).catch(() => undefined);
    },

    async addRecentSearch(query) {
      if (!get().hydrated && lastWatchlistScope) {
        await get().hydrate(lastWatchlistScope);
      }
      const trimmed = query.trim();
      if (!trimmed) return;
      const nextSearches = [
        trimmed,
        ...get().recentSearches.filter(q => q.toLowerCase() !== trimmed.toLowerCase())
      ].slice(0, MAX_RECENT_MARKET_SEARCHES);
      searchMutationSeq += 1;
      set({ recentSearches: nextSearches });
      await persistSnapshot(get().storageKey, toPersisted({ items: get().items, recentSearches: nextSearches })).catch(
        () => undefined
      );
    },

    async clearRecentSearches() {
      if (!get().hydrated && lastWatchlistScope) {
        await get().hydrate(lastWatchlistScope);
      }
      if (get().recentSearches.length === 0) return;
      searchMutationSeq += 1;
      set({ recentSearches: [] });
      await persistSnapshot(get().storageKey, toPersisted({ items: get().items, recentSearches: [] })).catch(
        () => undefined
      );
    },

    async hydrate(scope) {
      if (scope !== undefined) {
        lastWatchlistScope = scope;
      }
      const acct = scope?.accountPublicKey ?? lastWatchlistScope?.accountPublicKey;
      const net =
        scope?.networkScope ?? lastWatchlistScope?.networkScope ?? (acct ? getEffectiveNetworkName() : undefined);
      const nextStorageKey = buildWatchlistStorageKey(acct, net);
      if (get().hydrated && get().storageKey === nextStorageKey) return;
      const startEpoch = hydrateEpoch;
      const startItemsSeq = itemsMutationSeq;
      const startSearchSeq = searchMutationSeq;
      if (get().storageKey !== nextStorageKey) {
        set({
          storageKey: nextStorageKey,
          hydrated: false,
          items: [],
          recentSearches: []
        });
      }
      ensureWatchlistStorageListener(nextStorageKey);

      const storedRaw = await fetchFromStorage<unknown>(nextStorageKey).catch(() => null);
      let parsed = parsePersistedWatchlist(storedRaw);
      let shouldPersistMigrated = !parsed?.migratedPredictions;

      let migratedLegacyWatchlist = false;
      if (!parsed && nextStorageKey !== MARKETS_WATCHLIST_STORAGE_KEY) {
        const legacyAcctKey = buildLegacyWatchlistStorageKey(acct);
        if (legacyAcctKey) {
          const legacyAcctRaw = await fetchFromStorage<unknown>(legacyAcctKey).catch(() => null);
          const legacyAcctParsed = parsePersistedWatchlist(legacyAcctRaw);
          if (legacyAcctParsed) {
            parsed = legacyAcctParsed;
            shouldPersistMigrated = true;
          }
        }
        if (!parsed) {
          const legacyRaw = await fetchFromStorage<unknown>(MARKETS_WATCHLIST_STORAGE_KEY).catch(() => null);
          const legacyParsed = parsePersistedWatchlist(legacyRaw);
          if (legacyParsed) {
            parsed = legacyParsed;
            shouldPersistMigrated = true;
            migratedLegacyWatchlist = true;
          }
        }
      }

      let items = parsed?.items ?? [];
      const recentSearches = parsed?.recentSearches ?? [];

      if (!parsed?.migratedPredictions) {
        const legacyKeys = new Set<string>([PREDICTIONS_PREFS_STORAGE_KEY]);
        if (acct) {
          legacyKeys.add(buildPredictionsPrefsStorageKey(acct, net ?? getEffectiveNetworkName()));
        }
        const legacyReads = await Promise.all(
          Array.from(legacyKeys, key => fetchFromStorage<unknown>(key).catch(() => null))
        );
        const migratedIds = new Set<number>();
        for (const entry of legacyReads) {
          for (const outcomeId of extractLegacyPredictionWatchlist(entry)) {
            migratedIds.add(outcomeId);
          }
        }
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

      if (hydrateEpoch !== startEpoch || get().storageKey !== nextStorageKey) return;
      const finalItems = itemsMutationSeq !== startItemsSeq ? get().items : items;
      const finalRecentSearches = searchMutationSeq !== startSearchSeq ? get().recentSearches : recentSearches;
      set({ items: finalItems, recentSearches: finalRecentSearches, hydrated: true });

      if (shouldPersistMigrated && (finalItems.length > 0 || finalRecentSearches.length > 0 || parsed)) {
        await persistSnapshot(
          nextStorageKey,
          toPersisted({ items: finalItems, recentSearches: finalRecentSearches }, true)
        ).catch(() => undefined);
      }
      if (migratedLegacyWatchlist) {
        await getStorageProvider()
          .remove([MARKETS_WATCHLIST_STORAGE_KEY])
          .catch(() => undefined);
      }
    },

    resetOnLock() {
      resetWatchlistScope();
      set({
        hydrated: false,
        storageKey: MARKETS_WATCHLIST_STORAGE_KEY,
        items: [],
        recentSearches: [],
        activeLens: 'pulse'
      });
    },

    resetPrefs() {
      resetWatchlistScope();
      set({
        hydrated: false,
        storageKey: MARKETS_WATCHLIST_STORAGE_KEY,
        items: [],
        recentSearches: [],
        activeLens: 'pulse'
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

if (isExtension() && typeof onStorageChanged === 'function') {
  onStorageChanged<unknown>(MARKETS_WATCHLIST_STORAGE_KEY, nextValue => {
    if (useMarketsWatchlistStore.getState().storageKey !== MARKETS_WATCHLIST_STORAGE_KEY) return;
    const parsed = parsePersistedWatchlist(nextValue);
    if (!parsed) {
      useMarketsWatchlistStore.setState({ items: [], recentSearches: [], hydrated: true });
      return;
    }
    useMarketsWatchlistStore.setState({
      items: parsed.items,
      recentSearches: parsed.recentSearches,
      hydrated: true
    });
  });
}
