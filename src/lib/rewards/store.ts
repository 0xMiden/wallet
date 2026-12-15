import { create } from 'zustand';
import { subscribeWithSelector } from 'zustand/middleware';

import { BADGE_STORAGE_KEY } from 'lib/badges/types';
import { isStored } from 'lib/miden/back/safe-storage';
import {
  fetchFromStorage,
  inStorageTurn,
  onStorageChanged,
  putToStorage,
  registerStorageReread
} from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';
import {
  getActiveOverride,
  getEffectiveNetworkName,
  hasCustomEndpointOverride
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { onStorageCleared } from 'lib/storage-cleared';

import {
  REWARDS_ARCHIVES_STORAGE_KEY,
  REWARDS_PREFS_STORAGE_KEY,
  REWARDS_STATE_STORAGE_KEY,
  type IRewardsReceipt,
  type PendingRewardsActivity,
  type RewardsEligibility,
  type RewardsPersistedState,
  type RewardsPrefs,
  type RewardsQuestProgress,
  type RewardsTierId,
  type SeasonArchive
} from './types';

export const DEFAULT_REWARDS_PREFS: RewardsPrefs = {
  notificationsEnabled: true
};

const VALID_TIER_IDS = new Set<RewardsTierId>(['starter', 'bronze', 'silver', 'gold', 'obsidian']);

let rewardsLifecycleGeneration = 0;
let hydrateGeneration = 0;
let hydrateResetEpoch = 0;
let stateGeneration = 0;
let snapshotGeneration = 0;
let archivesGeneration = 0;
let prefsGeneration = 0;
const pendingPrefsWritesByEpoch = new Map<number, number>();
const pendingBaselineByEpoch = new Map<number, RewardsPrefs>();
let activeHydrate: { promise: Promise<void>; generation: number } | null = null;
let refreshCoordinator: ((options?: { forceSecondaryPoll?: boolean }) => void) | null = null;

function getPendingPrefsWrites(epoch: number): number {
  return pendingPrefsWritesByEpoch.get(epoch) ?? 0;
}

export function getRewardsLifecycleGeneration(): number {
  return rewardsLifecycleGeneration;
}

export function getRewardsHydrateResetEpoch(): number {
  return hydrateResetEpoch;
}

export function invalidateRewardsLifecycle(options?: { preserveHydrate?: boolean }): number {
  rewardsLifecycleGeneration += 1;
  if (!options?.preserveHydrate) {
    hydrateGeneration += 1;
    hydrateResetEpoch += 1;
    activeHydrate = null;
  }
  return rewardsLifecycleGeneration;
}

/** True while a non-invalidated store hydration is actively reading persisted state. */
export function hasActiveRewardsHydrate(): boolean {
  return activeHydrate !== null && activeHydrate.generation === hydrateGeneration;
}

/** Joins any in-flight non-invalidated store hydration before starting a fresh read. */
export async function hydrateRewardsIfIdle(): Promise<void> {
  const epoch = hydrateResetEpoch;
  if (!activeHydrate || activeHydrate.generation !== hydrateGeneration) {
    await useRewardsStore.getState().hydrate();
  }
  while (activeHydrate && activeHydrate.generation === hydrateGeneration && hydrateResetEpoch === epoch) {
    await activeHydrate.promise;
  }
}

/** Registers the active RewardsEngineManager refresh coordinator while mounted. */
export function registerRewardsRefreshCoordinator(
  coordinator: ((options?: { forceSecondaryPoll?: boolean }) => void) | null
): () => void {
  refreshCoordinator = coordinator;
  return () => {
    if (refreshCoordinator === coordinator) {
      refreshCoordinator = null;
    }
  };
}

/** Routes a refresh trigger through the mounted manager coordinator when available. */
export function dispatchRewardsRefresh(options?: { forceSecondaryPoll?: boolean }): boolean {
  if (!refreshCoordinator) return false;
  refreshCoordinator(options);
  return true;
}

export function sanitizeRewardsPrefs(raw: unknown): RewardsPrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_REWARDS_PREFS };
  const rec = raw as Partial<RewardsPrefs>;
  return {
    notificationsEnabled:
      typeof rec.notificationsEnabled === 'boolean'
        ? rec.notificationsEnabled
        : DEFAULT_REWARDS_PREFS.notificationsEnabled,
    ...(typeof rec.lastViewedAt === 'number' && Number.isFinite(rec.lastViewedAt)
      ? { lastViewedAt: rec.lastViewedAt }
      : {}),
    ...(typeof rec.lastViewedSeasonId === 'string' && rec.lastViewedSeasonId
      ? { lastViewedSeasonId: rec.lastViewedSeasonId }
      : {}),
    ...(typeof rec.lastSeenRecapSeasonId === 'string' && rec.lastSeenRecapSeasonId
      ? { lastSeenRecapSeasonId: rec.lastSeenRecapSeasonId }
      : {})
  };
}

export function sanitizeRewardsState(raw: unknown): RewardsPersistedState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<RewardsPersistedState>;
  if (r.version !== 1 || typeof r.seasonId !== 'string' || !r.seasonId) return null;
  const tierId: RewardsTierId = r.tierId && VALID_TIER_IDS.has(r.tierId) ? r.tierId : 'starter';
  const feeTierId: RewardsTierId = r.feeTierId && VALID_TIER_IDS.has(r.feeTierId) ? r.feeTierId : tierId;
  const carryoverTierId: RewardsTierId | null =
    r.carryoverTierId && VALID_TIER_IDS.has(r.carryoverTierId) ? r.carryoverTierId : null;
  const { claimedSeasonalPillarTarget } = r;

  return {
    version: 1,
    seasonId: r.seasonId,
    ...(typeof r.seasonNumber === 'number' && Number.isSafeInteger(r.seasonNumber) && r.seasonNumber > 0
      ? { seasonNumber: r.seasonNumber }
      : {}),
    ...(typeof r.seasonStartsAt === 'number' && Number.isFinite(r.seasonStartsAt) && r.seasonStartsAt >= 0
      ? { seasonStartsAt: r.seasonStartsAt }
      : {}),
    ...(typeof r.seasonEndsAt === 'number' && Number.isFinite(r.seasonEndsAt) && r.seasonEndsAt >= 0
      ? { seasonEndsAt: r.seasonEndsAt }
      : {}),
    ...(Array.isArray(r.seasonOverrideHistory)
      ? {
          seasonOverrideHistory: r.seasonOverrideHistory.filter(
            season =>
              season &&
              typeof season.id === 'string' &&
              season.id !== '' &&
              Number.isSafeInteger(season.number) &&
              season.number > 0 &&
              Number.isFinite(season.startsAt) &&
              season.startsAt >= 0 &&
              Number.isFinite(season.endsAt) &&
              season.endsAt > season.startsAt
          )
        }
      : {}),
    highWaterNowMs: typeof r.highWaterNowMs === 'number' && Number.isFinite(r.highWaterNowMs) ? r.highWaterNowMs : 0,
    totalPoints: typeof r.totalPoints === 'number' && Number.isFinite(r.totalPoints) ? r.totalPoints : 0,
    receiptPoints: typeof r.receiptPoints === 'number' && Number.isFinite(r.receiptPoints) ? r.receiptPoints : 0,
    questPoints: typeof r.questPoints === 'number' && Number.isFinite(r.questPoints) ? r.questPoints : 0,
    tierId,
    feeTierId,
    carryoverTierId,
    streak:
      r.streak && typeof r.streak === 'object'
        ? {
            currentWeeks: Number.isFinite(r.streak.currentWeeks) ? r.streak.currentWeeks : 0,
            longestWeeks: Number.isFinite(r.streak.longestWeeks) ? r.streak.longestWeeks : 0,
            lastActiveWeek: typeof r.streak.lastActiveWeek === 'string' ? r.streak.lastActiveWeek : null,
            shieldsHeld: Number.isFinite(r.streak.shieldsHeld) ? r.streak.shieldsHeld : 0,
            shieldsGrantedTiers: Array.isArray(r.streak.shieldsGrantedTiers) ? r.streak.shieldsGrantedTiers : [],
            activeDaysThisWeek: Array.isArray(r.streak.activeDaysThisWeek) ? r.streak.activeDaysThisWeek : [],
            multiplierBps: Number.isFinite(r.streak.multiplierBps) ? r.streak.multiplierBps : 10_000,
            atRisk: Boolean(r.streak.atRisk),
            weekEndsInMs: Number.isFinite(r.streak.weekEndsInMs) ? r.streak.weekEndsInMs : 0
          }
        : {
            currentWeeks: 0,
            longestWeeks: 0,
            lastActiveWeek: null,
            shieldsHeld: 0,
            shieldsGrantedTiers: [],
            activeDaysThisWeek: [],
            multiplierBps: 10_000,
            atRisk: false,
            weekEndsInMs: 0
          },
    claimedQuestKeys: r.claimedQuestKeys && typeof r.claimedQuestKeys === 'object' ? { ...r.claimedQuestKeys } : {},
    ...(claimedSeasonalPillarTarget === 1 || claimedSeasonalPillarTarget === 2 || claimedSeasonalPillarTarget === 3
      ? { claimedSeasonalPillarTarget }
      : {}),
    shieldGrantedKeys: r.shieldGrantedKeys && typeof r.shieldGrantedKeys === 'object' ? { ...r.shieldGrantedKeys } : {},
    notifiedKeys: r.notifiedKeys && typeof r.notifiedKeys === 'object' ? { ...r.notifiedKeys } : {},
    seasonEarnPeakUsd:
      typeof r.seasonEarnPeakUsd === 'number' && Number.isFinite(r.seasonEarnPeakUsd) ? r.seasonEarnPeakUsd : 0,
    estimatedFeesSavedUsd:
      typeof r.estimatedFeesSavedUsd === 'number' && Number.isFinite(r.estimatedFeesSavedUsd)
        ? r.estimatedFeesSavedUsd
        : 0,
    legacyBadgesCredited: Array.isArray(r.legacyBadgesCredited) ? r.legacyBadgesCredited : [],
    pendingCount: typeof r.pendingCount === 'number' && Number.isFinite(r.pendingCount) ? r.pendingCount : 0,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : 0
  };
}

export function sanitizeSeasonArchives(raw: unknown): SeasonArchive[] {
  if (!Array.isArray(raw)) return [];
  const valid: SeasonArchive[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Partial<SeasonArchive>;
    if (typeof a.seasonId !== 'string' || !a.seasonId || typeof a.seasonNumber !== 'number') continue;
    valid.push({
      seasonId: a.seasonId,
      seasonNumber: a.seasonNumber,
      startsAt: Number(a.startsAt) || 0,
      endsAt: Number(a.endsAt) || 0,
      totalPoints: Number(a.totalPoints) || 0,
      volumePoints: Number(a.volumePoints) || 0,
      questPoints: Number(a.questPoints) || 0,
      bonusPoints: Number(a.bonusPoints) || 0,
      peakTierId: a.peakTierId && VALID_TIER_IDS.has(a.peakTierId) ? a.peakTierId : 'starter',
      longestStreakWeeks: Number(a.longestStreakWeeks) || 0,
      estimatedFeesSavedUsd: Number(a.estimatedFeesSavedUsd) || 0,
      archivedAt: Number(a.archivedAt) || 0
    });
  }
  return valid;
}

export interface RewardsStoreState {
  isHydrated: boolean;
  state: RewardsPersistedState | null;
  receipts: IRewardsReceipt[];
  quests: RewardsQuestProgress[];
  pending: PendingRewardsActivity[];
  archives: SeasonArchive[];
  prefs: RewardsPrefs;
  eligibility: RewardsEligibility | null;
  lastError: string | null;

  hydrate: () => Promise<void>;
  applySnapshot: (snapshot: {
    state: RewardsPersistedState;
    receipts: IRewardsReceipt[];
    quests: RewardsQuestProgress[];
    pending: PendingRewardsActivity[];
    archives: SeasonArchive[];
    eligibility: RewardsEligibility;
  }) => void;
  setPrefs: (patch: Partial<RewardsPrefs>) => Promise<void>;
  setNotificationsEnabled: (enabled: boolean) => Promise<void>;
  setError: (error: string | null) => void;
  resetMemory: () => void;
}

const INITIAL_STORE_VALUES = {
  isHydrated: false,
  state: null as RewardsPersistedState | null,
  receipts: [] as IRewardsReceipt[],
  quests: [] as RewardsQuestProgress[],
  pending: [] as PendingRewardsActivity[],
  archives: [] as SeasonArchive[],
  prefs: { ...DEFAULT_REWARDS_PREFS },
  eligibility: null as RewardsEligibility | null,
  lastError: null as string | null
};

export const useRewardsStore = create<RewardsStoreState>()(
  subscribeWithSelector((set, get) => ({
    ...INITIAL_STORE_VALUES,

    async hydrate() {
      const currentHydrateGen = ++hydrateGeneration;
      const startResetEpoch = hydrateResetEpoch;
      const startStateGen = stateGeneration;
      const startSnapshotGen = snapshotGeneration;
      const startArchivesGen = archivesGeneration;
      const startPrefsGen = prefsGeneration;
      const isHydrateCurrent = () => currentHydrateGen === hydrateGeneration;
      let settled = false;
      const run = (async () => {
        try {
          const [rawState, rawPrefs, rawArchives] = await Promise.all([
            fetchFromStorage(REWARDS_STATE_STORAGE_KEY).catch(() => null),
            fetchFromStorage(REWARDS_PREFS_STORAGE_KEY).catch(() => null),
            fetchFromStorage(REWARDS_ARCHIVES_STORAGE_KEY).catch(() => null)
          ]);
          const nextState = sanitizeRewardsState(rawState);
          const nextPrefs = sanitizeRewardsPrefs(rawPrefs);
          const nextArchives = sanitizeSeasonArchives(rawArchives);

          if (!isHydrateCurrent()) return;

          let nextReceipts: IRewardsReceipt[] = [];
          const receiptSeasonId = stateGeneration === startStateGen ? nextState?.seasonId : get().state?.seasonId;
          if (receiptSeasonId && snapshotGeneration === startSnapshotGen) {
            try {
              const rows = await Repo.rewardsReceipts.where('seasonId').equals(receiptSeasonId).toArray();
              nextReceipts = rows.sort((a, b) => b.settledAt - a.settledAt || a.id.localeCompare(b.id));
            } catch {
              nextReceipts = [];
            }
          }

          if (!isHydrateCurrent()) return;

          set(prev => ({
            isHydrated: true,
            lastError: null,
            ...(stateGeneration === startStateGen ? { state: nextState } : {}),
            ...(snapshotGeneration === startSnapshotGen &&
            (stateGeneration === startStateGen || prev.state?.seasonId === receiptSeasonId)
              ? { receipts: nextReceipts }
              : {}),
            ...(getPendingPrefsWrites(startResetEpoch) === 0 && prefsGeneration === startPrefsGen
              ? { prefs: nextPrefs }
              : {}),
            ...(archivesGeneration === startArchivesGen ? { archives: nextArchives } : {})
          }));
        } catch (err) {
          if (!isHydrateCurrent()) return;
          set({
            isHydrated: true,
            lastError: err instanceof Error ? err.message : String(err)
          });
        } finally {
          settled = true;
          if (activeHydrate?.generation === currentHydrateGen) {
            activeHydrate = null;
          }
        }
      })();
      if (!settled && isHydrateCurrent()) {
        activeHydrate = { promise: run, generation: currentHydrateGen };
      }
      await run;
    },

    applySnapshot(snapshot) {
      snapshotGeneration += 1;
      stateGeneration += 1;
      archivesGeneration += 1;
      set({
        isHydrated: true,
        state: snapshot.state,
        receipts: [...snapshot.receipts].sort((a, b) => b.settledAt - a.settledAt || a.id.localeCompare(b.id)),
        quests: snapshot.quests,
        pending: snapshot.pending,
        archives: snapshot.archives,
        eligibility: snapshot.eligibility,
        lastError: null
      });
    },

    async setPrefs(patch) {
      const resetEpoch = hydrateResetEpoch;
      const isCurrent = () => resetEpoch === hydrateResetEpoch;
      const prevCount = getPendingPrefsWrites(resetEpoch);
      if (prevCount === 0) {
        pendingBaselineByEpoch.set(resetEpoch, get().prefs);
      }
      pendingPrefsWritesByEpoch.set(resetEpoch, prevCount + 1);
      const merged = sanitizeRewardsPrefs({ ...get().prefs, ...patch });
      prefsGeneration += 1;
      set({ prefs: merged });

      const rollbackIfPreWriteAborted = () => {
        if (get().prefs !== merged) return;
        const baseline = pendingBaselineByEpoch.get(resetEpoch);
        if (baseline) {
          set({ prefs: baseline });
        }
      };

      try {
        await inStorageTurn(BADGE_STORAGE_KEY, async () => {
          if (!isCurrent()) {
            rollbackIfPreWriteAborted();
            return;
          }
          if (!(await isStored('vault_check'))) return;
          const storedRaw = await fetchFromStorage(REWARDS_PREFS_STORAGE_KEY).catch(() => null);
          if (!isCurrent()) {
            rollbackIfPreWriteAborted();
            return;
          }
          const next = sanitizeRewardsPrefs({ ...sanitizeRewardsPrefs(storedRaw), ...patch });
          await putToStorage(REWARDS_PREFS_STORAGE_KEY, next);
          if (isCurrent()) {
            pendingBaselineByEpoch.set(resetEpoch, next);
            prefsGeneration += 1;
            set({ prefs: next });
          }
        });
      } catch (err) {
        if (isCurrent()) set({ lastError: err instanceof Error ? err.message : String(err) });
        else rollbackIfPreWriteAborted();
      } finally {
        const remaining = getPendingPrefsWrites(resetEpoch) - 1;
        if (remaining > 0) {
          pendingPrefsWritesByEpoch.set(resetEpoch, remaining);
        } else {
          pendingPrefsWritesByEpoch.delete(resetEpoch);
          pendingBaselineByEpoch.delete(resetEpoch);
        }
      }
    },

    async setNotificationsEnabled(enabled) {
      await get().setPrefs({ notificationsEnabled: enabled });
    },

    setError(error) {
      set({ lastError: error });
    },

    resetMemory() {
      invalidateRewardsLifecycle();
      set({ ...INITIAL_STORE_VALUES });
    }
  }))
);

const resetHooks = new Set<() => void>();
export function registerRewardsResetHook(hook: () => void): () => void {
  resetHooks.add(hook);
  return () => {
    resetHooks.delete(hook);
  };
}

/** Non-suspending selector for Perps & Predictions order entry fee tier resolution (fail-closed off mainnet). */
export function selectEffectiveFeeTierId(storeState: Pick<RewardsStoreState, 'state' | 'eligibility'>): RewardsTierId {
  if (!storeState.eligibility?.isMainnet) return 'starter';
  return storeState.state?.feeTierId ?? 'starter';
}

function isMainnetRewardsStorageEligible(): boolean {
  if (typeof getEffectiveNetworkName !== 'function') return true;
  return (
    getEffectiveNetworkName() === MIDEN_NETWORK_NAME.MAINNET &&
    !(typeof hasCustomEndpointOverride === 'function' && hasCustomEndpointOverride(getActiveOverride?.()))
  );
}

// Register storage listeners once at module initialization to keep UI non-suspending and reactive.
// Wrapped defensively so component unit tests with partial platform/storage mocks do not crash on import.
try {
  if (typeof registerStorageReread === 'function') {
    registerStorageReread(async () => {
      if (!isMainnetRewardsStorageEligible()) {
        useRewardsStore.getState().resetMemory();
        return;
      }
      await useRewardsStore.getState().hydrate();
    });
  }

  if (typeof onStorageCleared === 'function') {
    onStorageCleared(() => {
      useRewardsStore.getState().resetMemory();
      for (const hook of resetHooks) hook();
    });
  }

  if (typeof onStorageChanged === 'function') {
    onStorageChanged(REWARDS_STATE_STORAGE_KEY, (newValue: unknown) => {
      const parsed = sanitizeRewardsState(newValue);
      if (parsed) {
        stateGeneration += 1;
        useRewardsStore.setState({ state: parsed, isHydrated: true });
      } else if (newValue == null) {
        invalidateRewardsLifecycle();
        useRewardsStore.setState({ state: null, receipts: [], quests: [], pending: [] });
        for (const hook of resetHooks) hook();
      }
    });

    onStorageChanged(REWARDS_PREFS_STORAGE_KEY, (newValue: unknown) => {
      prefsGeneration += 1;
      useRewardsStore.setState({ prefs: sanitizeRewardsPrefs(newValue) });
    });

    onStorageChanged(REWARDS_ARCHIVES_STORAGE_KEY, (newValue: unknown) => {
      archivesGeneration += 1;
      useRewardsStore.setState({ archives: sanitizeSeasonArchives(newValue) });
    });
  }
} catch {
  // Partial test environments may mock only a subset of platform/storage primitives
}
