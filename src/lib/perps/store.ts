import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import type { PerpsBurnerMetadata } from 'lib/miden/perps-key/derive';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { WalletStatus } from 'lib/shared/types';
import { useWalletStore } from 'lib/store';

import { PERPS_DUST_EXPOSURE_USD, PERPS_PREFS_STORAGE_KEY, PERPS_SLIPPAGE_DEFAULT_BPS } from './config';
import type { CandleBar, L2BookSnapshot, PerpsBurnerAccountSnapshot, PerpsMarket } from './types';

export interface PerpsPersistedPrefs {
  proMode: boolean;
  slippageBps: number;
  builderFeeConsentedBps: number;
  acceptedTermsVersion?: string;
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

async function persistPrefs(prefs: PerpsPersistedPrefs): Promise<void> {
  try {
    await getStorageProvider().set({ [PERPS_PREFS_STORAGE_KEY]: prefs });
  } catch {
    // Ignore storage failure in restricted environments
  }
}

export type PerpsBurnerLoadError = 'no-evm-key' | 'load-failed';

export interface PerpsStoreState {
  loaded: boolean;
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
  mids: Record<string, string>;
  orderBooks: Record<string, L2BookSnapshot>;
  candles: Record<string, CandleBar[]>;
  proMode: boolean;
  slippageBps: number;
  builderFeeConsentedBps: number;
  acceptedTermsVersion?: string;
  wsStatus: 'disconnected' | 'connecting' | 'connected';
  lastMidUpdateAt: number | null;
  feedStale: boolean;
  closeOnly: boolean;
  exposureChecking: boolean;

  hydratePrefs: () => Promise<void>;
  setHydratedAccountPublicKey: (publicKey: string | null, apiUrl?: string | null) => void;
  setExposureHydrated: (hydrated: boolean) => void;
  hydrateBurners: (burners: PerpsBurnerMetadata[]) => void;
  setActiveBurner: (index: number) => void;
  applyBurnerSnapshot: (snapshot: PerpsBurnerAccountSnapshot) => void;
  applyMarkets: (markets: PerpsMarket[]) => void;
  applyMids: (mids: Record<string, string>) => void;
  applyOrderBook: (book: L2BookSnapshot) => void;
  applyCandles: (key: string, bars: CandleBar[]) => void;
  setProMode: (proMode: boolean) => void;
  setSlippageBps: (slippageBps: number) => void;
  setBuilderFeeConsent: (bps: number) => void;
  acceptTerms: (version: string) => void;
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
    mids: {},
    orderBooks: {},
    candles: {},
    proMode: false,
    slippageBps: PERPS_SLIPPAGE_DEFAULT_BPS,
    builderFeeConsentedBps: 0,
    acceptedTermsVersion: undefined,
    wsStatus: 'disconnected',
    lastMidUpdateAt: null,
    feedStale: false,
    closeOnly: false,
    exposureChecking: true,

    async hydratePrefs() {
      try {
        const res = await getStorageProvider().get([PERPS_PREFS_STORAGE_KEY]);
        const prefs = res?.[PERPS_PREFS_STORAGE_KEY] as Partial<PerpsPersistedPrefs> | undefined;
        if (!prefs) return;
        set({
          ...(typeof prefs.proMode === 'boolean' ? { proMode: prefs.proMode } : {}),
          ...(typeof prefs.slippageBps === 'number' ? { slippageBps: prefs.slippageBps } : {}),
          ...(typeof prefs.builderFeeConsentedBps === 'number'
            ? { builderFeeConsentedBps: prefs.builderFeeConsentedBps }
            : {}),
          ...(typeof prefs.acceptedTermsVersion === 'string'
            ? { acceptedTermsVersion: prefs.acceptedTermsVersion }
            : {})
        });
      } catch {
        // Keep defaults
      }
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

    applyMarkets(markets) {
      set({ markets });
    },

    applyMids(mids) {
      set(state => ({
        mids: { ...state.mids, ...mids },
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
      set({ proMode });
      const s = get();
      void persistPrefs({
        proMode,
        slippageBps: s.slippageBps,
        builderFeeConsentedBps: s.builderFeeConsentedBps,
        acceptedTermsVersion: s.acceptedTermsVersion
      });
    },

    setSlippageBps(slippageBps) {
      set({ slippageBps });
      const s = get();
      void persistPrefs({
        proMode: s.proMode,
        slippageBps,
        builderFeeConsentedBps: s.builderFeeConsentedBps,
        acceptedTermsVersion: s.acceptedTermsVersion
      });
    },

    setBuilderFeeConsent(builderFeeConsentedBps) {
      set({ builderFeeConsentedBps });
      const s = get();
      void persistPrefs({
        proMode: s.proMode,
        slippageBps: s.slippageBps,
        builderFeeConsentedBps,
        acceptedTermsVersion: s.acceptedTermsVersion
      });
    },

    acceptTerms(acceptedTermsVersion) {
      set({ acceptedTermsVersion });
      const s = get();
      void persistPrefs({
        proMode: s.proMode,
        slippageBps: s.slippageBps,
        builderFeeConsentedBps: s.builderFeeConsentedBps,
        acceptedTermsVersion
      });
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
        mids: {},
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
        usePerpsStore.getState().resetOnLock();
      }
    }
  );
  useWalletStore.subscribe(
    state => state.currentAccount?.publicKey ?? null,
    () => {
      usePerpsStore.getState().resetOnLock();
    }
  );
}
