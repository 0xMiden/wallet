import { getEffectiveNetworkName, subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import type { PerpsBurnerAccountSnapshot } from 'lib/perps/types';
import type { PredictionBurnerAccountSnapshot } from 'lib/predictions/types';
import { WalletStatus } from 'lib/shared/types';
import { onStorageCleared } from 'lib/storage-cleared';
import { useWalletStore } from 'lib/store';

import type { SidebarPerpsStripSnapshot, SidebarPredictionsStripSnapshot } from './sidebar-home-cache';

/** True while the pre-rendered cached Home overlay is mounted in the side panel DOM. */
export function hasSidebarCachedHome(): boolean {
  return typeof document !== 'undefined' && document.querySelector('[data-sidebar-cached-home]') !== null;
}

function readWarmStripsEntry(accountId: string | null | undefined, networkName: string) {
  if (typeof window === 'undefined' || !accountId) return null;
  const entry = window.sidebarWarmStrips;
  if (!entry || entry.accountId !== accountId) return null;
  if (entry.networkName && entry.networkName !== networkName) return null;
  if (typeof useWalletStore?.getState === 'function' && useWalletStore.getState()?.status !== WalletStatus.Ready) {
    return null;
  }
  return entry;
}

/** True once the remote bridge config snapshot has settled for sidebar cache gating. */
export function isBridgeConfigReady(snapshot: { hydrated?: boolean; status?: string }): boolean {
  return snapshot.hydrated === true || snapshot.status === 'ready';
}

/** True once live Perps/Predictions exposure checking has finished or all known burners reported snapshots. */
export function isSidebarStripLiveSettled(state: {
  loaded: boolean;
  exposureChecking: boolean;
  burners: ReadonlyArray<{ index: number }>;
  burnerSnapshots: Record<number, unknown>;
}): boolean {
  if (!state.exposureChecking) return true;
  if (!state.loaded) return false;
  if (state.burners.length > 0) {
    return state.burners.every(b => state.burnerSnapshots[b.index] !== undefined);
  }
  return Object.keys(state.burnerSnapshots).length > 0;
}

interface SidebarStripResolutionState<TSnapshot> {
  loaded: boolean;
  exposureChecking: boolean;
  hasAnyExposure: boolean;
  burners: ReadonlyArray<{ index: number }>;
  burnerSnapshots: Record<number, TSnapshot>;
}

function resolveSidebarStrip<TSnapshot, TSummary>(
  state: SidebarStripResolutionState<TSnapshot> | undefined,
  readWarm: () => TSummary | null,
  summarize: (burnerSnapshots: Record<number, TSnapshot>) => TSummary,
  options?: { requireSnapshots?: boolean }
): { settledLive: boolean; summary: TSummary | null } {
  const settledLive = state ? isSidebarStripLiveSettled(state) : true;
  const warm = settledLive ? null : readWarm();
  if (warm) return { settledLive, summary: warm };
  if (
    state &&
    state.loaded &&
    state.hasAnyExposure &&
    (!options?.requireSnapshots || Object.keys(state.burnerSnapshots).length > 0)
  ) {
    return { settledLive, summary: summarize(state.burnerSnapshots) };
  }
  return { settledLive, summary: null };
}

/** Reads RAM-only Perps strip snapshot captured before the previous sidebar close when scope still matches. */
export function readWarmSidebarPerpsStrip(
  accountId: string | null | undefined,
  networkName: string
): SidebarPerpsStripSnapshot | null {
  return readWarmStripsEntry(accountId, networkName)?.strips.perps ?? null;
}

/** Reads RAM-only Predictions strip snapshot captured before the previous sidebar close when scope still matches. */
export function readWarmSidebarPredictionsStrip(
  accountId: string | null | undefined,
  networkName: string
): SidebarPredictionsStripSnapshot | null {
  return readWarmStripsEntry(accountId, networkName)?.strips.predictions ?? null;
}

/** Drops one or all RAM warm strip snapshots once live hydration settles or scope changes. */
export function clearWarmSidebarStrips(kind?: 'perps' | 'predictions'): void {
  if (typeof window === 'undefined' || !window.sidebarWarmStrips) return;
  if (!kind) {
    delete window.sidebarWarmStrips;
    return;
  }
  delete window.sidebarWarmStrips.strips[kind];
  if (!window.sidebarWarmStrips.strips.perps && !window.sidebarWarmStrips.strips.predictions) {
    delete window.sidebarWarmStrips;
  }
}

/** Summarizes live Perps burner snapshots into the compact Home strip projection. */
export function summarizePerpsBurnerSnapshots(
  burnerSnapshots: Record<number, PerpsBurnerAccountSnapshot>,
  totalExposureUsd: number
): SidebarPerpsStripSnapshot {
  let positionCount = 0;
  let totalUnrealizedPnl = 0;
  for (const snap of Object.values(burnerSnapshots)) {
    const positions = snap.clearinghouse?.assetPositions ?? [];
    for (const item of positions) {
      const szi = Number(item.position.szi);
      if (Number.isFinite(szi) && Math.abs(szi) > 0) {
        positionCount += 1;
        const pnl = Number(item.position.unrealizedPnl);
        if (Number.isFinite(pnl)) totalUnrealizedPnl += pnl;
      }
    }
  }
  return { totalExposureUsd, positionCount, totalUnrealizedPnl };
}

/** Summarizes live Predictions burner snapshots into the compact Home strip projection. */
export function summarizePredictionsBurnerSnapshots(
  burnerSnapshots: Record<number, PredictionBurnerAccountSnapshot>,
  totalExposureUsd: number,
  closeOnly: boolean
): SidebarPredictionsStripSnapshot {
  let positionCount = 0;
  let totalUnrealizedPnl = 0;
  let hasCostBasis = false;
  for (const snap of Object.values(burnerSnapshots)) {
    for (const h of snap.holdings) {
      const sharesNum = Number(h.shares);
      if (!Number.isFinite(sharesNum) || sharesNum <= 0) continue;
      positionCount += 1;
      const val = Number(h.marketValueUsd);
      const entry = h.entryNtlUsd !== undefined ? Number(h.entryNtlUsd) : NaN;
      if (Number.isFinite(val) && Number.isFinite(entry) && entry > 0) {
        hasCostBasis = true;
        totalUnrealizedPnl += val - entry;
      }
    }
  }
  return { totalExposureUsd, positionCount, totalUnrealizedPnl, hasCostBasis, closeOnly };
}

/** Resolves Perps strip summary with settled-first warm preference across render and publisher callers. */
export function resolveSidebarPerpsStrip(
  state: (SidebarStripResolutionState<PerpsBurnerAccountSnapshot> & { totalExposureUsd: number }) | undefined,
  accountId: string | null | undefined,
  networkName: string,
  options?: { requireSnapshots?: boolean }
): { settledLive: boolean; summary: SidebarPerpsStripSnapshot | null } {
  return resolveSidebarStrip(
    state,
    () => readWarmSidebarPerpsStrip(accountId, networkName),
    burnerSnapshots => summarizePerpsBurnerSnapshots(burnerSnapshots, state?.totalExposureUsd ?? 0),
    options
  );
}

/** Resolves Predictions strip summary with settled-first warm preference across render and publisher callers. */
export function resolveSidebarPredictionsStrip(
  state: (SidebarStripResolutionState<PredictionBurnerAccountSnapshot> & { totalExposureUsd: number }) | undefined,
  accountId: string | null | undefined,
  networkName: string,
  getCloseOnly: () => boolean,
  options?: { requireSnapshots?: boolean }
): { settledLive: boolean; summary: SidebarPredictionsStripSnapshot | null } {
  return resolveSidebarStrip(
    state,
    () => readWarmSidebarPredictionsStrip(accountId, networkName),
    burnerSnapshots =>
      summarizePredictionsBurnerSnapshots(burnerSnapshots, state?.totalExposureUsd ?? 0, getCloseOnly()),
    options
  );
}

if (typeof onStorageCleared === 'function') {
  onStorageCleared(() => clearWarmSidebarStrips());
}
if (typeof subscribeEffectiveEndpoints === 'function') {
  subscribeEffectiveEndpoints(() => {
    const warmNetwork = window.sidebarWarmStrips?.networkName;
    if (warmNetwork && typeof getEffectiveNetworkName === 'function' && getEffectiveNetworkName() !== warmNetwork) {
      clearWarmSidebarStrips();
    }
  });
}
if (typeof useWalletStore?.subscribe === 'function') {
  useWalletStore.subscribe(
    s => s.status,
    (status, prevStatus) => {
      if (status === WalletStatus.Locked || (prevStatus === WalletStatus.Ready && status !== WalletStatus.Ready)) {
        clearWarmSidebarStrips();
      }
    }
  );
  useWalletStore.subscribe(
    s => s.currentAccount?.publicKey ?? null,
    (nextAccountId, prevAccountId) => {
      const warmAccountId = typeof window !== 'undefined' ? window.sidebarWarmStrips?.accountId : undefined;
      if (
        (prevAccountId && nextAccountId !== prevAccountId) ||
        (nextAccountId && warmAccountId && warmAccountId !== nextAccountId)
      ) {
        clearWarmSidebarStrips();
      }
    }
  );
}
