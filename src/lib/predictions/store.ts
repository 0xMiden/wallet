import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import { BADGE_STORAGE_KEY } from 'lib/badges/types';
import { inStorageTurn } from 'lib/miden/front/storage';
import type { PredictionsBurnerMetadata } from 'lib/miden/predictions-key/derive';
import { subscribeEffectiveEndpoints } from 'lib/miden-chain/effective-endpoints';
import { isExtension } from 'lib/platform';
import { getStorageProvider } from 'lib/platform/storage-adapter';
import { VAULT_KEY_PASSWORD_STORAGE_KEY } from 'lib/platform-auth/types';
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
type PredictionsScalarPrefKey = Exclude<PredictionsPrefKey, 'builderFeeConsentedByAddress'>;

const SCALAR_PREF_KEYS: readonly PredictionsScalarPrefKey[] = [
  'proMode',
  'slippageBps',
  'builderFeeConsentedBps',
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
  hydrateSeq: number;
  pendingWrites: number;
  onChangedSeq: number;
  confirmSeq: number;
  lastConfirmedPrefs: PredictionsPersistedPrefs | null;
  lastConfirmedWithListener: boolean;
  confirmedScalarSeq: Partial<Record<PredictionsScalarPrefKey, number>>;
  confirmedAddressSeq: Record<string, number>;
  dirtyScalarKeys: Set<PredictionsScalarPrefKey>;
  pendingScalars: Partial<PredictionsPersistedPrefs>;
  lastMutatedScalarSeq: Partial<Record<PredictionsScalarPrefKey, number>>;
  dirtyConsentedAddresses: Set<string>;
  pendingConsentedByAddress: Record<string, number>;
  lastMutatedAddressSeq: Record<string, number>;
  writeChain: Promise<void>;
  activeHydrateSeq?: number;
  hydrationSuperseded?: boolean;
}

const scopePrefSyncs = new Map<string, ScopePrefSyncState>();

function getScopePrefSync(storageKey: string): ScopePrefSyncState {
  let sync = scopePrefSyncs.get(storageKey);
  if (!sync) {
    sync = {
      writeEpoch: 0,
      hydrateSeq: 0,
      pendingWrites: 0,
      onChangedSeq: 0,
      confirmSeq: 0,
      lastConfirmedPrefs: null,
      lastConfirmedWithListener: false,
      confirmedScalarSeq: {},
      confirmedAddressSeq: {},
      dirtyScalarKeys: new Set<PredictionsScalarPrefKey>(),
      pendingScalars: {},
      lastMutatedScalarSeq: {},
      dirtyConsentedAddresses: new Set<string>(),
      pendingConsentedByAddress: {},
      lastMutatedAddressSeq: {},
      writeChain: Promise.resolve()
    };
    scopePrefSyncs.set(storageKey, sync);
  }
  return sync;
}

function clonePrefs(prefs: PredictionsPersistedPrefs): PredictionsPersistedPrefs {
  return {
    ...prefs,
    builderFeeConsentedByAddress: { ...prefs.builderFeeConsentedByAddress }
  };
}

function resetScopeSyncState(sync: ScopePrefSyncState, confirmDefaults: boolean): void {
  sync.writeEpoch += 1;
  sync.hydrateSeq += 1;
  sync.activeHydrateSeq = undefined;
  sync.hydrationSuperseded = false;
  sync.pendingWrites = 0;
  sync.dirtyScalarKeys.clear();
  sync.pendingScalars = {};
  sync.lastMutatedScalarSeq = {};
  sync.dirtyConsentedAddresses.clear();
  sync.pendingConsentedByAddress = {};
  sync.lastMutatedAddressSeq = {};
  sync.confirmedScalarSeq = {};
  sync.confirmedAddressSeq = {};
  if (confirmDefaults) {
    sync.confirmSeq += 1;
    sync.lastConfirmedPrefs = clonePrefs(DEFAULT_PREFS);
    sync.lastConfirmedWithListener = extensionStorageListenerAttached;
    for (const k of SCALAR_PREF_KEYS) {
      sync.confirmedScalarSeq[k] = sync.confirmSeq;
    }
  } else {
    sync.onChangedSeq = 0;
    sync.lastConfirmedPrefs = null;
    sync.lastConfirmedWithListener = false;
  }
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
let extensionVaultBinding: string | null = null;
let extensionVaultChangeSeq = 0;
let retryPrefs: (() => void) | undefined;
let prefsRetryTimer: ReturnType<typeof setTimeout> | undefined;
let prefsRetryScopeKey: string | null = null;
let prefsRetryEpoch = 0;
let prefsRetryCount = 0;
const MAX_PREFS_RETRIES = 4;
const INITIAL_PREFS_RETRY_DELAY_MS = 250;
const SLOW_PREFS_RETRY_DELAY_MS = 30_000;

function clearPrefsRetry() {
  retryPrefs = undefined;
  clearTimeout(prefsRetryTimer);
  prefsRetryTimer = undefined;
  prefsRetryScopeKey = null;
  prefsRetryCount = 0;
}

function confirmPrefsReadiness(
  scopeKey: string,
  sync: ScopePrefSyncState,
  state: PredictionsStoreState,
  forceRecovery = false
): Partial<PredictionsStoreState> {
  const recovered =
    (prefsRetryScopeKey === scopeKey && state.prefsHydratedScopeKey !== scopeKey) ||
    sync.hydrationSuperseded ||
    forceRecovery;
  sync.hydrationSuperseded = false;
  clearPrefsRetry();
  prefsDiskHydratedScopeKey = scopeKey;
  return {
    prefsHydratedScopeKey: scopeKey,
    ...(recovered ? { prefsRecoveryGeneration: state.prefsRecoveryGeneration + 1, exposureHydrated: false } : {})
  };
}

function ensureExtensionStorageListener(): Promise<void> | undefined {
  if (extensionStorageListenerAttached || !isExtension()) return undefined;
  if (extensionStorageListenerPromise) return extensionStorageListenerPromise;

  extensionStorageListenerPromise = import('webextension-polyfill')
    .then(browserModule => {
      const browser = browserModule.default ?? browserModule;
      const onChanged = browser?.storage?.onChanged;
      if (onChanged && typeof onChanged.addListener === 'function' && !extensionStorageListenerAttached) {
        onChanged.addListener((changes, areaName) => {
          if (areaName !== 'local') return;
          const vaultChange = changes[VAULT_KEY_PASSWORD_STORAGE_KEY];
          if (vaultChange) extensionVaultChangeSeq += 1;
          if (
            vaultChange &&
            (vaultChange.newValue === undefined ||
              (extensionVaultBinding !== null && vaultChange.newValue !== extensionVaultBinding))
          ) {
            extensionVaultBinding = null;
            usePredictionsStore.getState().resetOnLock();
            return;
          }
          for (const [changedKey, change] of Object.entries(changes)) {
            const isCurrent = changedKey === usePredictionsStore.getState().prefsScopeKey;
            if (!doesPredictionsScopeMatchActiveWallet(changedKey) || (!isCurrent && !scopePrefSyncs.has(changedKey))) {
              continue;
            }
            const sync = getScopePrefSync(changedKey);
            sync.onChangedSeq += 1;
            if (extensionVaultBinding === null) {
              if (isCurrent) retryPrefs?.();
              continue;
            }
            if (change?.newValue === undefined) {
              resetScopeSyncState(sync, true);
              if (isCurrent) {
                activePrefsEpoch += 1;
                activePrefsMutationSeq += 1;
                usePredictionsStore.setState(current => ({
                  ...confirmPrefsReadiness(changedKey, sync, current, true),
                  ...clonePrefs(DEFAULT_PREFS)
                }));
              }
              continue;
            }

            const source = isRecord(change.newValue)
              ? normalizePredictionsPrefs(change.newValue)
              : clonePrefs(DEFAULT_PREFS);
            promoteConfirmedPrefs(sync, source, sync.writeEpoch);
            if (isCurrent) {
              activePrefsMutationSeq += 1;
              usePredictionsStore.setState(current => ({
                ...confirmPrefsReadiness(changedKey, sync, current),
                ...mergeConfirmedAndPending(sync.lastConfirmedPrefs ?? source, sync)
              }));
            }
          }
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
    const normalizedKey = key.trim().toLowerCase();
    if (normalizedKey && typeof val === 'number' && Number.isFinite(val)) {
      result[normalizedKey] = val;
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

function assignScalarPrefField(
  target: Partial<PredictionsPersistedPrefs>,
  source: PredictionsPersistedPrefs,
  key: PredictionsScalarPrefKey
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
    case 'acceptedTermsVersion':
      target.acceptedTermsVersion = source.acceptedTermsVersion;
      break;
    case 'hasRestoredBurners':
      target.hasRestoredBurners = source.hasRestoredBurners;
      break;
    default: {
      const exhaustiveCheck: never = key;
      void exhaustiveCheck;
    }
  }
}

function mergeConfirmedAndPending(
  confirmed: PredictionsPersistedPrefs,
  sync: ScopePrefSyncState
): PredictionsPersistedPrefs {
  const merged = clonePrefs(confirmed);
  const pendingSource: PredictionsPersistedPrefs = { ...DEFAULT_PREFS, ...sync.pendingScalars };
  for (const key of sync.dirtyScalarKeys) {
    if (key in sync.pendingScalars) {
      assignScalarPrefField(merged, pendingSource, key);
    }
  }
  const mergedAddresses = merged.builderFeeConsentedByAddress ?? {};
  for (const addr of sync.dirtyConsentedAddresses) {
    if (addr in sync.pendingConsentedByAddress) {
      mergedAddresses[addr] = sync.pendingConsentedByAddress[addr]!;
    }
  }
  merged.builderFeeConsentedByAddress = mergedAddresses;
  return merged;
}

/**
 * Promotes confirmed preference values into `sync.lastConfirmedPrefs` subject to the epoch and
 * monotonic per-field/per-address `confirmSeq` freshness fence so delayed reads or late acks
 * cannot replace newer confirmations or deletion resets.
 */
function promoteConfirmedPrefs(
  sync: ScopePrefSyncState,
  incoming: PredictionsPersistedPrefs,
  expectedWriteEpoch: number,
  minConfirmSeq?: number,
  onlyKeys?: { scalars?: ReadonlySet<PredictionsScalarPrefKey>; addresses?: ReadonlySet<string> }
): void {
  if (expectedWriteEpoch !== sync.writeEpoch) return;
  sync.confirmSeq += 1;
  const seq = sync.confirmSeq;
  const prev = sync.lastConfirmedPrefs ? clonePrefs(sync.lastConfirmedPrefs) : clonePrefs(DEFAULT_PREFS);

  if (onlyKeys) {
    if (onlyKeys.scalars) {
      for (const k of onlyKeys.scalars) {
        assignScalarPrefField(prev, incoming, k);
        sync.confirmedScalarSeq[k] = seq;
      }
    }
    if (onlyKeys.addresses && onlyKeys.addresses.size > 0) {
      const nextAddresses = { ...(prev.builderFeeConsentedByAddress ?? {}) };
      const incomingAddresses = incoming.builderFeeConsentedByAddress ?? {};
      for (const addr of onlyKeys.addresses) {
        if (addr in incomingAddresses) {
          nextAddresses[addr] = incomingAddresses[addr]!;
        } else {
          delete nextAddresses[addr];
        }
        sync.confirmedAddressSeq[addr] = seq;
      }
      prev.builderFeeConsentedByAddress = nextAddresses;
    }
    sync.lastConfirmedPrefs = prev;
    return;
  }

  for (const k of SCALAR_PREF_KEYS) {
    if (minConfirmSeq !== undefined && (sync.confirmedScalarSeq[k] ?? 0) > minConfirmSeq) continue;
    assignScalarPrefField(prev, incoming, k);
    sync.confirmedScalarSeq[k] = seq;
  }

  const nextAddresses: Record<string, number> = {};
  const incomingAddresses = incoming.builderFeeConsentedByAddress ?? {};
  for (const [addr, bps] of Object.entries(incomingAddresses)) {
    if (minConfirmSeq !== undefined && (sync.confirmedAddressSeq[addr] ?? 0) > minConfirmSeq) continue;
    nextAddresses[addr] = bps;
    sync.confirmedAddressSeq[addr] = seq;
  }
  if (minConfirmSeq !== undefined) {
    const prevAddresses = prev.builderFeeConsentedByAddress ?? {};
    for (const [addr, bps] of Object.entries(prevAddresses)) {
      if ((sync.confirmedAddressSeq[addr] ?? 0) > minConfirmSeq) {
        nextAddresses[addr] = bps;
      }
    }
  }
  prev.builderFeeConsentedByAddress = nextAddresses;
  sync.lastConfirmedPrefs = prev;
  sync.lastConfirmedWithListener = extensionStorageListenerAttached;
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

function retireMutationEntries(
  sync: ScopePrefSyncState,
  scalarKeys: readonly PredictionsScalarPrefKey[],
  scalarSeqSnapshot: Partial<Record<PredictionsScalarPrefKey, number>>,
  addresses: readonly string[],
  addressSeqSnapshot: Record<string, number>,
  enqueuedEpoch: number
): void {
  if (enqueuedEpoch !== sync.writeEpoch) return;
  for (const key of scalarKeys) {
    if (sync.lastMutatedScalarSeq[key] === scalarSeqSnapshot[key]) {
      sync.dirtyScalarKeys.delete(key);
      delete sync.pendingScalars[key];
    }
  }
  for (const addr of addresses) {
    if (sync.lastMutatedAddressSeq[addr] === addressSeqSnapshot[addr]) {
      sync.dirtyConsentedAddresses.delete(addr);
      delete sync.pendingConsentedByAddress[addr];
    }
  }
}

function projectScopePrefsIfActive(
  storageKey: string,
  sync: ScopePrefSyncState,
  set: (
    partial: Partial<PredictionsStoreState> | ((state: PredictionsStoreState) => Partial<PredictionsStoreState>)
  ) => void,
  get: () => PredictionsStoreState
): void {
  if (get().prefsScopeKey !== storageKey) return;
  const base = sync.lastConfirmedPrefs ?? DEFAULT_PREFS;
  set(mergeConfirmedAndPending(base, sync));
}

function mutateAndPersistPrefs(
  keys: readonly PredictionsScalarPrefKey[],
  set: (
    partial: Partial<PredictionsStoreState> | ((state: PredictionsStoreState) => Partial<PredictionsStoreState>)
  ) => void,
  get: () => PredictionsStoreState,
  patch: Partial<PredictionsStoreState> | ((state: PredictionsStoreState) => Partial<PredictionsStoreState>),
  burnerConsent?: { address: string; bps: number }
): void {
  const storageKey = get().prefsScopeKey;
  const extension = isExtension();
  const binding = extensionVaultBinding;
  if (!storageKey || !doesPredictionsScopeMatchActiveWallet(storageKey) || (extension && binding === null)) return;
  const epoch = activePrefsEpoch;
  const callSeq = ++activePrefsMutationSeq;
  void ensureExtensionStorageListener();
  set(patch);
  const state = get();
  if (
    state.prefsScopeKey !== storageKey ||
    epoch !== activePrefsEpoch ||
    !doesPredictionsScopeMatchActiveWallet(storageKey)
  ) {
    return;
  }
  const sync = getScopePrefSync(storageKey);
  const callSnapshot = extractPrefsFromState(state);
  const callScalars: PredictionsScalarPrefKey[] = [];
  const callScalarSeq: Partial<Record<PredictionsScalarPrefKey, number>> = {};
  for (const key of keys) {
    if ((sync.lastMutatedScalarSeq[key] ?? 0) > callSeq) continue;
    callScalars.push(key);
    sync.dirtyScalarKeys.add(key);
    sync.lastMutatedScalarSeq[key] = callSeq;
    callScalarSeq[key] = callSeq;
    assignScalarPrefField(sync.pendingScalars, callSnapshot, key);
  }
  const callAddresses: string[] = [];
  const callAddressSeq: Record<string, number> = {};
  if (burnerConsent) {
    const normalizedAddr = burnerConsent.address.trim().toLowerCase();
    if (normalizedAddr && (sync.lastMutatedAddressSeq[normalizedAddr] ?? 0) <= callSeq) {
      callAddresses.push(normalizedAddr);
      sync.dirtyConsentedAddresses.add(normalizedAddr);
      sync.lastMutatedAddressSeq[normalizedAddr] = callSeq;
      callAddressSeq[normalizedAddr] = callSeq;
      sync.pendingConsentedByAddress[normalizedAddr] = burnerConsent.bps;
    }
  }
  if (callScalars.length === 0 && callAddresses.length === 0) return;
  const enqueuedEpoch = sync.writeEpoch;
  const retireCallAndProject = () => {
    retireMutationEntries(sync, callScalars, callScalarSeq, callAddresses, callAddressSeq, enqueuedEpoch);
    if (enqueuedEpoch === sync.writeEpoch) {
      projectScopePrefsIfActive(storageKey, sync, set, get);
    }
  };
  const retireAllAndProject = () => {
    retireMutationEntries(
      sync,
      Array.from(sync.dirtyScalarKeys),
      { ...sync.lastMutatedScalarSeq },
      Array.from(sync.dirtyConsentedAddresses),
      { ...sync.lastMutatedAddressSeq },
      enqueuedEpoch
    );
    projectScopePrefsIfActive(storageKey, sync, set, get);
  };
  sync.pendingWrites += 1;
  const runWriteTurn = async () => {
    try {
      await inStorageTurn(BADGE_STORAGE_KEY, async () => {
        if (
          enqueuedEpoch !== sync.writeEpoch ||
          (sync.dirtyScalarKeys.size === 0 && sync.dirtyConsentedAddresses.size === 0)
        ) {
          return;
        }
        if (!doesPredictionsScopeMatchActiveWallet(storageKey)) {
          retireAllAndProject();
          return;
        }

        let base: PredictionsPersistedPrefs = clonePrefs(DEFAULT_PREFS);
        let preservedWatchlist: unknown[] | undefined;
        let baseOnChangedSeq = sync.onChangedSeq;
        let startConfirmSeq = sync.confirmSeq;
        let hasFreshDiskRead = false;

        // Re-read inside the storage turn if onChanged arrives mid-get so delayed echoes cannot override newer disk state.
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const readStartOnChangedSeq = sync.onChangedSeq;
          startConfirmSeq = sync.confirmSeq;
          const res = await getStorageProvider().get(
            extension ? [storageKey, VAULT_KEY_PASSWORD_STORAGE_KEY] : [storageKey]
          );
          if (
            enqueuedEpoch !== sync.writeEpoch ||
            (sync.dirtyScalarKeys.size === 0 && sync.dirtyConsentedAddresses.size === 0)
          ) {
            return;
          }
          if (!doesPredictionsScopeMatchActiveWallet(storageKey)) {
            retireAllAndProject();
            return;
          }
          if (extension && res?.[VAULT_KEY_PASSWORD_STORAGE_KEY] !== binding) {
            if (extensionVaultBinding === binding) {
              extensionVaultBinding = null;
              get().resetOnLock();
            }
            return;
          }
          if (sync.onChangedSeq === readStartOnChangedSeq) {
            const raw = res?.[storageKey];
            base = isRecord(raw) ? normalizePredictionsPrefs(raw) : clonePrefs(DEFAULT_PREFS);
            preservedWatchlist = isRecord(raw) && Array.isArray(raw.watchlist) ? [...raw.watchlist] : undefined;
            baseOnChangedSeq = readStartOnChangedSeq;
            hasFreshDiskRead = true;
            break;
          }
        }

        if (!hasFreshDiskRead) {
          retireCallAndProject();
          return;
        }
        promoteConfirmedPrefs(sync, base, enqueuedEpoch, startConfirmSeq);
        if (
          get().prefsScopeKey === storageKey &&
          (get().prefsHydratedScopeKey !== storageKey || prefsDiskHydratedScopeKey !== storageKey)
        ) {
          set(current => ({
            ...confirmPrefsReadiness(storageKey, sync, current),
            ...mergeConfirmedAndPending(sync.lastConfirmedPrefs ?? base, sync)
          }));
          if (enqueuedEpoch !== sync.writeEpoch || !doesPredictionsScopeMatchActiveWallet(storageKey)) return;
        }

        const flushedScalars = Array.from(sync.dirtyScalarKeys);
        const scalarSeqSnapshot = { ...sync.lastMutatedScalarSeq };
        const flushedAddresses = Array.from(sync.dirtyConsentedAddresses);
        const addressSeqSnapshot = { ...sync.lastMutatedAddressSeq };
        const nextPrefs = mergeConfirmedAndPending(base, sync);
        const storagePayload =
          preservedWatchlist !== undefined ? { ...nextPrefs, watchlist: preservedWatchlist } : nextPrefs;

        const persisted = await persistPrefs(storageKey, storagePayload);
        if (enqueuedEpoch !== sync.writeEpoch) return;

        if (persisted) {
          retireMutationEntries(
            sync,
            flushedScalars,
            scalarSeqSnapshot,
            flushedAddresses,
            addressSeqSnapshot,
            enqueuedEpoch
          );
          if (sync.onChangedSeq === baseOnChangedSeq) {
            promoteConfirmedPrefs(sync, nextPrefs, enqueuedEpoch);
            if (get().prefsScopeKey === storageKey) {
              prefsDiskHydratedScopeKey = storageKey;
            }
          } else {
            promoteConfirmedPrefs(sync, nextPrefs, enqueuedEpoch, undefined, {
              scalars: new Set(flushedScalars),
              addresses: new Set(flushedAddresses)
            });
          }
          projectScopePrefsIfActive(storageKey, sync, set, get);
        } else {
          retireCallAndProject();
        }
      });
    } catch {
      retireCallAndProject();
    } finally {
      if (enqueuedEpoch === sync.writeEpoch) {
        sync.pendingWrites = Math.max(0, sync.pendingWrites - 1);
      }
    }
  };
  sync.writeChain = sync.writeChain.then(runWriteTurn, runWriteTurn);
}

export type PredictionsBurnerLoadError = 'no-evm-key' | 'load-failed';

export interface PredictionsStoreState {
  loaded: boolean;
  sessionEpoch: number;
  resetGeneration: number;
  prefsRecoveryGeneration: number;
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
  lastMarketSnapshotAt: number | null;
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
    prefsRecoveryGeneration: 0,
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
    lastMarketSnapshotAt: null,
    feedStale: false,
    closeOnly: false,
    exposureChecking: true,

    async hydratePrefs(scope) {
      const expectedAccountPublicKey = scope?.accountPublicKey;
      if (isPredictionsWalletScopeDisallowed(expectedAccountPublicKey)) return;
      const scopeKey = buildPredictionsPrefsStorageKey(scope?.accountPublicKey, scope?.networkScope);
      if (scopeKey === PREDICTIONS_PREFS_STORAGE_KEY) return;
      const state = get();
      const extension = isExtension();
      const sync = getScopePrefSync(scopeKey);
      if (
        state.prefsHydratedScopeKey === scopeKey &&
        prefsDiskHydratedScopeKey === scopeKey &&
        sync.pendingWrites === 0 &&
        (!extension || (sync.lastConfirmedWithListener && extensionVaultBinding !== null))
      ) {
        return;
      }
      const changingScope = state.prefsScopeKey !== scopeKey;
      if (changingScope) {
        activePrefsEpoch += 1;
        prefsDiskHydratedScopeKey = null;
        clearPrefsRetry();
      } else if (sync.activeHydrateSeq !== undefined && state.prefsHydratedScopeKey !== scopeKey) {
        sync.hydrationSuperseded = true;
      }
      const startEpoch = activePrefsEpoch;
      const myHydrateSeq = ++sync.hydrateSeq;
      sync.activeHydrateSeq = myHydrateSeq;
      const isCurrent = () =>
        activePrefsEpoch === startEpoch &&
        get().prefsScopeKey === scopeKey &&
        !isPredictionsWalletScopeDisallowed(expectedAccountPublicKey) &&
        sync.hydrateSeq === myHydrateSeq;
      const recoveringListener =
        extension && !sync.lastConfirmedWithListener && state.prefsHydratedScopeKey === scopeKey;
      const scheduleRetry = (slow = false) => {
        if (prefsRetryScopeKey !== scopeKey || prefsRetryEpoch !== startEpoch) {
          clearPrefsRetry();
          prefsRetryScopeKey = scopeKey;
          prefsRetryEpoch = startEpoch;
        }
        if (slow) prefsRetryCount = MAX_PREFS_RETRIES;
        if (prefsRetryTimer === undefined) {
          retryPrefs = () => {
            if (
              prefsRetryTimer !== undefined ||
              activePrefsEpoch !== startEpoch ||
              get().prefsScopeKey !== scopeKey ||
              prefsRetryScopeKey !== scopeKey ||
              prefsRetryEpoch !== startEpoch
            )
              return;
            const delay =
              prefsRetryCount < MAX_PREFS_RETRIES
                ? INITIAL_PREFS_RETRY_DELAY_MS * 2 ** prefsRetryCount
                : SLOW_PREFS_RETRY_DELAY_MS;
            prefsRetryCount = Math.min(prefsRetryCount + 1, MAX_PREFS_RETRIES);
            prefsRetryTimer = setTimeout(() => {
              prefsRetryTimer = undefined;
              if (activePrefsEpoch === startEpoch && get().prefsScopeKey === scopeKey) {
                void get().hydratePrefs(scope);
              }
            }, delay);
          };
          retryPrefs();
        }
      };
      try {
        if (changingScope) {
          set({
            prefsScopeKey: scopeKey,
            prefsHydratedScopeKey: null,
            ...mergeConfirmedAndPending(sync.lastConfirmedPrefs ?? DEFAULT_PREFS, sync)
          });
          if (!isCurrent()) return;
        }
        const attachPromise = ensureExtensionStorageListener();
        if (attachPromise) {
          await attachPromise;
          if (!isCurrent()) return;
        }
        while (sync.pendingWrites > 0) {
          await sync.writeChain.catch(() => undefined);
          if (!isCurrent()) return;
        }
        const startWriteEpoch = sync.writeEpoch;
        const keys = extension ? [scopeKey, VAULT_KEY_PASSWORD_STORAGE_KEY] : [scopeKey];
        let startOnChangedSeq = sync.onChangedSeq;
        let startConfirmSeq = sync.confirmSeq;
        let startVaultChangeSeq = extensionVaultChangeSeq;
        try {
          const provider = getStorageProvider();
          let res = await provider.get(keys);
          for (let attempt = 0; ; attempt += 1) {
            if (!isCurrent() || sync.writeEpoch !== startWriteEpoch) return;
            const protectorChanged = extensionVaultChangeSeq !== startVaultChangeSeq;
            const unboundPrefsChanged = extensionVaultBinding === null && sync.onChangedSeq !== startOnChangedSeq;
            if (!extension || (!protectorChanged && !unboundPrefsChanged)) break;
            if (attempt === 2) throw new Error('Prediction preferences changed during verification');
            startOnChangedSeq = sync.onChangedSeq;
            startConfirmSeq = sync.confirmSeq;
            startVaultChangeSeq = extensionVaultChangeSeq;
            res = await provider.get(keys);
          }
          if (extension) {
            const binding = res?.[VAULT_KEY_PASSWORD_STORAGE_KEY];
            if (extensionVaultBinding !== null && binding !== extensionVaultBinding) {
              extensionVaultBinding = null;
              get().resetOnLock();
              return;
            }
            if (typeof binding !== 'string' || !binding) throw new Error('Wallet storage binding unavailable');
            extensionVaultBinding = binding;
          }
          if (sync.onChangedSeq === startOnChangedSeq) {
            const raw = res?.[scopeKey];
            const normalized = isRecord(raw) ? normalizePredictionsPrefs(raw) : clonePrefs(DEFAULT_PREFS);
            promoteConfirmedPrefs(sync, normalized, startWriteEpoch, startConfirmSeq);
          }
          const prefs = mergeConfirmedAndPending(sync.lastConfirmedPrefs ?? DEFAULT_PREFS, sync);
          set(current => ({
            ...confirmPrefsReadiness(
              scopeKey,
              sync,
              current,
              recoveringListener &&
                (prefs.acceptedTermsVersion !== current.acceptedTermsVersion ||
                  prefs.hasRestoredBurners !== current.hasRestoredBurners)
            ),
            ...prefs
          }));
          if (extension && !extensionStorageListenerAttached && isCurrent()) scheduleRetry(true);
        } catch {
          if (!isCurrent() || sync.writeEpoch !== startWriteEpoch) return;
          const canUseConfirmedPrefs = !extension || (sync.lastConfirmedWithListener && extensionVaultBinding !== null);
          if (sync.lastConfirmedPrefs && canUseConfirmedPrefs) {
            set(current => ({
              ...confirmPrefsReadiness(scopeKey, sync, current),
              ...mergeConfirmedAndPending(sync.lastConfirmedPrefs ?? DEFAULT_PREFS, sync)
            }));
            return;
          }
          const trusted =
            get().prefsHydratedScopeKey === scopeKey && prefsDiskHydratedScopeKey === scopeKey && canUseConfirmedPrefs;
          if (!trusted) {
            if (extension && get().prefsHydratedScopeKey === scopeKey) {
              prefsDiskHydratedScopeKey = null;
              set({ prefsHydratedScopeKey: null });
            }
            scheduleRetry();
          }
        }
      } finally {
        if (sync.activeHydrateSeq === myHydrateSeq) sync.activeHydrateSeq = undefined;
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
        const lastMarketSnapshotAt = Date.now();
        const nextQuestionGroups =
          questionGroups ??
          (state.marketsApiUrl === null || state.marketsApiUrl === apiUrl ? state.questionGroups : []);
        const { nextSnapshots, changed } =
          !state.hydratedApiUrl || state.hydratedApiUrl === apiUrl
            ? remarkBurnerSnapshots(state.burnerSnapshots, markets, state.settledOutcomes)
            : { nextSnapshots: state.burnerSnapshots, changed: false };
        if (!changed) {
          return {
            markets,
            marketsApiUrl: apiUrl,
            questionGroups: nextQuestionGroups,
            lastMarketSnapshotAt
          };
        }

        const rollup = rollupExposure(nextSnapshots);
        return {
          markets,
          marketsApiUrl: apiUrl,
          questionGroups: nextQuestionGroups,
          burnerSnapshots: nextSnapshots,
          hasAnyExposure: rollup.hasAnyExposure || state.hasActiveTransfers,
          totalExposureUsd: rollup.totalExposureUsd,
          lastMarketSnapshotAt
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
      const normalizedAddress = burnerAddress?.trim().toLowerCase();
      mutateAndPersistPrefs(
        ['builderFeeConsentedBps'],
        set,
        get,
        state => ({
          builderFeeConsentedBps,
          builderFeeConsentedByAddress: normalizedAddress
            ? { ...state.builderFeeConsentedByAddress, [normalizedAddress]: builderFeeConsentedBps }
            : state.builderFeeConsentedByAddress
        }),
        normalizedAddress ? { address: normalizedAddress, bps: builderFeeConsentedBps } : undefined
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
      clearPrefsRetry();
      for (const sync of scopePrefSyncs.values()) {
        resetScopeSyncState(sync, false);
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
        lastMarketSnapshotAt: null,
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
  extensionVaultBinding = null;
  usePredictionsStore.getState().resetOnLock();
});

if (typeof subscribeEffectiveEndpoints === 'function') {
  subscribeEffectiveEndpoints(() => {
    usePredictionsStore.getState().resetOnLock();
  });
}

void ensureExtensionStorageListener();
