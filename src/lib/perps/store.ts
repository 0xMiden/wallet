import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import { readVaultMarkerFingerprint } from 'lib/miden/back/safe-storage';
import { inStorageTurn } from 'lib/miden/front/storage';
import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import { subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import { PERPS_DUST_EXPOSURE_USD, PERPS_PREFS_STORAGE_KEY, PERPS_SLIPPAGE_DEFAULT_BPS } from './config';
import type { CandleBar, L2BookSnapshot, PerpsBurnerAccountSnapshot, PerpsMarket } from './types';

export interface PerpsPersistedPrefs {
  proMode: boolean;
  slippageBps: number;
  builderFeeConsentedBps: number;
  builderFeeConsentedByAddress?: Record<string, number>;
  acceptedTermsVersion?: string;
  hasRestoredBurners?: boolean;
}

let perpsLockEpoch = 0;
let perpsExposureResetEpoch = 0;

/** Returns a monotonic epoch incremented whenever Perps store resets on lock or account switch. */
export function getPerpsLockEpoch(): number {
  return perpsLockEpoch;
}

export function getPerpsExposureResetEpoch(): number {
  return perpsExposureResetEpoch;
}

const activeWsResetHooks = new Set<() => void>();

export function registerPerpsWsResetHook(fn: () => void): () => void {
  activeWsResetHooks.add(fn);
  return () => {
    activeWsResetHooks.delete(fn);
  };
}

function hasExposureInSnapshot(snap: PerpsBurnerAccountSnapshot): boolean {
  const perpVal = Number(snap.accountValueUsd);
  const spotVal = Number(snap.spotUsdcUsd);
  if (
    (Number.isFinite(perpVal) && perpVal > PERPS_DUST_EXPOSURE_USD) ||
    (Number.isFinite(spotVal) && spotVal > PERPS_DUST_EXPOSURE_USD)
  ) {
    return true;
  }
  if (snap.openOrders.length > 0) return true;
  const positions = snap.clearinghouse?.assetPositions ?? [];
  return positions.some(p => Math.abs(Number(p.position.szi)) > 0);
}

function rollupExposure(snapshots: Record<number, PerpsBurnerAccountSnapshot>): {
  hasAnyExposure: boolean;
  totalExposureUsd: number;
} {
  let hasAny = false;
  let total = 0;
  for (const snap of Object.values(snapshots)) {
    if (hasExposureInSnapshot(snap)) hasAny = true;
    const eq = Number(snap.accountValueUsd);
    const sp = Number(snap.spotUsdcUsd);
    if (Number.isFinite(eq)) total += eq;
    if (Number.isFinite(sp)) total += sp;
  }
  return { hasAnyExposure: hasAny, totalExposureUsd: total };
}

type PerpsPrefKey = keyof PerpsPersistedPrefs;

interface PerpsPrefsSnapshot {
  proMode: boolean;
  slippageBps: number;
  builderFeeConsentedBps: number;
  builderFeeConsentedByAddress: Record<string, number>;
  acceptedTermsVersion: string | undefined;
  hasRestoredBurners: boolean;
}

const DEFAULT_PERPS_PREFS: PerpsPrefsSnapshot = {
  proMode: false,
  slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
  builderFeeConsentedBps: 0,
  builderFeeConsentedByAddress: {},
  acceptedTermsVersion: undefined,
  hasRestoredBurners: false
};

let confirmedPrefs: PerpsPrefsSnapshot = { ...DEFAULT_PERPS_PREFS };

const PERPS_PREF_KEYS: readonly PerpsPrefKey[] = [
  'proMode',
  'slippageBps',
  'builderFeeConsentedBps',
  'builderFeeConsentedByAddress',
  'acceptedTermsVersion',
  'hasRestoredBurners'
];

let prefsDiskHydrated = false;
let prefsResetEpoch = 0;
let prefsWalletFingerprint: Promise<string | null | undefined> | undefined;

function capturePrefsWalletFingerprint(): Promise<string | null | undefined> {
  if (!prefsWalletFingerprint) {
    const read: Promise<string | null | undefined> = readVaultMarkerFingerprint().catch(() => {
      if (prefsWalletFingerprint === read) prefsWalletFingerprint = undefined;
      return undefined;
    });
    prefsWalletFingerprint = read;
  }
  return prefsWalletFingerprint;
}

function isPerpsWalletScopeDisallowed(): boolean {
  if (typeof useWalletStore?.getState !== 'function') return false;
  const wallet = useWalletStore.getState();
  const acct = wallet.currentAccount?.publicKey ?? null;
  return wallet.status !== WalletStatus.Ready || !acct;
}
let prefsMutationSeq = 0;
let prefsOnChangedSeq = 0;
const lastMutatedSeq: Record<PerpsPrefKey, number> = {
  proMode: 0,
  slippageBps: 0,
  builderFeeConsentedBps: 0,
  builderFeeConsentedByAddress: 0,
  acceptedTermsVersion: 0,
  hasRestoredBurners: 0
};
const dirtyPrefKeys = new Set<PerpsPrefKey>();
const pendingPrefPatch: Partial<PerpsPrefsSnapshot> = {};
let prefsWriteChain: Promise<void> = Promise.resolve();
let pendingPrefsWrites = 0;

function resetPerpsPrefSyncState(): void {
  prefsResetEpoch += 1;
  pendingPrefsWrites = 0;
  dirtyPrefKeys.clear();
  confirmedPrefs = { ...DEFAULT_PERPS_PREFS };
  for (const key of PERPS_PREF_KEYS) {
    delete pendingPrefPatch[key];
    lastMutatedSeq[key] = 0;
  }
}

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
          if (areaName === 'local' && PERPS_PREFS_STORAGE_KEY in changes && !isPerpsWalletScopeDisallowed()) {
            prefsOnChangedSeq += 1;
            const change = changes[PERPS_PREFS_STORAGE_KEY];
            if (change?.newValue === undefined) {
              resetPerpsPrefSyncState();
              prefsDiskHydrated = true;
              usePerpsStore.setState({ ...DEFAULT_PERPS_PREFS, prefsHydrated: true });
            } else {
              const normalized = normalizeStoredPrefs(change.newValue);
              const patch: Partial<PerpsPrefsSnapshot> = {};
              confirmedPrefs = normalized;
              for (const key of PERPS_PREF_KEYS) {
                if (!dirtyPrefKeys.has(key)) {
                  assignPrefField(patch, normalized, key);
                }
              }
              prefsDiskHydrated = true;
              usePerpsStore.setState({ ...patch, prefsHydrated: true });
            }
          }
        });
        extensionStorageListenerAttached = true;
      }
    })
    .catch(() => {
      // Allow retry on transient import/listener failure
    })
    .finally(() => {
      extensionStorageListenerPromise = null;
    });

  return extensionStorageListenerPromise;
}

function extractPrefsFromState(state: PerpsStoreState): PerpsPrefsSnapshot {
  return {
    proMode: state.proMode,
    slippageBps: state.slippageBps,
    builderFeeConsentedBps: state.builderFeeConsentedBps,
    builderFeeConsentedByAddress: state.builderFeeConsentedByAddress,
    acceptedTermsVersion: state.acceptedTermsVersion,
    hasRestoredBurners: state.hasRestoredBurners
  };
}

function normalizeStoredPrefs(raw: unknown): PerpsPrefsSnapshot {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_PERPS_PREFS, builderFeeConsentedByAddress: {} };
  }
  const prefs = raw as Partial<PerpsPersistedPrefs>;
  const byAddress: Record<string, number> = {};
  if (prefs.builderFeeConsentedByAddress && typeof prefs.builderFeeConsentedByAddress === 'object') {
    for (const [k, v] of Object.entries(prefs.builderFeeConsentedByAddress)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        byAddress[k.toLowerCase()] = v;
      }
    }
  }
  return {
    proMode: typeof prefs.proMode === 'boolean' ? prefs.proMode : DEFAULT_PERPS_PREFS.proMode,
    slippageBps: typeof prefs.slippageBps === 'number' ? prefs.slippageBps : DEFAULT_PERPS_PREFS.slippageBps,
    builderFeeConsentedBps:
      typeof prefs.builderFeeConsentedBps === 'number'
        ? prefs.builderFeeConsentedBps
        : DEFAULT_PERPS_PREFS.builderFeeConsentedBps,
    builderFeeConsentedByAddress: byAddress,
    acceptedTermsVersion:
      typeof prefs.acceptedTermsVersion === 'string'
        ? prefs.acceptedTermsVersion
        : DEFAULT_PERPS_PREFS.acceptedTermsVersion,
    hasRestoredBurners:
      typeof prefs.hasRestoredBurners === 'boolean' ? prefs.hasRestoredBurners : DEFAULT_PERPS_PREFS.hasRestoredBurners
  };
}

function assignPrefField(target: Partial<PerpsPrefsSnapshot>, source: PerpsPrefsSnapshot, key: PerpsPrefKey): void {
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
      target.builderFeeConsentedByAddress = { ...source.builderFeeConsentedByAddress };
      break;
    case 'acceptedTermsVersion':
      target.acceptedTermsVersion = source.acceptedTermsVersion;
      break;
    case 'hasRestoredBurners':
      target.hasRestoredBurners = source.hasRestoredBurners;
      break;
  }
}

async function persistPrefs(prefs: PerpsPersistedPrefs): Promise<boolean> {
  try {
    await getStorageProvider().set({ [PERPS_PREFS_STORAGE_KEY]: prefs });
    return true;
  } catch {
    // Ignore storage failure in restricted environments
    return false;
  }
}

async function readStoredPrefs(): Promise<PerpsPrefsSnapshot | undefined> {
  try {
    const res = await getStorageProvider().get([PERPS_PREFS_STORAGE_KEY]);
    return normalizeStoredPrefs(res?.[PERPS_PREFS_STORAGE_KEY]);
  } catch {
    return undefined;
  }
}

function restoreInitiatingPref(
  key: PerpsPrefKey,
  callSeq: number,
  enqueuedEpoch: number,
  recovery: PerpsPrefsSnapshot | undefined
): void {
  if (enqueuedEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return;
  if (!dirtyPrefKeys.has(key) || lastMutatedSeq[key] !== callSeq) return;
  const source = recovery ?? confirmedPrefs;
  const patch: Partial<PerpsPrefsSnapshot> = {};
  assignPrefField(patch, source, key);
  assignPrefField(confirmedPrefs, source, key);
  dirtyPrefKeys.delete(key);
  delete pendingPrefPatch[key];
  usePerpsStore.setState(patch);
}

function clearSettledDirtyPrefs(
  flushedKeys: readonly PerpsPrefKey[],
  seqSnapshot: Partial<Record<PerpsPrefKey, number>>,
  enqueuedEpoch: number
): void {
  if (enqueuedEpoch !== prefsResetEpoch) return;
  for (const flushedKey of flushedKeys) {
    if (lastMutatedSeq[flushedKey] === seqSnapshot[flushedKey]) {
      dirtyPrefKeys.delete(flushedKey);
      delete pendingPrefPatch[flushedKey];
    }
  }
}

function mutateAndPersistPref(
  key: PerpsPrefKey,
  patch: Partial<PerpsPrefsSnapshot>,
  set: (partial: Partial<PerpsStoreState>) => void,
  get: () => PerpsStoreState
): void {
  if (isPerpsWalletScopeDisallowed()) return;
  set(patch);
  const callSeq = ++prefsMutationSeq;
  lastMutatedSeq[key] = callSeq;
  dirtyPrefKeys.add(key);
  assignPrefField(pendingPrefPatch, extractPrefsFromState(get()), key);
  void ensureExtensionStorageListener();

  const enqueuedEpoch = prefsResetEpoch;
  const originatingWallet = capturePrefsWalletFingerprint();
  pendingPrefsWrites += 1;
  prefsWriteChain = prefsWriteChain
    .then(async () => {
      const expectedWallet = await originatingWallet;
      if (enqueuedEpoch !== prefsResetEpoch || dirtyPrefKeys.size === 0) return;
      if (isPerpsWalletScopeDisallowed()) {
        clearSettledDirtyPrefs(Array.from(dirtyPrefKeys), { ...lastMutatedSeq }, enqueuedEpoch);
        return;
      }
      if (expectedWallet === undefined) {
        restoreInitiatingPref(key, callSeq, enqueuedEpoch, undefined);
        return;
      }

      await inStorageTurn(PERPS_PREFS_STORAGE_KEY, async () => {
        if (enqueuedEpoch !== prefsResetEpoch || dirtyPrefKeys.size === 0) return;
        if (isPerpsWalletScopeDisallowed()) {
          clearSettledDirtyPrefs(Array.from(dirtyPrefKeys), { ...lastMutatedSeq }, enqueuedEpoch);
          return;
        }

        const startOnChangedSeq = prefsOnChangedSeq;
        const readSnapshot = await readStoredPrefs();
        if (enqueuedEpoch !== prefsResetEpoch || dirtyPrefKeys.size === 0) return;
        if (isPerpsWalletScopeDisallowed()) {
          clearSettledDirtyPrefs(Array.from(dirtyPrefKeys), { ...lastMutatedSeq }, enqueuedEpoch);
          return;
        }
        if (!readSnapshot) {
          restoreInitiatingPref(key, callSeq, enqueuedEpoch, undefined);
          return;
        }

        // A different realm can still look Ready when it receives the turn after a storage wipe.
        const currentWallet = await readVaultMarkerFingerprint();
        if (enqueuedEpoch !== prefsResetEpoch || dirtyPrefKeys.size === 0) return;
        if (isPerpsWalletScopeDisallowed()) {
          clearSettledDirtyPrefs(Array.from(dirtyPrefKeys), { ...lastMutatedSeq }, enqueuedEpoch);
          return;
        }
        if (expectedWallet === null || currentWallet !== expectedWallet) {
          get().resetPrefs();
          return;
        }

        if (prefsOnChangedSeq === startOnChangedSeq) confirmedPrefs = readSnapshot;

        const seqSnapshot = { ...lastMutatedSeq };
        const flushedKeys = Array.from(dirtyPrefKeys);
        const nextPrefs: PerpsPrefsSnapshot = { ...confirmedPrefs };
        const patchSource: PerpsPrefsSnapshot = { ...DEFAULT_PERPS_PREFS, ...pendingPrefPatch };
        for (const dirtyKey of flushedKeys) {
          if (dirtyKey in pendingPrefPatch) {
            assignPrefField(nextPrefs, patchSource, dirtyKey);
          }
        }

        const persisted = await persistPrefs(nextPrefs);
        if (persisted) {
          if (enqueuedEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return;
          confirmedPrefs = nextPrefs;
          clearSettledDirtyPrefs(flushedKeys, seqSnapshot, enqueuedEpoch);
          return;
        }

        if (enqueuedEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return;
        const recoverySeq = prefsOnChangedSeq;
        const recovery = await readStoredPrefs();
        restoreInitiatingPref(key, callSeq, enqueuedEpoch, prefsOnChangedSeq === recoverySeq ? recovery : undefined);
      });
    })
    .catch(() => restoreInitiatingPref(key, callSeq, enqueuedEpoch, undefined))
    .finally(() => {
      if (enqueuedEpoch === prefsResetEpoch) {
        pendingPrefsWrites = Math.max(0, pendingPrefsWrites - 1);
      }
    });
}

export type PerpsBurnerLoadError = 'no-evm-key' | 'load-failed';

export interface PerpsMidsSource {
  readonly apiUrl: string;
  readonly wsUrl: string;
}

export interface PerpsStoreState {
  loaded: boolean;
  prefsHydrated: boolean;
  burnerLoadError: PerpsBurnerLoadError | null;
  exposureHydrated: boolean;
  hydratedAccountPublicKey: string | null;
  hydratedApiUrl: string | null;
  burners: PerpsBurnerMetadata[];
  activeBurnerIndex: number;
  burnerSnapshots: Record<number, PerpsBurnerAccountSnapshot>;
  hasActiveTransfers: boolean;
  hasAnyExposure: boolean;
  totalExposureUsd: number;
  markets: PerpsMarket[];
  marketsApiUrl: string | null;
  mids: Record<string, string>;
  midsSource: PerpsMidsSource | null;
  orderBooks: Record<string, L2BookSnapshot>;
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

  hydratePrefs: () => Promise<boolean>;
  resetPrefs: () => void;
  setHydratedAccountPublicKey: (publicKey: string | null, apiUrl?: string | null) => void;
  setExposureHydrated: (hydrated: boolean) => void;
  hydrateBurners: (burners: PerpsBurnerMetadata[]) => void;
  setActiveBurner: (index: number) => void;
  applyBurnerSnapshot: (snapshot: PerpsBurnerAccountSnapshot) => void;
  applyMarkets: (markets: PerpsMarket[], apiUrl: string) => void;
  applyMids: (mids: Record<string, string>, source: PerpsMidsSource) => void;
  applyOrderBook: (book: L2BookSnapshot) => void;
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
  setBurnerLoadError: (err: PerpsBurnerLoadError | null) => void;
  resetOnLock: () => void;
}

export const usePerpsStore = create<PerpsStoreState>()(
  subscribeWithSelector((set, get) => ({
    loaded: false,
    prefsHydrated: false,
    burnerLoadError: null,
    exposureHydrated: false,
    hydratedAccountPublicKey: null,
    hydratedApiUrl: null,
    burners: [],
    activeBurnerIndex: 0,
    burnerSnapshots: {},
    hasActiveTransfers: false,
    hasAnyExposure: false,
    totalExposureUsd: 0,
    markets: [],
    marketsApiUrl: null,
    mids: {},
    midsSource: null,
    orderBooks: {},
    candles: {},
    proMode: false,
    slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
    builderFeeConsentedBps: 0,
    builderFeeConsentedByAddress: {},
    acceptedTermsVersion: undefined,
    hasRestoredBurners: false,
    wsStatus: 'disconnected',
    lastMidUpdateAt: null,
    feedStale: false,
    closeOnly: false,
    exposureChecking: true,

    async hydratePrefs() {
      if (isPerpsWalletScopeDisallowed()) return false;
      void capturePrefsWalletFingerprint();
      const resetEpoch = prefsResetEpoch;
      const attachPromise = ensureExtensionStorageListener();
      if (attachPromise) {
        await attachPromise;
        if (resetEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return false;
      }
      while (pendingPrefsWrites > 0) {
        await prefsWriteChain;
        if (resetEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return false;
      }
      const seqSnapshot = { ...lastMutatedSeq };

      const startOnChangedSeq = prefsOnChangedSeq;
      try {
        const res = await getStorageProvider().get([PERPS_PREFS_STORAGE_KEY]);
        if (resetEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return false;
        if (prefsOnChangedSeq !== startOnChangedSeq) {
          prefsDiskHydrated = true;
          set({ prefsHydrated: true });
        } else {
          const raw = res?.[PERPS_PREFS_STORAGE_KEY];
          const hasStoredPrefs = raw !== null && raw !== undefined && typeof raw === 'object';
          const normalized = normalizeStoredPrefs(raw);
          const patch: Partial<PerpsPrefsSnapshot> = {};
          for (const key of PERPS_PREF_KEYS) {
            if (lastMutatedSeq[key] !== seqSnapshot[key]) continue;
            if (!hasStoredPrefs && !prefsDiskHydrated && lastMutatedSeq[key] > 0) continue;
            assignPrefField(patch, normalized, key);
            assignPrefField(confirmedPrefs, normalized, key);
          }
          prefsDiskHydrated = true;
          set({ ...patch, prefsHydrated: true });
        }
        while (pendingPrefsWrites > 0) {
          await prefsWriteChain;
          if (resetEpoch !== prefsResetEpoch || isPerpsWalletScopeDisallowed()) return false;
        }
        return true;
      } catch {
        // Settle UI readiness without trusting unhydrated defaults on subsequent writes.
        if (resetEpoch === prefsResetEpoch && !isPerpsWalletScopeDisallowed()) {
          set({ prefsHydrated: true });
        }
        return false;
      }
    },

    resetPrefs() {
      resetPerpsPrefSyncState();
      prefsDiskHydrated = false;
      set({ ...DEFAULT_PERPS_PREFS, prefsHydrated: false });
    },

    setHydratedAccountPublicKey(hydratedAccountPublicKey, hydratedApiUrl) {
      set(state => ({
        hydratedAccountPublicKey,
        hydratedApiUrl:
          hydratedAccountPublicKey === null
            ? null
            : hydratedApiUrl !== undefined
              ? hydratedApiUrl
              : state.hydratedApiUrl
      }));
    },

    setExposureHydrated(exposureHydrated) {
      set({ exposureHydrated });
    },

    hydrateBurners(burners) {
      set(state => {
        const burnerAddressByIndex = new Map(burners.map(b => [b.index, b.address.toLowerCase()]));
        const nextSnapshots: Record<number, PerpsBurnerAccountSnapshot> = {};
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
        const nextSnapshots = { ...state.burnerSnapshots, [snapshot.burnerIndex]: snapshot };
        const rollup = rollupExposure(nextSnapshots);
        return {
          loaded: true,
          burnerSnapshots: nextSnapshots,
          hasAnyExposure: rollup.hasAnyExposure || state.hasActiveTransfers,
          totalExposureUsd: rollup.totalExposureUsd
        };
      });
    },

    applyMarkets(markets, apiUrl) {
      if (typeof apiUrl !== 'string' || apiUrl === '') return;
      set({ markets, marketsApiUrl: apiUrl });
    },

    applyMids(mids, source) {
      set(state => ({
        mids:
          state.midsSource?.apiUrl === source.apiUrl && state.midsSource?.wsUrl === source.wsUrl
            ? { ...state.mids, ...mids }
            : { ...mids },
        midsSource: source,
        lastMidUpdateAt: Date.now(),
        feedStale: false
      }));
    },

    applyOrderBook(book) {
      set(state => ({
        orderBooks: { ...state.orderBooks, [book.coin]: book }
      }));
    },

    applyCandles(key, bars) {
      set(state => ({
        candles: { ...state.candles, [key]: bars }
      }));
    },

    setProMode(proMode) {
      mutateAndPersistPref('proMode', { proMode }, set, get);
    },

    setSlippageBps(slippageBps) {
      mutateAndPersistPref('slippageBps', { slippageBps }, set, get);
    },

    setBuilderFeeConsent(builderFeeConsentedBps, burnerAddress) {
      if (burnerAddress) {
        const nextMap = {
          ...get().builderFeeConsentedByAddress,
          [burnerAddress.toLowerCase()]: builderFeeConsentedBps
        };
        mutateAndPersistPref('builderFeeConsentedBps', { builderFeeConsentedBps }, set, get);
        mutateAndPersistPref(
          'builderFeeConsentedByAddress',
          { builderFeeConsentedBps, builderFeeConsentedByAddress: nextMap },
          set,
          get
        );
        return;
      }
      mutateAndPersistPref('builderFeeConsentedBps', { builderFeeConsentedBps }, set, get);
    },

    acceptTerms(acceptedTermsVersion) {
      mutateAndPersistPref('acceptedTermsVersion', { acceptedTermsVersion }, set, get);
    },

    setHasRestoredBurners(hasRestoredBurners) {
      mutateAndPersistPref('hasRestoredBurners', { hasRestoredBurners }, set, get);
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
      perpsLockEpoch += 1;
      for (const hook of activeWsResetHooks) {
        try {
          hook();
        } catch {
          // Ignore teardown errors
        }
      }
      set({
        loaded: false,
        burnerLoadError: null,
        exposureHydrated: false,
        hydratedAccountPublicKey: null,
        hydratedApiUrl: null,
        burners: [],
        activeBurnerIndex: 0,
        burnerSnapshots: {},
        hasActiveTransfers: false,
        hasAnyExposure: false,
        totalExposureUsd: 0,
        markets: [],
        marketsApiUrl: null,
        mids: {},
        midsSource: null,
        orderBooks: {},
        candles: {},
        wsStatus: 'disconnected',
        lastMidUpdateAt: null,
        feedStale: false,
        exposureChecking: true
      });
    }
  }))
);

if (typeof useWalletStore?.subscribe === 'function') {
  useWalletStore.subscribe(
    state => state.status,
    status => {
      if (status !== WalletStatus.Ready) {
        prefsWalletFingerprint = undefined;
        usePerpsStore.getState().resetOnLock();
        usePerpsStore.getState().resetPrefs();
      }
    }
  );
  useWalletStore.subscribe(
    state => state.currentAccount?.publicKey ?? null,
    acct => {
      usePerpsStore.getState().resetOnLock();
      if (!acct || useWalletStore.getState().status !== WalletStatus.Ready) {
        prefsWalletFingerprint = undefined;
        usePerpsStore.getState().resetPrefs();
      }
    }
  );
}

function resetPerpsExposure(): void {
  perpsExposureResetEpoch += 1;
  usePerpsStore.getState().resetOnLock();
}

onStorageCleared(() => {
  resetPerpsExposure();
  usePerpsStore.getState().resetPrefs();
  if (!isPerpsWalletScopeDisallowed()) {
    prefsDiskHydrated = true;
    usePerpsStore.setState({ prefsHydrated: true });
  }
});
if (typeof subscribeEffectiveEndpoints === 'function') {
  subscribeEffectiveEndpoints(resetPerpsExposure);
}
void ensureExtensionStorageListener();
