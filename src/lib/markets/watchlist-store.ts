import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import {
  fetchFromStorage,
  inStorageTurn,
  onStorageChanged,
  putToStorage,
  registerStorageReread,
  type StorageChangeSubscription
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
  legacyMigrationPending: boolean;
  storageListenerPending: boolean;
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

const SNAPSHOT_PERSIST_DEBOUNCE_MS = 150;

interface PendingSnapshotPatch {
  snapshot: WatchlistSnapshot;
  prevSnapshot?: WatchlistSnapshot;
  seq: number;
}

interface ScopeWatchlistSync {
  writeEpoch: number;
  onChangedSeq: number;
  migrationRevertSeq: number;
  pendingItemsWrites: number;
  pendingSearchesWrites: number;
  pendingSnapshotWrites: number;
  migrationPersistInFlight: number;
  migratedPredictionsConfirmed: boolean;
  legacyMigrationPending: boolean;
  legacyReadCompleted: boolean;
  writeChain: Promise<void>;
  tombstoneKeys: Set<string>;
  pendingSnapshotPatches: Map<string, PendingSnapshotPatch>;
  pendingSnapshotTimer: ReturnType<typeof setTimeout> | null;
  pendingSnapshotResolvers: Array<() => void>;
}

const scopeWatchlistSyncs = new Map<string, ScopeWatchlistSync>();

function getScopeWatchlistSync(storageKey: string): ScopeWatchlistSync {
  let sync = scopeWatchlistSyncs.get(storageKey);
  if (!sync) {
    sync = {
      writeEpoch: 0,
      onChangedSeq: 0,
      migrationRevertSeq: 0,
      pendingItemsWrites: 0,
      pendingSearchesWrites: 0,
      pendingSnapshotWrites: 0,
      migrationPersistInFlight: 0,
      migratedPredictionsConfirmed: false,
      legacyMigrationPending: false,
      legacyReadCompleted: false,
      writeChain: Promise.resolve(),
      tombstoneKeys: new Set(),
      pendingSnapshotPatches: new Map(),
      pendingSnapshotTimer: null,
      pendingSnapshotResolvers: []
    };
    scopeWatchlistSyncs.set(storageKey, sync);
  }
  return sync;
}

function snapshotsEqual(a?: WatchlistSnapshot, b?: WatchlistSnapshot): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.title === b.title &&
    a.subtitle === b.subtitle &&
    a.priceText === b.priceText &&
    Object.is(a.changePct, b.changePct)
  );
}

function applyPendingSnapshotsToItems(sync: ScopeWatchlistSync, items: readonly WatchlistItem[]): WatchlistItem[] {
  if (sync.pendingSnapshotPatches.size === 0) return items as WatchlistItem[];
  let changed = false;
  const next = items.map(item => {
    const pending = sync.pendingSnapshotPatches.get(item.key);
    if (!pending || snapshotsEqual(item.snapshot, pending.snapshot)) return item;
    changed = true;
    return { ...item, snapshot: pending.snapshot };
  });
  return changed ? next : (items as WatchlistItem[]);
}

function clearPendingSnapshotPersist(sync: ScopeWatchlistSync): void {
  if (sync.pendingSnapshotTimer !== null) {
    clearTimeout(sync.pendingSnapshotTimer);
    sync.pendingSnapshotTimer = null;
  }
  sync.pendingSnapshotPatches.clear();
  if (sync.pendingSnapshotResolvers.length > 0) {
    const resolvers = sync.pendingSnapshotResolvers.splice(0, sync.pendingSnapshotResolvers.length);
    for (const resolve of resolvers) {
      resolve();
    }
  }
}

function resetScopeWatchlistSync(sync: ScopeWatchlistSync): void {
  clearPendingSnapshotPersist(sync);
  sync.writeEpoch += 1;
  sync.onChangedSeq += 1;
  sync.migrationRevertSeq += 1;
  sync.pendingItemsWrites = 0;
  sync.pendingSearchesWrites = 0;
  sync.pendingSnapshotWrites = 0;
  sync.migrationPersistInFlight = 0;
  sync.migratedPredictionsConfirmed = false;
  sync.legacyMigrationPending = false;
  sync.legacyReadCompleted = false;
  sync.tombstoneKeys.clear();
}

let lastWatchlistScope: { accountPublicKey?: string | null; networkScope?: string | null } | undefined;
let unsubScopedWatchlistStorage: StorageChangeSubscription | null = null;
let subscribedStorageKey: string | null = null;
let hydrateEpoch = 0;
let scopeResetEpoch = 0;
let itemsMutationSeq = 0;
let searchMutationSeq = 0;
let inFlightHydrate: { storageKey: string; epoch: number; promise: Promise<void> } | null = null;

function resetWatchlistScope(): void {
  hydrateEpoch += 1;
  scopeResetEpoch += 1;
  for (const sync of scopeWatchlistSyncs.values()) {
    resetScopeWatchlistSync(sync);
  }
  inFlightHydrate = null;
  lastWatchlistScope = undefined;
  if (unsubScopedWatchlistStorage) {
    unsubScopedWatchlistStorage();
    unsubScopedWatchlistStorage = null;
  }
  subscribedStorageKey = null;
}

async function rereadWatchlistFromStorage(): Promise<void> {
  const wallet = getWalletScopeSnapshot();
  if (
    lastWatchlistScope === undefined ||
    (wallet.hasWalletStore && !lastWatchlistScope.accountPublicKey) ||
    isWalletScopeDisallowed(wallet, lastWatchlistScope.accountPublicKey)
  ) {
    return;
  }
  hydrateEpoch += 1;
  scopeResetEpoch += 1;
  for (const sync of scopeWatchlistSyncs.values()) {
    resetScopeWatchlistSync(sync);
  }
  inFlightHydrate = null;
  useMarketsWatchlistStore.setState({ hydrated: false, legacyMigrationPending: false });
  await useMarketsWatchlistStore.getState().hydrate(lastWatchlistScope);
}

function ensureWatchlistStorageListener(storageKey: string): Promise<boolean | void> | undefined {
  if (typeof registerStorageReread === 'function') {
    registerStorageReread(rereadWatchlistFromStorage);
  }
  if (subscribedStorageKey === storageKey) {
    if (
      !unsubScopedWatchlistStorage?.attached &&
      useMarketsWatchlistStore.getState().storageKey === storageKey &&
      useMarketsWatchlistStore.getState().storageListenerPending
    ) {
      useMarketsWatchlistStore.setState({ storageListenerPending: false });
    }
    return unsubScopedWatchlistStorage?.attached;
  }
  if (unsubScopedWatchlistStorage) {
    unsubScopedWatchlistStorage();
    unsubScopedWatchlistStorage = null;
  }
  subscribedStorageKey = storageKey;
  if (storageKey === MARKETS_WATCHLIST_STORAGE_KEY) {
    if (
      useMarketsWatchlistStore.getState().storageKey === storageKey &&
      useMarketsWatchlistStore.getState().storageListenerPending
    ) {
      useMarketsWatchlistStore.setState({ storageListenerPending: false });
    }
    return undefined;
  }
  if (typeof onStorageChanged !== 'function') {
    if (
      useMarketsWatchlistStore.getState().storageKey === storageKey &&
      useMarketsWatchlistStore.getState().storageListenerPending
    ) {
      useMarketsWatchlistStore.setState({ storageListenerPending: false });
    }
    return undefined;
  }
  const sub = onStorageChanged<unknown>(storageKey, nextValue => {
    if (!doesWatchlistKeyMatchActiveWallet(storageKey)) return;
    if (useMarketsWatchlistStore.getState().storageKey !== storageKey) return;
    const sync = getScopeWatchlistSync(storageKey);
    if (nextValue === undefined) {
      resetScopeWatchlistSync(sync);
      sync.legacyMigrationPending = true;
      hydrateEpoch += 1;
      scopeResetEpoch += 1;
      inFlightHydrate = null;
      itemsMutationSeq += 1;
      searchMutationSeq += 1;
      useMarketsWatchlistStore.setState({
        items: [],
        recentSearches: [],
        hydrated: true,
        legacyMigrationPending: true
      });
      return;
    }
    const parsed = parsePersistedWatchlist(nextValue);
    if (!parsed) {
      clearPendingSnapshotPersist(sync);
      sync.onChangedSeq += 1;
      sync.migrationRevertSeq += 1;
      sync.migratedPredictionsConfirmed = false;
      sync.legacyMigrationPending = true;
      sync.legacyReadCompleted = false;
      if (sync.pendingItemsWrites === 0 && sync.pendingSearchesWrites === 0) {
        itemsMutationSeq += 1;
        searchMutationSeq += 1;
        useMarketsWatchlistStore.setState({
          items: [],
          recentSearches: [],
          hydrated: true,
          legacyMigrationPending: true
        });
      } else {
        useMarketsWatchlistStore.setState({ legacyMigrationPending: true });
      }
      return;
    }
    sync.onChangedSeq += 1;
    const patch: Partial<MarketsWatchlistState> = { hydrated: true };
    if (parsed.migratedPredictions === true) {
      sync.migratedPredictionsConfirmed = true;
      sync.legacyMigrationPending = false;
      sync.legacyReadCompleted = false;
      sync.tombstoneKeys.clear();
      patch.legacyMigrationPending = false;
    } else if (sync.migrationPersistInFlight === 0) {
      sync.migrationRevertSeq += 1;
      sync.migratedPredictionsConfirmed = false;
      sync.legacyMigrationPending = true;
      sync.legacyReadCompleted = false;
      patch.legacyMigrationPending = true;
    }
    if (sync.pendingItemsWrites === 0 && (sync.migrationPersistInFlight === 0 || parsed.migratedPredictions === true)) {
      const presentKeys = new Set(parsed.items.map(item => item.key));
      for (const pendingKey of Array.from(sync.pendingSnapshotPatches.keys())) {
        if (!presentKeys.has(pendingKey)) {
          sync.pendingSnapshotPatches.delete(pendingKey);
        }
      }
      const nextItems = parsed.items.map(parsedItem => {
        const pending = sync.pendingSnapshotPatches.get(parsedItem.key);
        if (!pending) return parsedItem;
        if (snapshotsEqual(parsedItem.snapshot, pending.prevSnapshot)) {
          return { ...parsedItem, snapshot: pending.snapshot };
        }
        if (!snapshotsEqual(parsedItem.snapshot, pending.snapshot)) {
          sync.pendingSnapshotPatches.delete(parsedItem.key);
        }
        return parsedItem;
      });
      itemsMutationSeq += 1;
      patch.items = nextItems;
    }
    if (sync.pendingSearchesWrites === 0) {
      searchMutationSeq += 1;
      patch.recentSearches = parsed.recentSearches;
    }
    useMarketsWatchlistStore.setState(patch);
  });
  unsubScopedWatchlistStorage = sub;
  if (sub?.attached) {
    const markFailed = () => {
      if (unsubScopedWatchlistStorage === sub && subscribedStorageKey === storageKey) {
        unsubScopedWatchlistStorage = null;
        subscribedStorageKey = null;
        if (useMarketsWatchlistStore.getState().storageKey === storageKey) {
          useMarketsWatchlistStore.setState({ storageListenerPending: true });
        }
      }
    };
    void sub.attached.then(ok => {
      if (ok === false) {
        markFailed();
      } else if (unsubScopedWatchlistStorage === sub && subscribedStorageKey === storageKey) {
        if (
          useMarketsWatchlistStore.getState().storageKey === storageKey &&
          useMarketsWatchlistStore.getState().storageListenerPending
        ) {
          useMarketsWatchlistStore.setState({ storageListenerPending: false });
        }
      }
    }, markFailed);
  } else if (
    useMarketsWatchlistStore.getState().storageKey === storageKey &&
    useMarketsWatchlistStore.getState().storageListenerPending
  ) {
    useMarketsWatchlistStore.setState({ storageListenerPending: false });
  }
  return sub?.attached;
}

async function persistSnapshot(
  storageKey: string,
  startHydrateEpoch: number,
  startWriteEpoch: number,
  options: {
    migratedPredictions?: boolean;
    markMigratedIfLegacyRead?: boolean;
    touchItems?: boolean;
    touchSearches?: boolean;
    touchSnapshotsOnly?: boolean;
    readMergeUntouched?: boolean;
    migrationItems?: readonly WatchlistItem[];
  } = {}
): Promise<boolean> {
  const sync = getScopeWatchlistSync(storageKey);
  const tracksMigration = options.migrationItems !== undefined;
  if (options.touchSnapshotsOnly) {
    sync.pendingSnapshotWrites += 1;
  }
  if (tracksMigration) {
    sync.migrationPersistInFlight += 1;
  }
  const prevChain = sync.writeChain;
  let releaseWriteChain!: () => void;
  const writeDone = new Promise<void>(resolve => {
    releaseWriteChain = resolve;
  });
  sync.writeChain = prevChain.then(
    () => writeDone,
    () => writeDone
  );
  let persistedOk = false;
  try {
    await inStorageTurn(storageKey, async () => {
      const startItemsSeq = itemsMutationSeq;
      const startSearchSeq = searchMutationSeq;
      const startOnChangedSeq = sync.onChangedSeq;
      const preFetchMigrationRevertSeq = sync.migrationRevertSeq;
      const isStale = () =>
        hydrateEpoch !== startHydrateEpoch ||
        sync.writeEpoch !== startWriteEpoch ||
        useMarketsWatchlistStore.getState().storageKey !== storageKey ||
        !doesWatchlistKeyMatchActiveWallet(storageKey);

      if (isStale()) return;
      if (tracksMigration && sync.migrationRevertSeq !== preFetchMigrationRevertSeq) return;

      let readDisk = false;
      let diskParsed: PersistedWatchlistData | undefined;
      if (options.readMergeUntouched && (!options.touchItems || !options.touchSearches || tracksMigration)) {
        let diskRaw: unknown;
        try {
          diskRaw = await fetchFromStorage<unknown>(storageKey);
        } catch {
          return;
        }
        if (isStale()) return;
        if (tracksMigration && sync.migrationRevertSeq !== preFetchMigrationRevertSeq) return;
        readDisk = true;
        diskParsed = parsePersistedWatchlist(diskRaw);
      }

      const canUseDiskValues = sync.onChangedSeq === startOnChangedSeq;
      const diskConfirmed = canUseDiskValues && diskParsed?.migratedPredictions === true;
      if (tracksMigration && (diskConfirmed || sync.migratedPredictionsConfirmed)) {
        sync.migratedPredictionsConfirmed = true;
        sync.legacyMigrationPending = false;
        sync.legacyReadCompleted = false;
        sync.tombstoneKeys.clear();
        const syncPatch: Partial<MarketsWatchlistState> = { legacyMigrationPending: false };
        if (diskConfirmed && diskParsed && sync.pendingItemsWrites === 0 && itemsMutationSeq === startItemsSeq) {
          itemsMutationSeq += 1;
          syncPatch.items = applyPendingSnapshotsToItems(sync, diskParsed.items);
        }
        if (diskConfirmed && diskParsed && sync.pendingSearchesWrites === 0 && searchMutationSeq === startSearchSeq) {
          searchMutationSeq += 1;
          syncPatch.recentSearches = diskParsed.recentSearches;
        }
        useMarketsWatchlistStore.setState(syncPatch);
        persistedOk = true;
        return;
      }

      const live = useMarketsWatchlistStore.getState();
      const shouldSkipMigrationItems = Boolean(options.touchItems) || sync.pendingItemsWrites > 0;
      const useLiveItems = shouldSkipMigrationItems || !canUseDiskValues || itemsMutationSeq !== startItemsSeq;
      const pendingSnapSeqSnapshot = new Map<string, number>();
      let itemsToPersist: WatchlistItem[];
      if (shouldSkipMigrationItems) {
        itemsToPersist = live.items;
      } else if (options.touchSnapshotsOnly) {
        const membershipBase = useLiveItems ? live.items : (diskParsed?.items ?? live.items);
        itemsToPersist = membershipBase.map(item => {
          const pending = sync.pendingSnapshotPatches.get(item.key);
          if (pending) {
            pendingSnapSeqSnapshot.set(item.key, pending.seq);
            return { ...item, snapshot: pending.snapshot };
          }
          return item;
        });
      } else {
        const baseItems = useLiveItems ? live.items : (diskParsed?.items ?? live.items);
        itemsToPersist = baseItems;
        if (options.migrationItems && options.migrationItems.length > 0) {
          const seenKeys = new Set(baseItems.map(item => item.key));
          const missing = options.migrationItems.filter(
            item => !seenKeys.has(item.key) && !sync.tombstoneKeys.has(item.key)
          );
          if (missing.length > 0) {
            itemsToPersist = [...baseItems, ...missing];
          }
        }
      }
      const searchesToPersist =
        options.touchSearches ||
        sync.pendingSearchesWrites > 0 ||
        !canUseDiskValues ||
        searchMutationSeq !== startSearchSeq
          ? live.recentSearches
          : (diskParsed?.recentSearches ?? live.recentSearches);

      let resolvedMigrated: boolean;
      if (options.migratedPredictions !== undefined) {
        resolvedMigrated = options.migratedPredictions;
      } else if (readDisk && canUseDiskValues) {
        resolvedMigrated =
          diskParsed?.migratedPredictions === true ||
          (!sync.migratedPredictionsConfirmed && Boolean(options.markMigratedIfLegacyRead) && sync.legacyReadCompleted);
      } else {
        resolvedMigrated =
          sync.migratedPredictionsConfirmed || (Boolean(options.markMigratedIfLegacyRead) && sync.legacyReadCompleted);
      }

      const skipPut = Boolean(
        options.touchSnapshotsOnly &&
        readDisk &&
        canUseDiskValues &&
        diskParsed &&
        diskParsed.migratedPredictions === resolvedMigrated &&
        diskParsed.recentSearches.length === searchesToPersist.length &&
        diskParsed.recentSearches.every((s, idx) => s === searchesToPersist[idx]) &&
        diskParsed.items.length === itemsToPersist.length &&
        diskParsed.items.every((diskItem, idx) => {
          const persistedItem = itemsToPersist[idx];
          return (
            persistedItem !== undefined &&
            diskItem.key === persistedItem.key &&
            snapshotsEqual(diskItem.snapshot, persistedItem.snapshot)
          );
        })
      );

      const preWriteItemsSeq = itemsMutationSeq;
      const preWriteSearchSeq = searchMutationSeq;
      const preWriteMigrationRevertSeq = sync.migrationRevertSeq;

      if (!skipPut) {
        try {
          await putToStorage(
            storageKey,
            toPersisted({ items: itemsToPersist, recentSearches: searchesToPersist }, resolvedMigrated)
          );
        } catch {
          return;
        }

        if (isStale()) return;
      }
      persistedOk = true;

      if (options.touchSnapshotsOnly) {
        const persistedSnapByKey = new Map(
          itemsToPersist.flatMap(item => (item.snapshot ? ([[item.key, item.snapshot]] as const) : []))
        );
        for (const [key, flushedSeq] of pendingSnapSeqSnapshot.entries()) {
          const currentPending = sync.pendingSnapshotPatches.get(key);
          if (!currentPending) continue;
          if (currentPending.seq === flushedSeq) {
            sync.pendingSnapshotPatches.delete(key);
          } else {
            const flushedSnap = persistedSnapByKey.get(key);
            if (flushedSnap) {
              currentPending.prevSnapshot = flushedSnap;
            }
          }
        }
      }

      const migrationRevertedMidWrite = sync.migrationRevertSeq !== preWriteMigrationRevertSeq;
      const currentLive = useMarketsWatchlistStore.getState();
      const postPatch: Partial<MarketsWatchlistState> = {};

      if (!migrationRevertedMidWrite) {
        if (resolvedMigrated && (!sync.migratedPredictionsConfirmed || sync.legacyMigrationPending)) {
          sync.migratedPredictionsConfirmed = true;
          sync.legacyMigrationPending = false;
          sync.tombstoneKeys.clear();
          postPatch.legacyMigrationPending = false;
        } else if (readDisk && canUseDiskValues && !resolvedMigrated) {
          sync.migratedPredictionsConfirmed = false;
          sync.legacyMigrationPending = true;
          sync.legacyReadCompleted = false;
          if (options.touchItems && diskParsed?.items.length) {
            const persistedKeys = new Set(itemsToPersist.map(item => item.key));
            for (const diskItem of diskParsed.items) {
              if (!persistedKeys.has(diskItem.key)) {
                sync.tombstoneKeys.add(diskItem.key);
              }
            }
          }
          if (!currentLive.legacyMigrationPending) {
            postPatch.legacyMigrationPending = true;
          }
        }
      }

      if (
        options.touchSnapshotsOnly &&
        !useLiveItems &&
        sync.pendingItemsWrites === 0 &&
        itemsMutationSeq === preWriteItemsSeq
      ) {
        const differsFromLive =
          itemsToPersist.length !== currentLive.items.length ||
          itemsToPersist.some((item, idx) => {
            const liveItem = currentLive.items[idx];
            return (
              !liveItem ||
              item.key !== liveItem.key ||
              item.addedAt !== liveItem.addedAt ||
              !snapshotsEqual(item.snapshot, liveItem.snapshot)
            );
          });
        if (differsFromLive) {
          itemsMutationSeq += 1;
          postPatch.items = itemsToPersist;
        }
      } else if (tracksMigration || (!migrationRevertedMidWrite && resolvedMigrated)) {
        if (
          tracksMigration &&
          !options.touchItems &&
          sync.pendingItemsWrites === 0 &&
          itemsMutationSeq === preWriteItemsSeq &&
          itemsToPersist !== currentLive.items
        ) {
          itemsMutationSeq += 1;
          postPatch.items = applyPendingSnapshotsToItems(sync, itemsToPersist);
        }
        if (
          tracksMigration &&
          !options.touchSearches &&
          sync.pendingSearchesWrites === 0 &&
          searchMutationSeq === preWriteSearchSeq &&
          searchesToPersist !== currentLive.recentSearches
        ) {
          searchMutationSeq += 1;
          postPatch.recentSearches = searchesToPersist;
        }
      }

      if (Object.keys(postPatch).length > 0) {
        useMarketsWatchlistStore.setState(postPatch);
      }
    });
  } finally {
    releaseWriteChain();
    if (sync.writeEpoch === startWriteEpoch) {
      if (options.touchItems) {
        sync.pendingItemsWrites = Math.max(0, sync.pendingItemsWrites - 1);
      }
      if (options.touchSearches) {
        sync.pendingSearchesWrites = Math.max(0, sync.pendingSearchesWrites - 1);
      }
      if (options.touchSnapshotsOnly) {
        sync.pendingSnapshotWrites = Math.max(0, sync.pendingSnapshotWrites - 1);
      }
      if (tracksMigration) {
        sync.migrationPersistInFlight = Math.max(0, sync.migrationPersistInFlight - 1);
      }
    }
  }
  return persistedOk;
}

async function applyWatchlistFieldWrite(
  storageKey: string,
  field: 'items' | 'recentSearches',
  patch: Partial<MarketsWatchlistState>,
  set: (partial: Partial<MarketsWatchlistState>) => void
): Promise<void> {
  if (subscribedStorageKey !== storageKey) {
    void ensureWatchlistStorageListener(storageKey);
  }
  const sync = getScopeWatchlistSync(storageKey);
  if (field === 'items') {
    sync.pendingItemsWrites += 1;
    itemsMutationSeq += 1;
  } else {
    sync.pendingSearchesWrites += 1;
    searchMutationSeq += 1;
  }
  const startHydrateEpoch = hydrateEpoch;
  const startWriteEpoch = sync.writeEpoch;
  set(patch);
  await persistSnapshot(storageKey, startHydrateEpoch, startWriteEpoch, {
    ...(field === 'items' ? { markMigratedIfLegacyRead: true } : {}),
    touchItems: field === 'items',
    touchSearches: field === 'recentSearches',
    readMergeUntouched: true
  }).catch(() => undefined);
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

function normalizeWatchlistAccountKey(key?: string | null): string | null {
  const trimmed = key?.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function isWalletScopeDisallowed(wallet: WalletScopeSnapshot, expectedAccountKey?: string | null): boolean {
  if (!wallet.hasWalletStore) return false;
  if (wallet.status !== WalletStatus.Ready || !wallet.accountPublicKey) return true;
  if (expectedAccountKey !== undefined) {
    const normalizedExpected = normalizeWatchlistAccountKey(expectedAccountKey);
    const normalizedActive = normalizeWatchlistAccountKey(wallet.accountPublicKey);
    if (!normalizedExpected || normalizedExpected !== normalizedActive) return true;
  }
  return false;
}

function doesWatchlistKeyMatchActiveWallet(
  storageKey: string,
  wallet: WalletScopeSnapshot = getWalletScopeSnapshot()
): boolean {
  if (storageKey === MARKETS_WATCHLIST_STORAGE_KEY) return false;
  if (!wallet.hasWalletStore) return true;
  if (isWalletScopeDisallowed(wallet)) return false;
  const normalizedActive = normalizeWatchlistAccountKey(wallet.accountPublicKey);
  return Boolean(normalizedActive && storageKey.startsWith(`${MARKETS_WATCHLIST_STORAGE_KEY}:${normalizedActive}:`));
}

type SyncMutationResolution =
  | { status: 'rejected' }
  | { status: 'ready'; storageKey: string }
  | {
      status: 'needs_hydrate';
      storageKey: string;
      scope: WatchlistScope;
      startResetEpoch: number;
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

  if (!get().hydrated || get().legacyMigrationPending || (targetScope && get().storageKey !== expectedStorageKey)) {
    return {
      status: 'needs_hydrate',
      storageKey: expectedStorageKey,
      scope: targetScope ?? {},
      startResetEpoch: scopeResetEpoch,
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
  if (scopeResetEpoch !== pending.startResetEpoch || get().storageKey !== pending.storageKey || !get().hydrated) {
    return null;
  }
  const postWallet = getWalletScopeSnapshot();
  if (postWallet.hasWalletStore) {
    if (isWalletScopeDisallowed(postWallet)) return null;
    if (pending.wasWalletReady) {
      if (postWallet.accountPublicKey?.trim().toLowerCase() !== pending.expectedAccountKey?.trim().toLowerCase()) {
        return null;
      }
    }
  }
  return { storageKey: pending.storageKey };
}

export const useMarketsWatchlistStore = create<MarketsWatchlistState>()(
  subscribeWithSelector((set, get) => ({
    hydrated: false,
    legacyMigrationPending: false,
    storageListenerPending: false,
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
      const sync = getScopeWatchlistSync(ctx.storageKey);
      sync.pendingSnapshotPatches.delete(targetKey);
      if (!sync.migratedPredictionsConfirmed) {
        if (exists) {
          sync.tombstoneKeys.add(targetKey);
        } else {
          sync.tombstoneKeys.delete(targetKey);
        }
      }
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

      await applyWatchlistFieldWrite(ctx.storageKey, 'items', { items: nextItems, hydrated: true }, set);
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
      const sync = getScopeWatchlistSync(ctx.storageKey);
      for (const key of dropKeys) {
        sync.pendingSnapshotPatches.delete(key);
      }
      if (!sync.migratedPredictionsConfirmed) {
        for (const key of dropKeys) {
          sync.tombstoneKeys.add(key);
        }
      }
      await applyWatchlistFieldWrite(ctx.storageKey, 'items', { items: nextItems, hydrated: true }, set);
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
      const sync = getScopeWatchlistSync(ctx.storageKey);
      for (const item of appended) {
        sync.pendingSnapshotPatches.delete(item.key);
      }
      if (!sync.migratedPredictionsConfirmed) {
        for (const item of appended) {
          sync.tombstoneKeys.delete(item.key);
        }
      }
      const nextItems = [...current, ...appended];
      await applyWatchlistFieldWrite(ctx.storageKey, 'items', { items: nextItems, hydrated: true }, set);
    },

    async updateSnapshots(snapshots) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      const sync = getScopeWatchlistSync(ctx.storageKey);
      let dirty = false;
      const updatedEntries: Array<{ key: string; snapshot: WatchlistSnapshot; prevSnapshot?: WatchlistSnapshot }> = [];
      const nextItems = get().items.map(item => {
        const sanitized = sanitizeWatchlistSnapshot(snapshots[item.key]);
        if (!sanitized) return item;
        if (snapshotsEqual(item.snapshot, sanitized)) {
          return item;
        }
        dirty = true;
        updatedEntries.push({ key: item.key, snapshot: sanitized, prevSnapshot: item.snapshot });
        return {
          ...item,
          snapshot: sanitized
        };
      });
      if (!dirty) return;
      itemsMutationSeq += 1;
      for (const entry of updatedEntries) {
        const existing = sync.pendingSnapshotPatches.get(entry.key);
        sync.pendingSnapshotPatches.set(entry.key, {
          snapshot: entry.snapshot,
          prevSnapshot: existing ? existing.prevSnapshot : entry.prevSnapshot,
          seq: itemsMutationSeq
        });
      }
      set({ items: nextItems });
      if (sync.pendingSnapshotTimer !== null) {
        clearTimeout(sync.pendingSnapshotTimer);
      }
      const startHydrateEpoch = hydrateEpoch;
      const startWriteEpoch = sync.writeEpoch;
      await new Promise<void>(resolve => {
        sync.pendingSnapshotResolvers.push(resolve);
        sync.pendingSnapshotTimer = setTimeout(() => {
          sync.pendingSnapshotTimer = null;
          const resolvers = sync.pendingSnapshotResolvers.splice(0, sync.pendingSnapshotResolvers.length);
          const finish = () => {
            for (const r of resolvers) r();
          };
          if (
            hydrateEpoch !== startHydrateEpoch ||
            sync.writeEpoch !== startWriteEpoch ||
            get().storageKey !== ctx.storageKey ||
            !doesWatchlistKeyMatchActiveWallet(ctx.storageKey)
          ) {
            finish();
            return;
          }
          void ensureWatchlistStorageListener(ctx.storageKey);
          void persistSnapshot(ctx.storageKey, startHydrateEpoch, startWriteEpoch, {
            touchSnapshotsOnly: true,
            readMergeUntouched: true
          })
            .catch(() => undefined)
            .finally(finish);
        }, SNAPSHOT_PERSIST_DEBOUNCE_MS);
      });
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
      await applyWatchlistFieldWrite(ctx.storageKey, 'recentSearches', { recentSearches: nextSearches }, set);
    },

    async clearRecentSearches() {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      if (get().recentSearches.length === 0) return;
      await applyWatchlistFieldWrite(ctx.storageKey, 'recentSearches', { recentSearches: [] }, set);
    },

    async hydrate(scope) {
      const initialWallet = getWalletScopeSnapshot();
      const effectiveAcct =
        scope?.accountPublicKey !== undefined ? scope.accountPublicKey : lastWatchlistScope?.accountPublicKey;
      if (isWalletScopeDisallowed(initialWallet, effectiveAcct)) return;
      const effectiveScope: WatchlistScope = {
        accountPublicKey: effectiveAcct,
        networkScope: scope?.networkScope !== undefined ? scope.networkScope : lastWatchlistScope?.networkScope
      };
      const acct = effectiveScope.accountPublicKey;
      const net = effectiveScope.networkScope ?? (acct ? getEffectiveNetworkName() : undefined);
      const nextStorageKey = resolveWatchlistStorageKey({ accountPublicKey: acct, networkScope: net });
      if (initialWallet.hasWalletStore && nextStorageKey === MARKETS_WATCHLIST_STORAGE_KEY) {
        return;
      }
      if (scope !== undefined) {
        lastWatchlistScope = effectiveScope;
      }
      const targetSync = getScopeWatchlistSync(nextStorageKey);
      const needsListenerAttach =
        nextStorageKey !== MARKETS_WATCHLIST_STORAGE_KEY &&
        (subscribedStorageKey !== nextStorageKey || get().storageListenerPending);
      if (
        get().hydrated &&
        get().storageKey === nextStorageKey &&
        !targetSync.legacyMigrationPending &&
        !needsListenerAttach
      ) {
        return;
      }
      const prevStorageKey = get().storageKey;
      if (prevStorageKey !== nextStorageKey) {
        hydrateEpoch += 1;
        resetScopeWatchlistSync(getScopeWatchlistSync(prevStorageKey));
        resetScopeWatchlistSync(getScopeWatchlistSync(nextStorageKey));
        inFlightHydrate = null;
        set({
          storageKey: nextStorageKey,
          hydrated: false,
          legacyMigrationPending: false,
          storageListenerPending: false,
          items: [],
          recentSearches: []
        });
      }
      if (inFlightHydrate && inFlightHydrate.storageKey === nextStorageKey && inFlightHydrate.epoch === hydrateEpoch) {
        return inFlightHydrate.promise;
      }

      const startEpoch = hydrateEpoch;
      const startWriteEpoch = getScopeWatchlistSync(nextStorageKey).writeEpoch;
      const isAborted = () =>
        hydrateEpoch !== startEpoch ||
        get().storageKey !== nextStorageKey ||
        isWalletScopeDisallowed(getWalletScopeSnapshot(), acct);

      const listenerAttached = ensureWatchlistStorageListener(nextStorageKey);

      const runPromise = (async () => {
        if (listenerAttached) {
          await listenerAttached;
          if (isAborted()) return;
        }
        while (
          !isAborted() &&
          (targetSync.pendingItemsWrites > 0 ||
            targetSync.pendingSearchesWrites > 0 ||
            targetSync.pendingSnapshotWrites > 0 ||
            targetSync.migrationPersistInFlight > 0)
        ) {
          await targetSync.writeChain;
        }
        if (isAborted()) return;
        const startItemsSeq = itemsMutationSeq;
        const startSearchSeq = searchMutationSeq;
        const startOnChangedSeq = targetSync.onChangedSeq;
        const startMigrationRevertSeq = targetSync.migrationRevertSeq;
        let storedRaw: unknown;
        try {
          storedRaw = await fetchFromStorage<unknown>(nextStorageKey);
        } catch {
          if (!targetSync.migratedPredictionsConfirmed) {
            targetSync.legacyReadCompleted = false;
          }
          return;
        }
        if (isAborted()) return;
        if (targetSync.migrationRevertSeq !== startMigrationRevertSeq) {
          targetSync.migratedPredictionsConfirmed = false;
          targetSync.legacyMigrationPending = true;
          targetSync.legacyReadCompleted = false;
          set({ hydrated: true, legacyMigrationPending: true });
          return;
        }
        const primaryCanUseDisk = targetSync.onChangedSeq === startOnChangedSeq;
        if (!primaryCanUseDisk && targetSync.migratedPredictionsConfirmed) {
          set({ hydrated: true, legacyMigrationPending: false });
          return;
        }
        const parsed = parsePersistedWatchlist(storedRaw);
        let legacyReadFailed = false;
        let shouldPersistMigrated = !parsed?.migratedPredictions;

        let items = parsed?.items ?? [];
        const recentSearches = parsed?.recentSearches ?? [];
        const migratedItems: WatchlistItem[] = [];

        if (parsed?.migratedPredictions === true || targetSync.migratedPredictionsConfirmed) {
          targetSync.migratedPredictionsConfirmed = true;
          targetSync.legacyMigrationPending = false;
          targetSync.legacyReadCompleted = false;
          targetSync.tombstoneKeys.clear();
          if (parsed?.migratedPredictions !== true) {
            // Another tab confirmed migration via onStorageChanged while primary read was in flight.
            set({ hydrated: true, legacyMigrationPending: false });
            return;
          }
        } else {
          const predictionsLegacyKey = buildPredictionsPrefsStorageKey(acct, net ?? getEffectiveNetworkName());
          try {
            const legacyRaw = await fetchFromStorage<unknown>(predictionsLegacyKey);
            if (isAborted()) return;
            if (targetSync.migrationRevertSeq !== startMigrationRevertSeq) {
              targetSync.migratedPredictionsConfirmed = false;
              targetSync.legacyMigrationPending = true;
              targetSync.legacyReadCompleted = false;
              set({ hydrated: true, legacyMigrationPending: true });
              return;
            }
            if (targetSync.migratedPredictionsConfirmed) {
              set({ hydrated: true, legacyMigrationPending: false });
              return;
            }
            targetSync.legacyReadCompleted = true;
            const migratedIds = new Set<number>(extractLegacyPredictionWatchlist(legacyRaw));
            if (migratedIds.size > 0) {
              const existingKeys = new Set(items.map(i => i.key));
              const now = Date.now();
              for (const outcomeId of migratedIds) {
                const id = String(outcomeId);
                const key = makeWatchlistKey('predictions', id);
                if (!existingKeys.has(key) && !targetSync.tombstoneKeys.has(key)) {
                  existingKeys.add(key);
                  migratedItems.push({ key, kind: 'predictions', id, addedAt: now });
                }
              }
              items = [...items, ...migratedItems];
              shouldPersistMigrated = true;
            }
          } catch {
            targetSync.legacyReadCompleted = false;
            if (targetSync.migrationRevertSeq !== startMigrationRevertSeq) {
              targetSync.migratedPredictionsConfirmed = false;
              targetSync.legacyMigrationPending = true;
              set({ hydrated: true, legacyMigrationPending: true });
              return;
            }
            if (targetSync.migratedPredictionsConfirmed) {
              set({ hydrated: true, legacyMigrationPending: false });
              return;
            }
            legacyReadFailed = true;
            shouldPersistMigrated = false;
          }
        }

        if (isAborted()) return;
        let finalItems: WatchlistItem[];
        if (itemsMutationSeq !== startItemsSeq || targetSync.pendingItemsWrites > 0) {
          const liveItems = get().items;
          const liveKeys = new Set(liveItems.map(i => i.key));
          const missingMigrated = migratedItems.filter(
            m => !liveKeys.has(m.key) && !targetSync.tombstoneKeys.has(m.key)
          );
          finalItems = missingMigrated.length > 0 ? [...liveItems, ...missingMigrated] : liveItems;
        } else {
          finalItems = items;
        }
        finalItems = applyPendingSnapshotsToItems(targetSync, finalItems);
        const finalRecentSearches = searchMutationSeq !== startSearchSeq ? get().recentSearches : recentSearches;
        const alreadyConfirmed = parsed?.migratedPredictions === true || targetSync.migratedPredictionsConfirmed;
        const willPersistMigration =
          !alreadyConfirmed &&
          shouldPersistMigrated &&
          !legacyReadFailed &&
          (finalItems.length > 0 || finalRecentSearches.length > 0 || Boolean(parsed));

        if (alreadyConfirmed) {
          targetSync.migratedPredictionsConfirmed = true;
          targetSync.legacyMigrationPending = false;
        } else if (legacyReadFailed || willPersistMigration) {
          targetSync.migratedPredictionsConfirmed = false;
          targetSync.legacyMigrationPending = true;
        } else {
          targetSync.migratedPredictionsConfirmed = true;
          targetSync.legacyMigrationPending = false;
        }

        set({
          items: finalItems,
          recentSearches: finalRecentSearches,
          hydrated: true,
          legacyMigrationPending: targetSync.legacyMigrationPending
        });

        if (willPersistMigration) {
          await persistSnapshot(nextStorageKey, startEpoch, startWriteEpoch, {
            migratedPredictions: true,
            readMergeUntouched: true,
            migrationItems: migratedItems
          }).catch(() => undefined);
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
        legacyMigrationPending: false,
        storageListenerPending: false,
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
        legacyMigrationPending: false,
        storageListenerPending: false,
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
