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
  return raw.watchlist.filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id >= 0);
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

type WatchlistOperation =
  | { kind: 'addItem'; item: WatchlistItem }
  | { kind: 'removeItems'; keys: readonly string[] }
  | { kind: 'seedItems'; items: readonly WatchlistItem[] }
  | { kind: 'addSearch'; query: string }
  | { kind: 'clearSearches' };

type ScopeWriteRequest =
  | { kind: 'op'; field: 'items' | 'recentSearches'; operation: WatchlistOperation }
  | { kind: 'snapshots'; snapshotVersions: Map<string, number> }
  | { kind: 'migrate'; migrationItems: readonly WatchlistItem[] };

interface ScopeWatchlistSync {
  writeEpoch: number;
  onChangedSeq: number;
  migrationRevertSeq: number;
  activeWrites: number;
  migrationPersistInFlight: number;
  migratedPredictionsConfirmed: boolean;
  legacyMigrationPending: boolean;
  legacyReadCompleted: boolean;
  writeChain: Promise<void>;
  tombstoneKeys: Set<string>;
  pendingSnapshotPatches: Map<string, PendingSnapshotPatch>;
  pendingSnapshotTimer: ReturnType<typeof setTimeout> | null;
  pendingSnapshotResolvers: Array<() => void>;
  baseItems: WatchlistItem[];
  baseRecentSearches: string[];
  pendingOps: WatchlistOperation[];
  pendingMigrationCandidates: WatchlistItem[];
  baseNeedsPersist: boolean;
}

const scopeWatchlistSyncs = new Map<string, ScopeWatchlistSync>();

function getScopeWatchlistSync(storageKey: string): ScopeWatchlistSync {
  let sync = scopeWatchlistSyncs.get(storageKey);
  if (!sync) {
    sync = {
      writeEpoch: 0,
      onChangedSeq: 0,
      migrationRevertSeq: 0,
      activeWrites: 0,
      migrationPersistInFlight: 0,
      migratedPredictionsConfirmed: false,
      legacyMigrationPending: false,
      legacyReadCompleted: false,
      writeChain: Promise.resolve(),
      tombstoneKeys: new Set(),
      pendingSnapshotPatches: new Map(),
      pendingSnapshotTimer: null,
      pendingSnapshotResolvers: [],
      baseItems: [],
      baseRecentSearches: [],
      pendingOps: [],
      pendingMigrationCandidates: [],
      baseNeedsPersist: false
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
  if (sync.pendingSnapshotPatches.size === 0) return [...items];
  let changed = false;
  const next = items.map(item => {
    const pending = sync.pendingSnapshotPatches.get(item.key);
    if (!pending || snapshotsEqual(item.snapshot, pending.snapshot)) return item;
    changed = true;
    return { ...item, snapshot: pending.snapshot };
  });
  return changed ? next : [...items];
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
  sync.activeWrites = 0;
  sync.migrationPersistInFlight = 0;
  sync.migratedPredictionsConfirmed = false;
  sync.legacyMigrationPending = false;
  sync.legacyReadCompleted = false;
  sync.tombstoneKeys.clear();
  sync.baseItems = [];
  sync.baseRecentSearches = [];
  sync.pendingOps = [];
  sync.pendingMigrationCandidates = [];
  sync.baseNeedsPersist = false;
}

function confirmScopeMigration(sync: ScopeWatchlistSync): void {
  sync.migratedPredictionsConfirmed = true;
  sync.legacyMigrationPending = false;
  sync.legacyReadCompleted = false;
  sync.pendingMigrationCandidates = [];
  sync.tombstoneKeys.clear();
}

function unconfirmScopeMigration(sync: ScopeWatchlistSync, incrementRevertSeq: boolean): void {
  if (incrementRevertSeq) sync.migrationRevertSeq += 1;
  sync.migratedPredictionsConfirmed = false;
  sync.legacyMigrationPending = true;
  sync.legacyReadCompleted = false;
  sync.pendingMigrationCandidates = [];
}

function mergeMissingItems(
  base: readonly WatchlistItem[],
  candidates: readonly WatchlistItem[],
  excludedKeys?: ReadonlySet<string>
): WatchlistItem[] {
  if (candidates.length === 0) return [...base];
  const seen = new Set(base.map(item => item.key));
  const appended = candidates.filter(item => {
    if (seen.has(item.key) || excludedKeys?.has(item.key)) return false;
    seen.add(item.key);
    return true;
  });
  return appended.length > 0 ? [...base, ...appended] : [...base];
}

function applyWatchlistOperation(
  items: readonly WatchlistItem[],
  searches: readonly string[],
  operation: WatchlistOperation
): { items: WatchlistItem[]; searches: string[] } {
  switch (operation.kind) {
    case 'addItem':
      return items.some(item => item.key === operation.item.key)
        ? { items: [...items], searches: [...searches] }
        : { items: [operation.item, ...items], searches: [...searches] };
    case 'removeItems': {
      const keys = new Set(operation.keys);
      return { items: items.filter(item => !keys.has(item.key)), searches: [...searches] };
    }
    case 'seedItems':
      return { items: mergeMissingItems(items, operation.items), searches: [...searches] };
    case 'addSearch': {
      const next = [
        operation.query,
        ...searches.filter(query => query.toLowerCase() !== operation.query.toLowerCase())
      ];
      return { items: [...items], searches: next.slice(0, MAX_RECENT_MARKET_SEARCHES) };
    }
    case 'clearSearches':
      return { items: [...items], searches: [] };
  }
}

function projectScopeWatchlist(sync: ScopeWatchlistSync): { items: WatchlistItem[]; recentSearches: string[] } {
  let items = sync.migratedPredictionsConfirmed
    ? [...sync.baseItems]
    : mergeMissingItems(sync.baseItems, sync.pendingMigrationCandidates, sync.tombstoneKeys);
  let recentSearches = [...sync.baseRecentSearches];
  for (const operation of sync.pendingOps) {
    ({ items, searches: recentSearches } = applyWatchlistOperation(items, recentSearches, operation));
  }
  return { items: applyPendingSnapshotsToItems(sync, items), recentSearches };
}

let lastWatchlistScope: { accountPublicKey?: string | null; networkScope?: string | null } | undefined;
let unsubScopedWatchlistStorage: StorageChangeSubscription | null = null;
let subscribedStorageKey: string | null = null;
let hydrateEpoch = 0;
let scopeResetEpoch = 0;
let snapshotPatchSeq = 0;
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
    if (nextValue === undefined || nextValue === null) {
      resetScopeWatchlistSync(sync);
      sync.legacyMigrationPending = true;
      hydrateEpoch += 1;
      scopeResetEpoch += 1;
      inFlightHydrate = null;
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
      unconfirmScopeMigration(sync, true);
      sync.baseItems = [];
      sync.baseRecentSearches = [];
      sync.baseNeedsPersist = true;
      const projected = projectScopeWatchlist(sync);
      useMarketsWatchlistStore.setState({ ...projected, hydrated: true, legacyMigrationPending: true });
      return;
    }
    // Ignore stale pre-migration echoes while a migration write is in flight.
    if (sync.migrationPersistInFlight > 0 && parsed.migratedPredictions !== true) {
      return;
    }
    sync.onChangedSeq += 1;
    const patch: Partial<MarketsWatchlistState> = { hydrated: true };
    if (parsed.migratedPredictions === true) {
      confirmScopeMigration(sync);
      patch.legacyMigrationPending = false;
    } else {
      unconfirmScopeMigration(sync, true);
      patch.legacyMigrationPending = true;
    }
    sync.baseItems = parsed.items;
    sync.baseRecentSearches = parsed.recentSearches;
    sync.baseNeedsPersist = true;
    const projected = projectScopeWatchlist(sync);
    patch.items = projected.items;
    patch.recentSearches = projected.recentSearches;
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

async function commitScopeWrite(
  storageKey: string,
  startHydrateEpoch: number,
  startWriteEpoch: number,
  request: ScopeWriteRequest,
  set: (partial: Partial<MarketsWatchlistState>) => void
): Promise<boolean> {
  const sync = getScopeWatchlistSync(storageKey);
  sync.activeWrites += 1;
  if (request.kind === 'migrate') {
    sync.migrationPersistInFlight += 1;
  }
  const startMigrationRevertSeq = sync.migrationRevertSeq;
  const previousWrite = sync.writeChain;
  let releaseWrite!: () => void;
  const writeDone = new Promise<void>(resolve => {
    releaseWrite = resolve;
  });
  sync.writeChain = previousWrite.then(
    () => writeDone,
    () => writeDone
  );
  let persisted = false;
  try {
    await previousWrite;
    await inStorageTurn(storageKey, async () => {
      const isStale = () =>
        hydrateEpoch !== startHydrateEpoch ||
        sync.writeEpoch !== startWriteEpoch ||
        useMarketsWatchlistStore.getState().storageKey !== storageKey ||
        !doesWatchlistKeyMatchActiveWallet(storageKey);
      if (isStale()) return;
      if (request.kind === 'migrate' && sync.migrationRevertSeq !== startMigrationRevertSeq) return;

      const onChangedAtRead = sync.onChangedSeq;
      let raw: unknown;
      try {
        raw = await fetchFromStorage<unknown>(storageKey);
      } catch (error) {
        if (isStale()) return;
        console.warn('Failed to read markets watchlist before persisting', error);
        return;
      }
      if (isStale()) return;
      if (request.kind === 'migrate' && sync.migrationRevertSeq !== startMigrationRevertSeq) return;

      const parsed = parsePersistedWatchlist(raw);
      const canUseDiskValues = sync.onChangedSeq === onChangedAtRead && !sync.baseNeedsPersist;

      if (
        request.kind === 'migrate' &&
        ((canUseDiskValues && parsed?.migratedPredictions === true) || sync.migratedPredictionsConfirmed)
      ) {
        confirmScopeMigration(sync);
        if (canUseDiskValues && parsed) {
          sync.baseItems = parsed.items;
          sync.baseRecentSearches = parsed.recentSearches;
          sync.baseNeedsPersist = false;
        }
        persisted = true;
        return;
      }

      let nextItems = canUseDiskValues ? (parsed?.items ?? []) : [...sync.baseItems];
      let nextSearches = canUseDiskValues ? (parsed?.recentSearches ?? []) : [...sync.baseRecentSearches];
      const diskIsAbsent = raw === null || raw === undefined;

      let resolvedMigrated: boolean;
      if (request.kind === 'migrate') {
        resolvedMigrated = true;
      } else if (!canUseDiskValues) {
        resolvedMigrated = sync.migratedPredictionsConfirmed;
      } else if (parsed !== undefined) {
        resolvedMigrated =
          parsed.migratedPredictions === true ||
          (request.kind === 'op' && request.field === 'items' && sync.legacyReadCompleted);
      } else if (diskIsAbsent) {
        resolvedMigrated =
          sync.migratedPredictionsConfirmed ||
          (request.kind === 'op' && request.field === 'items' && sync.legacyReadCompleted);
      } else {
        resolvedMigrated = false;
      }

      const activeRemovalKeys = new Set<string>(sync.tombstoneKeys);
      for (const pendingOp of sync.pendingOps) {
        if (pendingOp.kind === 'removeItems') {
          for (const key of pendingOp.keys) activeRemovalKeys.add(key);
        }
      }
      if (request.kind === 'op' && request.operation.kind === 'removeItems') {
        for (const key of request.operation.keys) activeRemovalKeys.add(key);
      }

      if (resolvedMigrated) {
        const candidates =
          request.kind === 'migrate'
            ? mergeMissingItems(sync.pendingMigrationCandidates, request.migrationItems)
            : sync.pendingMigrationCandidates;
        if (candidates.length > 0) {
          nextItems = mergeMissingItems(nextItems, candidates, activeRemovalKeys);
        }
      }

      const flushedSnapVersions = new Map<string, number>();
      if (request.kind === 'op') {
        ({ items: nextItems, searches: nextSearches } = applyWatchlistOperation(
          nextItems,
          nextSearches,
          request.operation
        ));
      } else if (request.kind === 'snapshots') {
        nextItems = nextItems.map(item => {
          const pending = sync.pendingSnapshotPatches.get(item.key);
          if (!pending) return item;
          flushedSnapVersions.set(item.key, pending.seq);
          return snapshotsEqual(item.snapshot, pending.snapshot) ? item : { ...item, snapshot: pending.snapshot };
        });
      }

      const skipPut = Boolean(
        request.kind === 'snapshots' &&
        canUseDiskValues &&
        parsed &&
        parsed.migratedPredictions === resolvedMigrated &&
        parsed.recentSearches.length === nextSearches.length &&
        parsed.recentSearches.every((search, idx) => search === nextSearches[idx]) &&
        parsed.items.length === nextItems.length &&
        parsed.items.every((diskItem, idx) => {
          const persistedItem = nextItems[idx];
          return (
            persistedItem !== undefined &&
            diskItem.key === persistedItem.key &&
            snapshotsEqual(diskItem.snapshot, persistedItem.snapshot)
          );
        })
      );

      const onChangedBeforePut = sync.onChangedSeq;
      if (!skipPut) {
        try {
          await putToStorage(
            storageKey,
            toPersisted({ items: nextItems, recentSearches: nextSearches }, resolvedMigrated)
          );
        } catch (error) {
          if (!isStale()) {
            console.warn('Failed to persist markets watchlist', error);
          }
          return;
        }
        if (isStale()) return;
      }

      persisted = true;
      if (request.kind === 'snapshots') {
        const persistedSnapByKey = new Map(
          nextItems.flatMap(item => (item.snapshot ? ([[item.key, item.snapshot]] as const) : []))
        );
        for (const [key, flushedSeq] of flushedSnapVersions.entries()) {
          const currentPending = sync.pendingSnapshotPatches.get(key);
          if (!currentPending) continue;
          if (currentPending.seq === flushedSeq) {
            sync.pendingSnapshotPatches.delete(key);
          } else {
            const flushedSnap = persistedSnapByKey.get(key);
            if (flushedSnap) currentPending.prevSnapshot = flushedSnap;
          }
        }
      }

      if (sync.onChangedSeq !== onChangedBeforePut) {
        return;
      }

      const migrationRevertedMidWrite = sync.migrationRevertSeq !== startMigrationRevertSeq;
      sync.baseItems = nextItems;
      sync.baseRecentSearches = nextSearches;
      sync.baseNeedsPersist = false;
      if (!migrationRevertedMidWrite) {
        sync.migratedPredictionsConfirmed = resolvedMigrated;
        sync.legacyMigrationPending = !resolvedMigrated;
        if (resolvedMigrated) {
          sync.pendingMigrationCandidates = [];
          sync.tombstoneKeys.clear();
        } else if (request.kind === 'op' && request.operation.kind === 'removeItems') {
          for (const key of request.operation.keys) sync.tombstoneKeys.add(key);
        }
      }
      if (request.kind === 'op' && request.operation.kind === 'removeItems') {
        for (const key of request.operation.keys) sync.pendingSnapshotPatches.delete(key);
      }
    });
  } finally {
    releaseWrite();
    sync.activeWrites = Math.max(0, sync.activeWrites - 1);
    if (request.kind === 'migrate') {
      sync.migrationPersistInFlight = Math.max(0, sync.migrationPersistInFlight - 1);
    }
    if (sync.writeEpoch === startWriteEpoch) {
      if (request.kind === 'op') {
        const index = sync.pendingOps.indexOf(request.operation);
        if (index >= 0) sync.pendingOps.splice(index, 1);
      } else if (request.kind === 'snapshots' && !persisted) {
        for (const [key, version] of request.snapshotVersions) {
          const pending = sync.pendingSnapshotPatches.get(key);
          if (pending?.seq === version) sync.pendingSnapshotPatches.delete(key);
        }
      }
      if (useMarketsWatchlistStore.getState().storageKey === storageKey) {
        const projected = projectScopeWatchlist(sync);
        set({
          ...projected,
          hydrated: true,
          legacyMigrationPending: sync.legacyMigrationPending
        });
      }
    }
  }
  return persisted;
}

async function applyWatchlistFieldWrite(
  storageKey: string,
  field: 'items' | 'recentSearches',
  operation: WatchlistOperation,
  set: (partial: Partial<MarketsWatchlistState>) => void
): Promise<boolean> {
  if (subscribedStorageKey !== storageKey) void ensureWatchlistStorageListener(storageKey);
  const sync = getScopeWatchlistSync(storageKey);
  sync.pendingOps.push(operation);
  const startHydrateEpoch = hydrateEpoch;
  const startWriteEpoch = sync.writeEpoch;
  const projected = projectScopeWatchlist(sync);
  set({ ...projected, hydrated: true, legacyMigrationPending: sync.legacyMigrationPending });
  return commitScopeWrite(storageKey, startHydrateEpoch, startWriteEpoch, { kind: 'op', field, operation }, set);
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
      const operation: WatchlistOperation = exists
        ? { kind: 'removeItems', keys: [targetKey] }
        : {
            kind: 'addItem',
            item: {
              key: targetKey,
              kind,
              id: normalizedId,
              addedAt: Date.now(),
              ...(sanitizedSnapshot ? { snapshot: sanitizedSnapshot } : {})
            }
          };
      await applyWatchlistFieldWrite(ctx.storageKey, 'items', operation, set);
      return get().items.some(item => item.key === targetKey);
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
      await applyWatchlistFieldWrite(ctx.storageKey, 'items', { kind: 'removeItems', keys: [...dropKeys] }, set);
    },

    async seedStarterWatchlist(entries) {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      const now = Date.now();
      const seedItems: WatchlistItem[] = [];
      const seen = new Set<string>();
      for (const entry of entries) {
        const normalizedId = normalizeWatchlistId(entry.kind, entry.id);
        if (!normalizedId) continue;
        const key = makeWatchlistKey(entry.kind, normalizedId);
        if (seen.has(key)) continue;
        seen.add(key);
        seedItems.push({ key, kind: entry.kind, id: normalizedId, addedAt: now });
      }
      if (seedItems.length === 0) return;
      await applyWatchlistFieldWrite(ctx.storageKey, 'items', { kind: 'seedItems', items: seedItems }, set);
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
      snapshotPatchSeq += 1;
      for (const entry of updatedEntries) {
        const existing = sync.pendingSnapshotPatches.get(entry.key);
        sync.pendingSnapshotPatches.set(entry.key, {
          snapshot: entry.snapshot,
          prevSnapshot: existing ? existing.prevSnapshot : entry.prevSnapshot,
          seq: snapshotPatchSeq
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
          const flushingSnapshotVersions = new Map(
            [...sync.pendingSnapshotPatches].map(([key, patch]) => [key, patch.seq] as const)
          );
          void commitScopeWrite(
            ctx.storageKey,
            startHydrateEpoch,
            startWriteEpoch,
            { kind: 'snapshots', snapshotVersions: flushingSnapshotVersions },
            set
          ).finally(finish);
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
      await applyWatchlistFieldWrite(ctx.storageKey, 'recentSearches', { kind: 'addSearch', query: trimmed }, set);
    },

    async clearRecentSearches() {
      const syncCtx = resolveMutationScopeSync(get);
      if (syncCtx.status === 'rejected') return;
      const ctx = syncCtx.status === 'ready' ? syncCtx : await hydrateAndValidateMutationScope(get, syncCtx);
      if (!ctx) return;
      await applyWatchlistFieldWrite(ctx.storageKey, 'recentSearches', { kind: 'clearSearches' }, set);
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
        while (!isAborted() && targetSync.activeWrites > 0) {
          await targetSync.writeChain;
        }
        if (isAborted()) return;
        const startOnChangedSeq = targetSync.onChangedSeq;
        const startMigrationRevertSeq = targetSync.migrationRevertSeq;
        let storedRaw: unknown;
        try {
          storedRaw = await fetchFromStorage<unknown>(nextStorageKey);
        } catch (error) {
          if (isAborted()) return;
          if (!targetSync.migratedPredictionsConfirmed) targetSync.legacyReadCompleted = false;
          console.warn('Failed to read markets watchlist during hydrate', error);
          return;
        }
        if (isAborted()) return;
        if (targetSync.migrationRevertSeq !== startMigrationRevertSeq) {
          unconfirmScopeMigration(targetSync, false);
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

        const items = parsed?.items ?? [];
        const recentSearches = parsed?.recentSearches ?? [];
        const migratedItems: WatchlistItem[] = [];

        if (parsed?.migratedPredictions === true || targetSync.migratedPredictionsConfirmed) {
          confirmScopeMigration(targetSync);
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
              unconfirmScopeMigration(targetSync, false);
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
                  migratedItems.push({ key, kind: 'predictions' as const, id, addedAt: now });
                }
              }
              shouldPersistMigrated = true;
            }
          } catch (error) {
            if (isAborted()) return;
            targetSync.legacyReadCompleted = false;
            console.warn('Failed to read legacy prediction watchlist during hydrate', error);
            if (targetSync.migrationRevertSeq !== startMigrationRevertSeq) {
              unconfirmScopeMigration(targetSync, false);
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
        const alreadyConfirmed = parsed?.migratedPredictions === true || targetSync.migratedPredictionsConfirmed;
        if (targetSync.onChangedSeq === startOnChangedSeq) {
          targetSync.baseItems = items;
          targetSync.baseRecentSearches = recentSearches;
          targetSync.baseNeedsPersist = false;
        }
        targetSync.pendingMigrationCandidates = alreadyConfirmed ? [] : migratedItems;

        const projectedBeforeFlag = projectScopeWatchlist(targetSync);
        const willPersistMigration =
          !alreadyConfirmed &&
          shouldPersistMigrated &&
          !legacyReadFailed &&
          (projectedBeforeFlag.items.length > 0 || projectedBeforeFlag.recentSearches.length > 0 || Boolean(parsed));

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

        const finalProjected = projectScopeWatchlist(targetSync);
        set({
          ...finalProjected,
          hydrated: true,
          legacyMigrationPending: targetSync.legacyMigrationPending
        });

        if (willPersistMigration) {
          await commitScopeWrite(
            nextStorageKey,
            startEpoch,
            startWriteEpoch,
            { kind: 'migrate', migrationItems: migratedItems },
            set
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
