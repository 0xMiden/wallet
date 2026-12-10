import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import { subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import {
  PREDICTIONS_DUST_EXPOSURE_USD,
  PREDICTIONS_PREFS_STORAGE_KEY,
  PREDICTIONS_SLIPPAGE_DEFAULT_BPS
} from './config';
import type {
  CandleBar,
  PredictionBurnerAccountSnapshot,
  PredictionMergedOrderBook,
  PredictionOutcomeMarket,
  PredictionQuestionGroup,
  PredictionSettledOutcome
} from './types';

export interface PredictionsPersistedPrefs {
  proMode: boolean;
  slippageBps: number;
  builderFeeConsentedBps: number;
  builderFeeConsentedByAddress?: Record<string, number>;
  acceptedTermsVersion?: string;
  hasRestoredBurners?: boolean;
}

const activeWsResetHooks = new Set<() => void>();

export function registerPredictionsWsResetHook(fn: () => void): () => void {
  activeWsResetHooks.add(fn);
  return () => {
    activeWsResetHooks.delete(fn);
  };
}

function hasExposureInSnapshot(snap: PredictionBurnerAccountSnapshot): boolean {
  const spotVal = Number(snap.spotUsdcUsd);
  const perpWithdrawable = Number(snap.perpWithdrawableUsd);
  const perpEq = Number(snap.perpAccountValueUsd);
  const sharesVal = Number(snap.outcomeSharesValueUsd);
  if (
    (Number.isFinite(spotVal) && spotVal > PREDICTIONS_DUST_EXPOSURE_USD) ||
    (Number.isFinite(perpWithdrawable) && perpWithdrawable > PREDICTIONS_DUST_EXPOSURE_USD) ||
    (Number.isFinite(perpEq) && perpEq > PREDICTIONS_DUST_EXPOSURE_USD) ||
    (Number.isFinite(sharesVal) && sharesVal > PREDICTIONS_DUST_EXPOSURE_USD)
  ) {
    return true;
  }
  if (snap.openOrders.length > 0) return true;
  return snap.holdings.some(h => Number(h.shares) > 0);
}

export interface PredictionsPrefsScope {
  accountPublicKey?: string | null;
  networkScope?: string | null;
}

export function buildPredictionsPrefsStorageKey(
  accountPublicKey?: string | null,
  networkScope?: string | null
): string {
  const acct = accountPublicKey?.trim().toLowerCase();
  if (!acct) return PREDICTIONS_PREFS_STORAGE_KEY;
  const net = networkScope?.trim().toLowerCase() || 'default';
  return `${PREDICTIONS_PREFS_STORAGE_KEY}:${acct}:${net}`;
}

export function computePredictionBurnerEquityUsd(
  snap: Pick<PredictionBurnerAccountSnapshot, 'spotUsdcUsd' | 'perpAccountValueUsd' | 'outcomeSharesValueUsd'>
): number {
  const spotUsd = Number(snap.spotUsdcUsd);
  const perpEq = Number(snap.perpAccountValueUsd);
  const sharesUsd = Number(snap.outcomeSharesValueUsd);
  return (
    (Number.isFinite(spotUsd) ? spotUsd : 0) +
    (Number.isFinite(perpEq) ? perpEq : 0) +
    (Number.isFinite(sharesUsd) ? sharesUsd : 0)
  );
}

function rollupExposure(snapshots: Record<number, PredictionBurnerAccountSnapshot>): {
  hasAnyExposure: boolean;
  totalExposureUsd: number;
} {
  let hasAny = false;
  let total = 0;
  for (const snap of Object.values(snapshots)) {
    if (hasExposureInSnapshot(snap)) hasAny = true;
    total += computePredictionBurnerEquityUsd(snap);
  }
  return { hasAnyExposure: hasAny, totalExposureUsd: total };
}

function remarkBurnerSnapshots(
  snapshots: Record<number, PredictionBurnerAccountSnapshot>,
  markets: PredictionOutcomeMarket[],
  settledOutcomes: Record<number, PredictionSettledOutcome>
): { nextSnapshots: Record<number, PredictionBurnerAccountSnapshot>; changed: boolean } {
  const marketByOutcome = new Map(markets.map(m => [m.outcomeId, m]));
  let changed = false;
  const nextSnapshots: Record<number, PredictionBurnerAccountSnapshot> = { ...snapshots };

  for (const [idxKey, snap] of Object.entries(snapshots)) {
    if (snap.holdings.length === 0) continue;
    let sharesValueUsd = 0;
    let snapDirty = false;
    const nextHoldings = snap.holdings.map(h => {
      const settled = settledOutcomes[h.outcomeId] ?? h.settled;
      if (settled) {
        const effPx = settled.settledPxBySide[h.side];
        const val = Number(h.shares) * Number(effPx);
        const nextValStr = Number.isFinite(val) ? val.toFixed(4) : h.marketValueUsd;
        if (Number.isFinite(val)) sharesValueUsd += val;
        if (effPx !== h.markPx || nextValStr !== h.marketValueUsd || h.settled !== settled) {
          snapDirty = true;
          return { ...h, markPx: effPx, marketValueUsd: nextValStr, settled };
        }
        return h;
      }
      const market = marketByOutcome.get(h.outcomeId);
      if (!market) {
        const val = Number(h.marketValueUsd);
        if (Number.isFinite(val)) sharesValueUsd += val;
        return h;
      }
      const livePx = h.side === 0 ? market.yesPx : market.noPx;
      const val = Number(h.shares) * Number(livePx);
      const nextValStr = Number.isFinite(val) ? val.toFixed(4) : h.marketValueUsd;
      if (Number.isFinite(val)) sharesValueUsd += val;
      if (livePx !== h.markPx || nextValStr !== h.marketValueUsd) {
        snapDirty = true;
        return { ...h, markPx: livePx, marketValueUsd: nextValStr };
      }
      return h;
    });
    const nextSharesTotalStr = sharesValueUsd.toFixed(4);
    if (snapDirty || nextSharesTotalStr !== snap.outcomeSharesValueUsd) {
      changed = true;
      nextSnapshots[Number(idxKey)] = {
        ...snap,
        holdings: nextHoldings,
        outcomeSharesValueUsd: nextSharesTotalStr
      };
    }
  }

  return { nextSnapshots, changed };
}

type PredictionsPrefKey = keyof PredictionsPersistedPrefs;

const PREF_KEYS: readonly PredictionsPrefKey[] = [
  'proMode',
  'slippageBps',
  'builderFeeConsentedBps',
  'builderFeeConsentedByAddress',
  'acceptedTermsVersion',
  'hasRestoredBurners'
];

const DEFAULT_PREFS: PredictionsPersistedPrefs = {
  proMode: false,
  slippageBps: PREDICTIONS_SLIPPAGE_DEFAULT_BPS,
  builderFeeConsentedBps: 0,
  builderFeeConsentedByAddress: {},
  acceptedTermsVersion: undefined,
  hasRestoredBurners: false
};

interface ScopePrefSyncState {
  writeEpoch: number;
  pendingWrites: number;
  onChangedSeq: number;
  lastOnChangedPrefs: PredictionsPersistedPrefs | null;
  lastMutatedSeq: Partial<Record<PredictionsPrefKey, number>>;
  dirtyPrefKeys: Set<PredictionsPrefKey>;
  pendingPatch: Partial<PredictionsPersistedPrefs>;
  writeChain: Promise<void>;
}

const scopePrefSyncs = new Map<string, ScopePrefSyncState>();

function getScopePrefSync(storageKey: string): ScopePrefSyncState {
  let sync = scopePrefSyncs.get(storageKey);
  if (!sync) {
    sync = {
      writeEpoch: 0,
      pendingWrites: 0,
      onChangedSeq: 0,
      lastOnChangedPrefs: null,
      lastMutatedSeq: {},
      dirtyPrefKeys: new Set<PredictionsPrefKey>(),
      pendingPatch: {},
      writeChain: Promise.resolve()
    };
    scopePrefSyncs.set(storageKey, sync);
  }
  return sync;
}

function normalizePredictionsAccountKey(key?: string | null): string | null {
  const trimmed = key?.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function isPredictionsWalletScopeDisallowed(expectedAccountPublicKey?: string | null): boolean {
  if (typeof useWalletStore?.getState !== 'function') return false;
  const wallet = useWalletStore.getState();
  const acct = wallet.currentAccount?.publicKey ?? null;
  if (wallet.status !== WalletStatus.Ready || !acct) return true;
  if (expectedAccountPublicKey !== undefined) {
    const normalizedExpected = normalizePredictionsAccountKey(expectedAccountPublicKey);
    const normalizedActive = normalizePredictionsAccountKey(acct);
    if (!normalizedExpected || normalizedExpected !== normalizedActive) return true;
  }
  return false;
}

function doesPredictionsScopeMatchActiveWallet(storageKey: string | null | undefined): boolean {
  if (!storageKey || storageKey === PREDICTIONS_PREFS_STORAGE_KEY) return false;
  if (typeof useWalletStore?.getState !== 'function') return true;
  const wallet = useWalletStore.getState();
  const active = normalizePredictionsAccountKey(wallet.currentAccount?.publicKey);
  if (wallet.status !== WalletStatus.Ready || !active) return false;
  return storageKey.startsWith(`${PREDICTIONS_PREFS_STORAGE_KEY}:${active}:`);
}

let activePrefsEpoch = 0;
let activePrefsMutationSeq = 0;
let prefsDiskHydratedScopeKey: string | null = null;
let extensionStorageListenerAttached = false;
let extensionStorageListenerPromise: Promise<void> | null = null;

function ensureExtensionStorageListener(): Promise<void> | undefined {
  if (extensionStorageListenerAttached || !isExtension()) return undefined;
  if (extensionStorageListenerPromise) return extensionStorageListenerPromise;

  extensionStorageListenerPromise = import('webextension-polyfill')
    .then(browserModule => {
      const browser = browserModule.default ?? browserModule;
      const onChanged = browser?.storage?.onChanged;
      if (onChanged && typeof onChanged.addListener === 'function' && !extensionStorageListenerAttached) {
        onChanged.addListener((changes, areaName) => {
          if (areaName !== 'local' || isPredictionsWalletScopeDisallowed()) return;
          const currentKey = usePredictionsStore.getState().prefsScopeKey;
          if (!doesPredictionsScopeMatchActiveWallet(currentKey) || !currentKey || !(currentKey in changes)) return;
          activePrefsMutationSeq += 1;
          const sync = getScopePrefSync(currentKey);
          sync.onChangedSeq += 1;
          const change = changes[currentKey];
          if (change?.newValue === undefined) {
            activePrefsEpoch += 1;
            sync.writeEpoch += 1;
            sync.pendingWrites = 0;
            sync.lastOnChangedPrefs = null;
            sync.dirtyPrefKeys.clear();
            sync.pendingPatch = {};
            sync.lastMutatedSeq = {};
            prefsDiskHydratedScopeKey = currentKey;
            usePredictionsStore.setState({
              prefsHydratedScopeKey: currentKey,
              ...DEFAULT_PREFS
            });
            return;
          }
          const source = isRecord(change.newValue) ? normalizePredictionsPrefs(change.newValue) : { ...DEFAULT_PREFS };
          sync.lastOnChangedPrefs = { ...source };
          const patch: Partial<PredictionsPersistedPrefs> = {};
          for (const key of PREF_KEYS) {
            if (!sync.dirtyPrefKeys.has(key)) {
              assignPrefField(patch, source, key);
            }
          }
          prefsDiskHydratedScopeKey = currentKey;
          usePredictionsStore.setState({
            prefsHydratedScopeKey: currentKey,
            ...patch
          });
        });
        extensionStorageListenerAttached = true;
      }
    })
    .catch(() => undefined)
    .finally(() => {
      extensionStorageListenerPromise = null;
    });

  return extensionStorageListenerPromise;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeConsentedByAddress(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      result[key] = val;
    }
  }
  return result;
}

function normalizePredictionsPrefs(raw: Record<string, unknown>): PredictionsPersistedPrefs {
  return {
    proMode: typeof raw.proMode === 'boolean' ? raw.proMode : false,
    slippageBps:
      typeof raw.slippageBps === 'number' && Number.isFinite(raw.slippageBps)
        ? raw.slippageBps
        : PREDICTIONS_SLIPPAGE_DEFAULT_BPS,
    builderFeeConsentedBps:
      typeof raw.builderFeeConsentedBps === 'number' && Number.isFinite(raw.builderFeeConsentedBps)
        ? raw.builderFeeConsentedBps
        : 0,
    builderFeeConsentedByAddress: normalizeConsentedByAddress(raw.builderFeeConsentedByAddress),
    acceptedTermsVersion: typeof raw.acceptedTermsVersion === 'string' ? raw.acceptedTermsVersion : undefined,
    hasRestoredBurners: typeof raw.hasRestoredBurners === 'boolean' ? raw.hasRestoredBurners : false
  };
}

function extractPrefsFromState(state: PredictionsStoreState): PredictionsPersistedPrefs {
  return {
    proMode: state.proMode,
    slippageBps: state.slippageBps,
    builderFeeConsentedBps: state.builderFeeConsentedBps,
    builderFeeConsentedByAddress: state.builderFeeConsentedByAddress,
    acceptedTermsVersion: state.acceptedTermsVersion,
    hasRestoredBurners: state.hasRestoredBurners
  };
}

function assignPrefField(
  target: Partial<PredictionsPersistedPrefs>,
  source: PredictionsPersistedPrefs,
  key: PredictionsPrefKey
): void {
  switch (key) {
    case 'proMode':
      target.proMode = source.proMode;
      break;
    case 'slippageBps':
      target.slippageBps = source.slippageBps;
      break;
    case 'builderFeeConsentedBps':
      target.builderFeeConsentedBps = source.builderFeeConsentedBps;
      break;
    case 'builderFeeConsentedByAddress':
      target.builderFeeConsentedByAddress = source.builderFeeConsentedByAddress;
      break;
    case 'acceptedTermsVersion':
      target.acceptedTermsVersion = source.acceptedTermsVersion;
      break;
    case 'hasRestoredBurners':
      target.hasRestoredBurners = source.hasRestoredBurners;
      break;
  }
}

async function persistPrefs(storageKey: string, prefs: PredictionsPersistedPrefs): Promise<boolean> {
  try {
    await getStorageProvider().set({ [storageKey]: prefs });
    return true;
  } catch {
    // Ignore storage failure in restricted environments
    return false;
  }
}

function clearSettledDirtyPrefs(
  sync: ScopePrefSyncState,
  flushedKeys: readonly PredictionsPrefKey[],
  seqSnapshot: Partial<Record<PredictionsPrefKey, number>>,
  enqueuedEpoch: number
): void {
  if (enqueuedEpoch !== sync.writeEpoch) return;
  for (const flushedKey of flushedKeys) {
    if (sync.lastMutatedSeq[flushedKey] === seqSnapshot[flushedKey]) {
      sync.dirtyPrefKeys.delete(flushedKey);
      delete sync.pendingPatch[flushedKey];
    }
  }
}

function mutateAndPersistPrefs(
  keys: readonly PredictionsPrefKey[],
  set: (
    partial: Partial<PredictionsStoreState> | ((state: PredictionsStoreState) => Partial<PredictionsStoreState>)
  ) => void,
  get: () => PredictionsStoreState,
  patch: Partial<PredictionsStoreState> | ((state: PredictionsStoreState) => Partial<PredictionsStoreState>)
): void {
  if (isPredictionsWalletScopeDisallowed()) return;
  const preState = get();
  if (preState.prefsScopeKey && !doesPredictionsScopeMatchActiveWallet(preState.prefsScopeKey)) return;
  void ensureExtensionStorageListener();
  set(patch);
  activePrefsMutationSeq += 1;
  const state = get();
  const storageKey = state.prefsScopeKey;
  if (!doesPredictionsScopeMatchActiveWallet(storageKey) || !storageKey) return;
  const sync = getScopePrefSync(storageKey);
  const callSnapshot = extractPrefsFromState(state);
  const callKeys = [...keys];
  const callSeqSnapshot: Partial<Record<PredictionsPrefKey, number>> = {};
  for (const key of callKeys) {
    sync.dirtyPrefKeys.add(key);
    sync.lastMutatedSeq[key] = activePrefsMutationSeq;
    callSeqSnapshot[key] = activePrefsMutationSeq;
    assignPrefField(sync.pendingPatch, callSnapshot, key);
  }
  const enqueuedEpoch = sync.writeEpoch;
  sync.pendingWrites += 1;
  sync.writeChain = sync.writeChain.then(async () => {
    try {
      if (enqueuedEpoch !== sync.writeEpoch || sync.dirtyPrefKeys.size === 0) {
        return;
      }
      if (!doesPredictionsScopeMatchActiveWallet(storageKey)) {
        clearSettledDirtyPrefs(sync, Array.from(sync.dirtyPrefKeys), { ...sync.lastMutatedSeq }, enqueuedEpoch);
        return;
      }
      const latestState = get();
      let base: PredictionsPersistedPrefs;
      if (
        latestState.prefsScopeKey === storageKey &&
        latestState.prefsHydratedScopeKey === storageKey &&
        prefsDiskHydratedScopeKey === storageKey
      ) {
        base = extractPrefsFromState(latestState);
      } else {
        const startOnChangedSeq = sync.onChangedSeq;
        try {
          const res = await getStorageProvider().get([storageKey]);
          if (enqueuedEpoch !== sync.writeEpoch || sync.dirtyPrefKeys.size === 0) {
            return;
          }
          if (!doesPredictionsScopeMatchActiveWallet(storageKey)) {
            clearSettledDirtyPrefs(sync, Array.from(sync.dirtyPrefKeys), { ...sync.lastMutatedSeq }, enqueuedEpoch);
            return;
          }
          if (sync.onChangedSeq !== startOnChangedSeq) {
            if (sync.lastOnChangedPrefs) {
              base = { ...sync.lastOnChangedPrefs };
            } else {
              const latestAfterGet = get();
              if (
                latestAfterGet.prefsScopeKey === storageKey &&
                latestAfterGet.prefsHydratedScopeKey === storageKey &&
                prefsDiskHydratedScopeKey === storageKey
              ) {
                base = extractPrefsFromState(latestAfterGet);
              } else {
                const raw = res?.[storageKey];
                base = isRecord(raw) ? normalizePredictionsPrefs(raw) : { ...DEFAULT_PREFS };
              }
            }
          } else {
            const raw = res?.[storageKey];
            base = isRecord(raw) ? normalizePredictionsPrefs(raw) : { ...DEFAULT_PREFS };
          }
        } catch {
          clearSettledDirtyPrefs(sync, callKeys, callSeqSnapshot, enqueuedEpoch);
          return;
        }
      }
      const seqSnapshot = { ...sync.lastMutatedSeq };
      const flushedKeys = Array.from(sync.dirtyPrefKeys);
      const nextPrefs: PredictionsPersistedPrefs = { ...base };
      const patchSource: PredictionsPersistedPrefs = { ...DEFAULT_PREFS, ...sync.pendingPatch };
      for (const dirtyKey of flushedKeys) {
        if (dirtyKey in sync.pendingPatch) {
          assignPrefField(nextPrefs, patchSource, dirtyKey);
        }
      }
      const persisted = await persistPrefs(storageKey, nextPrefs);
      if (persisted) {
        clearSettledDirtyPrefs(sync, flushedKeys, seqSnapshot, enqueuedEpoch);
      } else {
        clearSettledDirtyPrefs(sync, callKeys, callSeqSnapshot, enqueuedEpoch);
      }
    } finally {
      if (enqueuedEpoch === sync.writeEpoch) {
        sync.pendingWrites = Math.max(0, sync.pendingWrites - 1);
      }
    }
  });
}

export type PredictionsBurnerLoadError = 'no-evm-key' | 'load-failed';

export interface PredictionsStoreState {
  loaded: boolean;
  sessionEpoch: number;
  resetGeneration: number;
  burnerLoadError: PredictionsBurnerLoadError | null;
  exposureHydrated: boolean;
  hydratedAccountPublicKey: string | null;
  hydratedApiUrl: string | null;
  prefsScopeKey: string | null;
  prefsHydratedScopeKey: string | null;
  burners: PredictionsBurnerMetadata[];
  activeBurnerIndex: number;
  burnerSnapshots: Record<number, PredictionBurnerAccountSnapshot>;
  hasActiveTransfers: boolean;
  hasAnyExposure: boolean;
  totalExposureUsd: number;
  markets: PredictionOutcomeMarket[];
  marketsApiUrl: string | null;
  questionGroups: PredictionQuestionGroup[];
  settledOutcomes: Record<number, PredictionSettledOutcome>;
  orderBooks: Record<number, PredictionMergedOrderBook>;
  candles: Record<string, CandleBar[]>;
  proMode: boolean;
  slippageBps: number;
  builderFeeConsentedBps: number;
  builderFeeConsentedByAddress: Record<string, number>;
  acceptedTermsVersion?: string;
  hasRestoredBurners: boolean;
  wsStatus: 'disconnected' | 'connecting' | 'connected';
  lastMidUpdateAt: number | null;
  feedStale: boolean;
  closeOnly: boolean;
  exposureChecking: boolean;

  hydratePrefs: (scope?: PredictionsPrefsScope) => Promise<void>;
  setHydratedAccountPublicKey: (publicKey: string | null, apiUrl?: string | null) => void;
  setExposureHydrated: (hydrated: boolean) => void;
  hydrateBurners: (burners: PredictionsBurnerMetadata[]) => void;
  setActiveBurner: (index: number) => void;
  applyBurnerSnapshot: (snapshot: PredictionBurnerAccountSnapshot) => void;
  applyMarkets: (
    outcomes: PredictionOutcomeMarket[],
    groups: PredictionQuestionGroup[] | undefined,
    apiUrl: string
  ) => void;
  applySettledOutcomes: (settled: Record<number, PredictionSettledOutcome>) => void;
  applyOrderBook: (book: PredictionMergedOrderBook) => void;
  applyCandles: (key: string, bars: CandleBar[]) => void;
  setProMode: (proMode: boolean) => void;
  setSlippageBps: (slippageBps: number) => void;
  setBuilderFeeConsent: (bps: number, burnerAddress?: string) => void;
  acceptTerms: (version: string) => void;
  setHasRestoredBurners: (hasRestoredBurners: boolean) => void;
  setWsStatus: (status: 'disconnected' | 'connecting' | 'connected') => void;
  setFeedStale: (stale: boolean) => void;
  setCloseOnly: (closeOnly: boolean) => void;
  setExposureChecking: (checking: boolean) => void;
  setHasActiveTransfers: (active: boolean) => void;
  setBurnerLoadError: (err: PredictionsBurnerLoadError | null) => void;
  resetOnLock: () => void;
}

export const usePredictionsStore = create<PredictionsStoreState>()(
  subscribeWithSelector((set, get) => ({
    loaded: false,
    sessionEpoch: 0,
    resetGeneration: 0,
    burnerLoadError: null,
    exposureHydrated: false,
    hydratedAccountPublicKey: null,
    hydratedApiUrl: null,
    prefsScopeKey: null,
    prefsHydratedScopeKey: null,
    burners: [],
    activeBurnerIndex: 0,
    burnerSnapshots: {},
    hasActiveTransfers: false,
    hasAnyExposure: false,
    totalExposureUsd: 0,
    markets: [],
    marketsApiUrl: null,
    questionGroups: [],
    settledOutcomes: {},
    orderBooks: {},
    candles: {},
    proMode: false,
    slippageBps: PREDICTIONS_SLIPPAGE_DEFAULT_BPS,
    builderFeeConsentedBps: 0,
    builderFeeConsentedByAddress: {},
    acceptedTermsVersion: undefined,
    hasRestoredBurners: false,
    wsStatus: 'disconnected',
    lastMidUpdateAt: null,
    feedStale: false,
    closeOnly: false,
    exposureChecking: true,

    async hydratePrefs(scope) {
      const expectedAccountPublicKey = scope?.accountPublicKey;
      if (isPredictionsWalletScopeDisallowed(expectedAccountPublicKey)) return;
      const scopeKey = buildPredictionsPrefsStorageKey(scope?.accountPublicKey, scope?.networkScope);
      if (scopeKey === PREDICTIONS_PREFS_STORAGE_KEY) return;
      const state = get();
      if (
        state.prefsHydratedScopeKey === scopeKey &&
        prefsDiskHydratedScopeKey === scopeKey &&
        (!isExtension() || extensionStorageListenerAttached)
      ) {
        return;
      }
      if (state.prefsScopeKey !== null && state.prefsScopeKey !== scopeKey) {
        activePrefsEpoch += 1;
        prefsDiskHydratedScopeKey = null;
        set({
          prefsScopeKey: scopeKey,
          prefsHydratedScopeKey: null,
          ...DEFAULT_PREFS
        });
      } else if (state.prefsScopeKey === null) {
        set({ prefsScopeKey: scopeKey });
      }
      const startEpoch = activePrefsEpoch;
      const attachPromise = ensureExtensionStorageListener();
      if (attachPromise) {
        await attachPromise;
        if (
          activePrefsEpoch !== startEpoch ||
          get().prefsScopeKey !== scopeKey ||
          isPredictionsWalletScopeDisallowed(expectedAccountPublicKey)
        ) {
          return;
        }
      }
      const sync = getScopePrefSync(scopeKey);
      while (sync.pendingWrites > 0) {
        await sync.writeChain;
        if (
          activePrefsEpoch !== startEpoch ||
          get().prefsScopeKey !== scopeKey ||
          isPredictionsWalletScopeDisallowed(expectedAccountPublicKey)
        ) {
          return;
        }
      }
      const startOnChangedSeq = sync.onChangedSeq;
      const keySeqSnapshot = { ...sync.lastMutatedSeq };
      try {
        const res = await getStorageProvider().get([scopeKey]);
        if (
          activePrefsEpoch !== startEpoch ||
          get().prefsScopeKey !== scopeKey ||
          isPredictionsWalletScopeDisallowed(expectedAccountPublicKey)
        ) {
          return;
        }
        if (sync.onChangedSeq !== startOnChangedSeq) {
          prefsDiskHydratedScopeKey = scopeKey;
          set({ prefsHydratedScopeKey: scopeKey });
          return;
        }
        const raw = res?.[scopeKey];
        const hasStoredPrefs = isRecord(raw);
        const normalized = hasStoredPrefs ? normalizePredictionsPrefs(raw) : { ...DEFAULT_PREFS };
        const patch: Partial<PredictionsPersistedPrefs> = {};
        for (const key of PREF_KEYS) {
          if (sync.dirtyPrefKeys.has(key)) continue;
          if ((sync.lastMutatedSeq[key] ?? 0) !== (keySeqSnapshot[key] ?? 0)) continue;
          if (!hasStoredPrefs && (sync.lastMutatedSeq[key] ?? 0) > 0) continue;
          assignPrefField(patch, normalized, key);
        }
        prefsDiskHydratedScopeKey = scopeKey;
        set({
          prefsHydratedScopeKey: scopeKey,
          ...patch
        });
      } catch {
        // Mark UI scope settled without trusting unhydrated defaults on subsequent writes.
        if (
          activePrefsEpoch === startEpoch &&
          get().prefsScopeKey === scopeKey &&
          !isPredictionsWalletScopeDisallowed(expectedAccountPublicKey)
        ) {
          set({ prefsHydratedScopeKey: scopeKey });
        }
      }
    },

    setHydratedAccountPublicKey(hydratedAccountPublicKey, hydratedApiUrl) {
      set(state => {
        const nextApiUrl =
          hydratedAccountPublicKey === null
            ? null
            : hydratedApiUrl !== undefined
              ? hydratedApiUrl
              : state.hydratedApiUrl;
        const accountSwitched =
          state.hydratedAccountPublicKey !== null && state.hydratedAccountPublicKey !== hydratedAccountPublicKey;
        const apiUrlSwitched = state.hydratedApiUrl !== null && state.hydratedApiUrl !== nextApiUrl;
        return {
          hydratedAccountPublicKey,
          hydratedApiUrl: nextApiUrl,
          sessionEpoch: accountSwitched || apiUrlSwitched ? state.sessionEpoch + 1 : state.sessionEpoch
        };
      });
    },

    setExposureHydrated(exposureHydrated) {
      set({ exposureHydrated });
    },

    hydrateBurners(burners) {
      set(state => {
        const burnerAddressByIndex = new Map(burners.map(b => [b.index, b.address.toLowerCase()]));
        const nextSnapshots: Record<number, PredictionBurnerAccountSnapshot> = {};
        for (const [key, snap] of Object.entries(state.burnerSnapshots)) {
          const idx = Number(key);
          const expectedAddress = burnerAddressByIndex.get(idx);
          if (expectedAddress && (!snap.address || snap.address.toLowerCase() === expectedAddress)) {
            nextSnapshots[idx] = snap;
          }
        }
        const rollup = rollupExposure(nextSnapshots);
        const activeStillValid = burners.some(b => b.index === state.activeBurnerIndex);
        return {
          loaded: true,
          burnerLoadError: null,
          burners,
          burnerSnapshots: nextSnapshots,
          hasAnyExposure: rollup.hasAnyExposure || state.hasActiveTransfers,
          totalExposureUsd: rollup.totalExposureUsd,
          activeBurnerIndex: activeStillValid ? state.activeBurnerIndex : (burners[0]?.index ?? 0)
        };
      });
    },

    setActiveBurner(index) {
      set({ activeBurnerIndex: index });
    },

    applyBurnerSnapshot(snapshot) {
      set(state => {
        const compatibleMarkets =
          state.hydratedApiUrl && state.marketsApiUrl && state.marketsApiUrl !== state.hydratedApiUrl
            ? []
            : state.markets;
        const { nextSnapshots: remarkedIncoming } = remarkBurnerSnapshots(
          { [snapshot.burnerIndex]: snapshot },
          compatibleMarkets,
          state.settledOutcomes
        );
        const remarkedSnapshot = remarkedIncoming[snapshot.burnerIndex] ?? snapshot;
        const nextSnapshots = { ...state.burnerSnapshots, [snapshot.burnerIndex]: remarkedSnapshot };
        const rollup = rollupExposure(nextSnapshots);
        return {
          loaded: true,
          burnerSnapshots: nextSnapshots,
          hasAnyExposure: rollup.hasAnyExposure || state.hasActiveTransfers,
          totalExposureUsd: rollup.totalExposureUsd
        };
      });
    },

    applyMarkets(markets, questionGroups, apiUrl) {
      set(state => {
        const { nextSnapshots, changed } = remarkBurnerSnapshots(state.burnerSnapshots, markets, state.settledOutcomes);
        if (!changed) {
          return {
            markets,
            marketsApiUrl: apiUrl,
            questionGroups: questionGroups ?? state.questionGroups
          };
        }

        const rollup = rollupExposure(nextSnapshots);
        return {
          markets,
          marketsApiUrl: apiUrl,
          questionGroups: questionGroups ?? state.questionGroups,
          burnerSnapshots: nextSnapshots,
          hasAnyExposure: rollup.hasAnyExposure || state.hasActiveTransfers,
          totalExposureUsd: rollup.totalExposureUsd
        };
      });
    },

    applySettledOutcomes(settled) {
      if (Object.keys(settled).length === 0) return;
      set(state => {
        const settledOutcomes = { ...state.settledOutcomes, ...settled };
        const compatibleMarkets =
          state.hydratedApiUrl && state.marketsApiUrl && state.marketsApiUrl !== state.hydratedApiUrl
            ? []
            : state.markets;
        const { nextSnapshots, changed } = remarkBurnerSnapshots(
          state.burnerSnapshots,
          compatibleMarkets,
          settledOutcomes
        );
        if (!changed) {
          return { settledOutcomes };
        }
        const rollup = rollupExposure(nextSnapshots);
        return {
          settledOutcomes,
          burnerSnapshots: nextSnapshots,
          hasAnyExposure: rollup.hasAnyExposure || state.hasActiveTransfers,
          totalExposureUsd: rollup.totalExposureUsd
        };
      });
    },

    applyOrderBook(book) {
      set(state => ({
        orderBooks: { ...state.orderBooks, [book.outcomeId]: book },
        lastMidUpdateAt: Date.now(),
        feedStale: false
      }));
    },

    applyCandles(key, bars) {
      set(state => ({
        candles: { ...state.candles, [key]: bars }
      }));
    },

    setProMode(proMode) {
      mutateAndPersistPrefs(['proMode'], set, get, { proMode });
    },

    setSlippageBps(slippageBps) {
      mutateAndPersistPrefs(['slippageBps'], set, get, { slippageBps });
    },

    setBuilderFeeConsent(builderFeeConsentedBps, burnerAddress) {
      mutateAndPersistPrefs(
        burnerAddress ? ['builderFeeConsentedBps', 'builderFeeConsentedByAddress'] : ['builderFeeConsentedBps'],
        set,
        get,
        state => ({
          builderFeeConsentedBps,
          builderFeeConsentedByAddress: burnerAddress
            ? { ...state.builderFeeConsentedByAddress, [burnerAddress.toLowerCase()]: builderFeeConsentedBps }
            : state.builderFeeConsentedByAddress
        })
      );
    },

    acceptTerms(acceptedTermsVersion) {
      mutateAndPersistPrefs(['acceptedTermsVersion'], set, get, { acceptedTermsVersion });
    },

    setHasRestoredBurners(hasRestoredBurners) {
      mutateAndPersistPrefs(['hasRestoredBurners'], set, get, { hasRestoredBurners });
    },

    setWsStatus(wsStatus) {
      set({ wsStatus });
    },

    setFeedStale(feedStale) {
      set({ feedStale });
    },

    setCloseOnly(closeOnly) {
      set({ closeOnly });
    },

    setExposureChecking(exposureChecking) {
      set({ exposureChecking });
    },

    setHasActiveTransfers(hasActiveTransfers) {
      set(state => ({
        hasActiveTransfers,
        hasAnyExposure: rollupExposure(state.burnerSnapshots).hasAnyExposure || hasActiveTransfers
      }));
    },

    setBurnerLoadError(burnerLoadError) {
      set({ burnerLoadError });
    },

    resetOnLock() {
      activePrefsEpoch += 1;
      activePrefsMutationSeq += 1;
      prefsDiskHydratedScopeKey = null;
      for (const sync of scopePrefSyncs.values()) {
        sync.writeEpoch += 1;
        sync.pendingWrites = 0;
        sync.onChangedSeq = 0;
        sync.dirtyPrefKeys.clear();
        sync.pendingPatch = {};
        sync.lastMutatedSeq = {};
      }
      for (const hook of activeWsResetHooks) {
        try {
          hook();
        } catch {
          // Ignore teardown errors
        }
      }
      set(state => ({
        loaded: false,
        sessionEpoch: state.sessionEpoch + 1,
        resetGeneration: state.resetGeneration + 1,
        burnerLoadError: null,
        exposureHydrated: false,
        hydratedAccountPublicKey: null,
        hydratedApiUrl: null,
        burners: [],
        activeBurnerIndex: 0,
        burnerSnapshots: {},
        markets: [],
        marketsApiUrl: null,
        questionGroups: [],
        hasActiveTransfers: false,
        hasAnyExposure: false,
        totalExposureUsd: 0,
        settledOutcomes: {},
        orderBooks: {},
        candles: {},
        proMode: false,
        slippageBps: PREDICTIONS_SLIPPAGE_DEFAULT_BPS,
        builderFeeConsentedBps: 0,
        builderFeeConsentedByAddress: {},
        acceptedTermsVersion: undefined,
        hasRestoredBurners: false,
        prefsScopeKey: null,
        prefsHydratedScopeKey: null,
        wsStatus: 'disconnected',
        lastMidUpdateAt: null,
        feedStale: false,
        exposureChecking: true
      }));
    }
  }))
);

if (typeof useWalletStore?.subscribe === 'function') {
  useWalletStore.subscribe(
    state => state.status,
    status => {
      if (status !== WalletStatus.Ready) {
        usePredictionsStore.getState().resetOnLock();
      }
    }
  );
  useWalletStore.subscribe(
    state => state.currentAccount?.publicKey ?? null,
    () => {
      usePredictionsStore.getState().resetOnLock();
    }
  );
}

onStorageCleared(() => {
  usePredictionsStore.getState().resetOnLock();
});

if (typeof subscribeEffectiveEndpoints === 'function') {
  subscribeEffectiveEndpoints(() => {
    usePredictionsStore.getState().resetOnLock();
  });
}

void ensureExtensionStorageListener();
