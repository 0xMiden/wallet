import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import {
  fetchFromStorage,
  inStorageTurn,
  onStorageChanged,
  putToStorage,
  registerStorageReread
} from 'lib/miden/front/storage';
import { PREDICTIONS_PREFS_STORAGE_KEY } from 'lib/predictions/config';
import { buildPredictionsPrefsStorageKey, type PredictionsPersistedPrefs } from 'lib/predictions/store';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';
import { isRecord } from 'lib/update/guards';

import type { MarketKind, MarketLensId, WatchlistItem } from './types';

export const MARKETS_WATCHLIST_STORAGE_KEY = 'markets_watchlist_v1';
export const MAX_RECENT_MARKET_SEARCHES = 5;

export interface PersistedWatchlistData {
  version: 1;
  items: WatchlistItem[];
  recentSearches: string[];
  migratedPredictions?: boolean;
}

export function normalizeWatchlistId(kind: MarketKind, id: string): string {
  const trimmed = id.trim();
  if (kind === 'spot') return trimmed;
  if (kind === 'predictions') return trimmed;
  return trimmed;
}

export function makeWatchlistKey(kind: MarketKind, id: string): string {
  return `${kind}:${normalizeWatchlistId(kind, id)}`;
}

function sanitizeWatchlistItem(raw: unknown): WatchlistItem | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = raw.kind;
  const id = raw.id;
  if (kind !== 'spot' && kind !== 'perps' && kind !== 'predictions') return undefined;
  if (typeof id !== 'string' || !id.trim()) return undefined;
  const normalizedId = normalizeWatchlistId(kind, id);
  const addedAt = typeof raw.addedAt === 'number' && Number.isFinite(raw.addedAt) ? raw.addedAt : 0;
  return {
    key: makeWatchlistKey(kind, normalizedId),
    kind,
    id: normalizedId,
    addedAt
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
  items: WatchlistItem[];
  recentSearches: string[];
  activeLens: MarketLensId;
  setActiveLens: (lens: MarketLensId) => void;
  isWatchlisted: (kind: MarketKind, id: string) => boolean;
  toggleWatchlist: (kind: MarketKind, id: string) => Promise<boolean>;
  removeMany: (kind: MarketKind, ids: readonly string[]) => Promise<void>;
  seedStarterWatchlist: (entries: ReadonlyArray<{ kind: MarketKind; id: string }>) => Promise<void>;
  addRecentSearch: (query: string) => Promise<void>;
  clearRecentSearches: () => Promise<void>;
  hydrate: (scope?: { accountPublicKey?: string | null; networkScope?: string | null }) => Promise<void>;
  resetOnLock: () => void;
  resetPrefs: () => void;
}

async function persistSnapshot(data: PersistedWatchlistData): Promise<void> {
  await inStorageTurn(MARKETS_WATCHLIST_STORAGE_KEY, async () => {
    await putToStorage(MARKETS_WATCHLIST_STORAGE_KEY, data);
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

    async toggleWatchlist(kind, id) {
      const normalizedId = normalizeWatchlistId(kind, id);
      if (!normalizedId) return false;
      const targetKey = makeWatchlistKey(kind, normalizedId);
      const current = get().items;
      const exists = current.some(item => item.key === targetKey);
      const nextItems = exists
        ? current.filter(item => item.key !== targetKey)
        : [{ key: targetKey, kind, id: normalizedId, addedAt: Date.now() }, ...current];

      set({ items: nextItems, hydrated: true });
      await persistSnapshot({
        version: 1,
        items: nextItems,
        recentSearches: get().recentSearches,
        migratedPredictions: true
      }).catch(() => undefined);
      return !exists;
    },

    async removeMany(kind, ids) {
      const dropKeys = new Set(
        ids
          .map(id => normalizeWatchlistId(kind, id))
          .filter(Boolean)
          .map(id => makeWatchlistKey(kind, id))
      );
      if (dropKeys.size === 0) return;
      const nextItems = get().items.filter(item => !dropKeys.has(item.key));
      if (nextItems.length === get().items.length) return;
      set({ items: nextItems, hydrated: true });
      await persistSnapshot({
        version: 1,
        items: nextItems,
        recentSearches: get().recentSearches,
        migratedPredictions: true
      }).catch(() => undefined);
    },

    async seedStarterWatchlist(entries) {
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
      set({ items: nextItems, hydrated: true });
      await persistSnapshot({
        version: 1,
        items: nextItems,
        recentSearches: get().recentSearches,
        migratedPredictions: true
      }).catch(() => undefined);
    },

    async addRecentSearch(query) {
      const trimmed = query.trim();
      if (!trimmed) return;
      const nextSearches = [
        trimmed,
        ...get().recentSearches.filter(q => q.toLowerCase() !== trimmed.toLowerCase())
      ].slice(0, MAX_RECENT_MARKET_SEARCHES);
      set({ recentSearches: nextSearches });
      await persistSnapshot(toPersisted({ items: get().items, recentSearches: nextSearches })).catch(() => undefined);
    },

    async clearRecentSearches() {
      if (get().recentSearches.length === 0) return;
      set({ recentSearches: [] });
      await persistSnapshot(toPersisted({ items: get().items, recentSearches: [] })).catch(() => undefined);
    },

    async hydrate(scope) {
      if (get().hydrated) return;
      const storedRaw = await fetchFromStorage<unknown>(MARKETS_WATCHLIST_STORAGE_KEY).catch(() => null);
      const parsed = parsePersistedWatchlist(storedRaw);
      let items = parsed?.items ?? [];
      const recentSearches = parsed?.recentSearches ?? [];
      let shouldPersistMigrated = !parsed?.migratedPredictions;

      if (!parsed?.migratedPredictions) {
        const legacyKeys = new Set<string>([PREDICTIONS_PREFS_STORAGE_KEY]);
        if (scope?.accountPublicKey) {
          legacyKeys.add(buildPredictionsPrefsStorageKey(scope.accountPublicKey, scope.networkScope));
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

      set({ items, recentSearches, hydrated: true });

      if (shouldPersistMigrated && (items.length > 0 || recentSearches.length > 0 || parsed)) {
        await persistSnapshot({
          version: 1,
          items,
          recentSearches,
          migratedPredictions: true
        }).catch(() => undefined);
      }
    },

    resetOnLock() {
      set({
        hydrated: false,
        items: [],
        recentSearches: [],
        activeLens: 'pulse'
      });
    },

    resetPrefs() {
      set({
        hydrated: false,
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

onStorageCleared(() => {
  useMarketsWatchlistStore.getState().resetPrefs();
});

registerStorageReread(async () => {
  await useMarketsWatchlistStore.getState().hydrate();
});

onStorageChanged<unknown>(MARKETS_WATCHLIST_STORAGE_KEY, nextValue => {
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
