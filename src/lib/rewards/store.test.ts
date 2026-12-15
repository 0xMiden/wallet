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
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/constants';
import { adoptEndpointState, buildNetworkChoiceOverride, getEndpointState } from 'lib/miden-chain/effective-endpoints';
import { onStorageCleared } from 'lib/storage-cleared';

import {
  DEFAULT_REWARDS_PREFS,
  getRewardsLifecycleGeneration,
  hydrateRewardsIfIdle,
  invalidateRewardsLifecycle,
  registerRewardsResetHook,
  sanitizeRewardsPrefs,
  sanitizeRewardsState,
  sanitizeSeasonArchives,
  selectEffectiveFeeTierId,
  useRewardsStore
} from './store';
import { REWARDS_ARCHIVES_STORAGE_KEY, REWARDS_PREFS_STORAGE_KEY, REWARDS_STATE_STORAGE_KEY } from './types';

jest.mock('lib/miden/back/safe-storage', () => ({
  isStored: jest.fn(async () => true)
}));
jest.mock('lib/miden/front/storage', () => ({
  fetchFromStorage: jest.fn(async () => null),
  putToStorage: jest.fn(async () => {}),
  inStorageTurn: jest.fn(async (_key: string, op: () => Promise<unknown>) => op()),
  onStorageChanged: jest.fn(),
  registerStorageReread: jest.fn()
}));
jest.mock('lib/storage-cleared', () => ({
  onStorageCleared: jest.fn()
}));

const initialStorageChangedCalls = [...jest.mocked(onStorageChanged).mock.calls];
const initialRereadCallback = jest.mocked(registerStorageReread).mock.calls[0]?.[0];
const clearStorage = jest.mocked(onStorageCleared).mock.calls[0]![0];

describe('rewards/store', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(isStored).mockResolvedValue(true);
    useRewardsStore.getState().resetMemory();
  });

  it('sanitizes persisted state, prefs, and archives defensively', () => {
    expect(sanitizeRewardsState(null)).toBeNull();
    expect(sanitizeRewardsState({ version: 2, seasonId: 'season-1' })).toBeNull();
    const valid = sanitizeRewardsState({ version: 1, seasonId: 'season-1', totalPoints: 600, tierId: 'bronze' });
    expect(valid?.feeTierId).toBe('bronze');
    expect(valid?.seasonNumber).toBeUndefined();

    const withSeasonMeta = sanitizeRewardsState({
      version: 1,
      seasonId: 'season-custom-9',
      seasonNumber: 9,
      seasonStartsAt: 1_800_000_000_000,
      seasonEndsAt: 1_805_000_000_000,
      totalPoints: 2_500,
      tierId: 'silver'
    });
    expect(withSeasonMeta).toMatchObject({
      seasonId: 'season-custom-9',
      seasonNumber: 9,
      seasonStartsAt: 1_800_000_000_000,
      seasonEndsAt: 1_805_000_000_000
    });

    const invalidSeasonMeta = sanitizeRewardsState({
      version: 1,
      seasonId: 'season-custom-9',
      seasonNumber: 0,
      seasonStartsAt: Number.NaN,
      seasonEndsAt: -10
    });
    expect(invalidSeasonMeta?.seasonNumber).toBeUndefined();
    expect(invalidSeasonMeta?.seasonStartsAt).toBeUndefined();
    expect(invalidSeasonMeta?.seasonEndsAt).toBeUndefined();

    expect(sanitizeRewardsPrefs(null)).toEqual(DEFAULT_REWARDS_PREFS);
    expect(sanitizeRewardsPrefs({ notificationsEnabled: false, lastViewedAt: 123 })).toEqual({
      notificationsEnabled: false,
      lastViewedAt: 123
    });

    expect(sanitizeSeasonArchives([{ seasonId: 'season-1', seasonNumber: 1, totalPoints: 800 }, 'bad'])).toHaveLength(
      1
    );
  });

  it('hydrates non-suspendingly from storage + Repo.rewardsReceipts and persists prefs only when vault exists', async () => {
    jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
      if (key === REWARDS_STATE_STORAGE_KEY) {
        return { version: 1, seasonId: 'season-1', totalPoints: 2_600, tierId: 'silver', feeTierId: 'silver' };
      }
      if (key === REWARDS_PREFS_STORAGE_KEY) return { notificationsEnabled: false };
      if (key === REWARDS_ARCHIVES_STORAGE_KEY) return [];
      return null;
    });

    const origWhere = Repo.rewardsReceipts.where;
    (Repo.rewardsReceipts as any).where = jest.fn(() => ({
      equals: jest.fn(() => ({
        toArray: jest.fn(async () => [
          {
            id: 'r1',
            seasonId: 'season-1',
            accountId: 'acc1',
            vertical: 'swap',
            settledAt: 1_791_000_000_000,
            utcDay: '2026-10-02',
            utcWeek: '2026-W40',
            notionalUsd: 100,
            rawPoints: 25,
            creditedPoints: 25
          }
        ])
      }))
    }));

    try {
      await useRewardsStore.getState().hydrate();
      const s = useRewardsStore.getState();
      expect(s.isHydrated).toBe(true);
      // Fail-closed: until mainnet eligibility is verified, fee tier returns 'starter'
      expect(selectEffectiveFeeTierId(s)).toBe('starter');
      expect(selectEffectiveFeeTierId({ ...s, eligibility: { isMainnet: true } as any })).toBe('silver');
      expect(s.prefs.notificationsEnabled).toBe(false);
      expect(s.receipts).toHaveLength(1);
    } finally {
      (Repo.rewardsReceipts as any).where = origWhere;
    }

    await useRewardsStore.getState().setNotificationsEnabled(true);
    expect(putToStorage).toHaveBeenCalledWith(REWARDS_PREFS_STORAGE_KEY, { notificationsEnabled: true });

    // Refuses write after vault cleared
    jest.mocked(putToStorage).mockClear();
    jest.mocked(isStored).mockResolvedValueOnce(false);
    await useRewardsStore.getState().setNotificationsEnabled(false);
    expect(putToStorage).not.toHaveBeenCalled();
  });

  it('drops a Rewards preference write queued behind a wallet purge', async () => {
    let releasePurge!: () => void;
    const purgeCompleted = new Promise<void>(resolve => {
      releasePurge = resolve;
    });
    jest.mocked(inStorageTurn).mockImplementationOnce(async (key, op) => {
      if (key === BADGE_STORAGE_KEY) await purgeCompleted;
      return op();
    });

    const queuedWrite = useRewardsStore.getState().setNotificationsEnabled(false);
    useRewardsStore.getState().resetMemory();
    releasePurge();
    await queuedWrite;

    expect(putToStorage).not.toHaveBeenCalled();
    expect(useRewardsStore.getState().prefs).toEqual(DEFAULT_REWARDS_PREFS);
  });

  it('handles corrupted fields, Repo.rewardsReceipts errors, storage errors, and reset hooks cleanly', async () => {
    expect(
      sanitizeRewardsState({
        version: 1,
        seasonId: 'season-1',
        totalPoints: Number.NaN,
        tierId: 'invalid-tier' as any,
        feeTierId: 'invalid-tier' as any,
        carryoverTierId: 'gold',
        streak: {
          currentWeeks: Number.NaN,
          longestWeeks: 2,
          lastActiveWeek: '2026-W40',
          shieldsHeld: 1,
          shieldsGrantedTiers: 'bad' as any,
          activeDaysThisWeek: 'bad' as any,
          multiplierBps: 10000,
          atRisk: false,
          weekEndsInMs: Number.NaN
        },
        claimedQuestKeys: 'bad' as any,
        shieldGrantedKeys: null as any,
        notifiedKeys: null as any,
        seasonEarnPeakUsd: -1,
        estimatedFeesSavedUsd: -5,
        legacyBadgesCredited: 'bad' as any,
        pendingCount: -1,
        updatedAt: -1
      })
    ).toMatchObject({
      tierId: 'starter',
      carryoverTierId: 'gold',
      streak: expect.objectContaining({ currentWeeks: 0, shieldsGrantedTiers: [], activeDaysThisWeek: [] })
    });

    const badArchives = sanitizeSeasonArchives([
      null,
      { seasonId: '', seasonNumber: 1 },
      { seasonId: 'season-1', seasonNumber: 1, peakTierId: 'unknown' }
    ]);
    expect(badArchives).toHaveLength(1);
    expect(badArchives[0]?.peakTierId).toBe('starter');

    // Repo.rewardsReceipts query rejection falls back to []
    jest.mocked(fetchFromStorage).mockResolvedValue({ version: 1, seasonId: 'season-1', totalPoints: 100 });
    const origWhere = Repo.rewardsReceipts.where;
    (Repo.rewardsReceipts as any).where = jest.fn(() => ({
      equals: () => ({ toArray: async () => Promise.reject(new Error('db read fail')) })
    }));
    try {
      await useRewardsStore.getState().hydrate();
      expect(useRewardsStore.getState().receipts).toEqual([]);
    } finally {
      (Repo.rewardsReceipts as any).where = origWhere;
    }

    useRewardsStore.getState().setError('custom-error');
    expect(useRewardsStore.getState().lastError).toBe('custom-error');

    expect(
      sanitizeRewardsPrefs({
        notificationsEnabled: 'invalid' as any,
        lastViewedSeasonId: 'season-2',
        lastSeenRecapSeasonId: 'season-1'
      })
    ).toEqual({
      notificationsEnabled: true,
      lastViewedSeasonId: 'season-2',
      lastSeenRecapSeasonId: 'season-1'
    });

    expect(
      sanitizeRewardsState({
        version: 1,
        seasonId: 'season-1',
        totalPoints: 100,
        streak: {
          currentWeeks: 1,
          longestWeeks: Number.NaN,
          lastActiveWeek: '2026-W40',
          shieldsHeld: Number.NaN,
          shieldsGrantedTiers: [],
          activeDaysThisWeek: [],
          multiplierBps: Number.NaN,
          atRisk: false,
          weekEndsInMs: 1000
        }
      })?.streak
    ).toMatchObject({ longestWeeks: 0, shieldsHeld: 0, multiplierBps: 10_000 });

    // putToStorage failure in setPrefs records lastError cleanly
    jest.mocked(putToStorage).mockRejectedValueOnce(new Error('quota exceeded'));
    await useRewardsStore.getState().setPrefs({ lastViewedSeasonId: 'season-3' });
    expect(useRewardsStore.getState().lastError).toBe('quota exceeded');
  });

  it('dispatches registered reset hooks when storage is cleared and stops after unsubscribe', () => {
    const hook = jest.fn();
    const unsubscribe = registerRewardsResetHook(hook);

    clearStorage();
    expect(hook).toHaveBeenCalledTimes(1);

    unsubscribe();
    clearStorage();
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('discards stale async hydrate writes after resetMemory or a newer hydrate overlaps', async () => {
    let resolveFirstState!: (val: unknown) => void;
    jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
      if (key === REWARDS_STATE_STORAGE_KEY) {
        return await new Promise(resolve => {
          resolveFirstState = resolve;
        });
      }
      return null;
    });

    const origWhere = Repo.rewardsReceipts.where;
    const whereSpy = jest.fn(() => ({
      equals: jest.fn(() => ({
        toArray: jest.fn(async () => [])
      }))
    }));
    (Repo.rewardsReceipts as any).where = whereSpy;

    try {
      const p1 = useRewardsStore.getState().hydrate();
      // Wait a microtask so hydrate() is suspended awaiting fetchFromStorage
      await Promise.resolve();
      useRewardsStore.getState().resetMemory();

      resolveFirstState({ version: 1, seasonId: 'season-1', totalPoints: 999, tierId: 'bronze' });
      await p1;

      expect(whereSpy).not.toHaveBeenCalled();
      expect(useRewardsStore.getState().state).toBeNull();
      expect(useRewardsStore.getState().isHydrated).toBe(false);
      expect(useRewardsStore.getState().receipts).toEqual([]);

      // Invalidation while awaiting Repo.rewardsReceipts read discards stale state before set()
      let resolveReceipts!: (rows: any[]) => void;
      (Repo.rewardsReceipts as any).where = jest.fn(() => ({
        equals: jest.fn(() => ({
          toArray: jest.fn(
            async () =>
              await new Promise<any[]>(resolve => {
                resolveReceipts = resolve;
              })
          )
        }))
      }));
      jest
        .mocked(fetchFromStorage)
        .mockImplementation(async (key: string) =>
          key === REWARDS_STATE_STORAGE_KEY
            ? { version: 1, seasonId: 'season-1', totalPoints: 888, tierId: 'bronze' }
            : null
        );
      const pReceipts = useRewardsStore.getState().hydrate();
      await new Promise(r => setTimeout(r, 10));
      useRewardsStore.getState().resetMemory();
      resolveReceipts([]);
      await pReceipts;
      expect(useRewardsStore.getState().state).toBeNull();
      expect(useRewardsStore.getState().isHydrated).toBe(false);

      // Invalidation before an exception inside hydrate() outer try suppresses stale catch set()
      let resolvePoisonState!: (val: unknown) => void;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_STATE_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolvePoisonState = resolve;
          });
        }
        return null;
      });
      const pCatch = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      useRewardsStore.getState().resetMemory();
      resolvePoisonState({
        version: 1,
        seasonId: 'season-1',
        get totalPoints() {
          throw new Error('corrupt-after-reset');
        }
      });
      await pCatch;
      expect(useRewardsStore.getState().isHydrated).toBe(false);
      expect(useRewardsStore.getState().lastError).toBeNull();
    } finally {
      (Repo.rewardsReceipts as any).where = origWhere;
    }

    // Overlapping second hydrate must win over an earlier slower hydrate
    let resolveSlowState!: (val: unknown) => void;
    let callIdx = 0;
    jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
      if (key === REWARDS_STATE_STORAGE_KEY) {
        callIdx += 1;
        if (callIdx === 1) {
          return await new Promise(resolve => {
            resolveSlowState = resolve;
          });
        }
        return { version: 1, seasonId: 'season-1', totalPoints: 222, tierId: 'starter' };
      }
      return null;
    });

    const slowHydrate = useRewardsStore.getState().hydrate();
    await Promise.resolve();
    await useRewardsStore.getState().hydrate();
    expect(useRewardsStore.getState().state?.totalPoints).toBe(222);

    resolveSlowState({ version: 1, seasonId: 'season-1', totalPoints: 111, tierId: 'starter' });
    await slowHydrate;
    expect(useRewardsStore.getState().state?.totalPoints).toBe(222);

    // Routine hydrate() keeps rewardsLifecycleGeneration stable so concurrent engine passes are not invalidated,
    // while null storage-changed notification increments lifecycle generation and fences an in-flight hydrate().
    const genBeforeHydrate = getRewardsLifecycleGeneration();
    const stateListener = initialStorageChangedCalls.find(call => call[0] === REWARDS_STATE_STORAGE_KEY)?.[1] as
      | ((val: unknown) => void)
      | undefined;
    expect(typeof stateListener).toBe('function');

    let resolveClearedRace!: (val: unknown) => void;
    jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
      if (key === REWARDS_STATE_STORAGE_KEY) {
        return await new Promise(resolve => {
          resolveClearedRace = resolve;
        });
      }
      return null;
    });
    const pRace = useRewardsStore.getState().hydrate();
    expect(getRewardsLifecycleGeneration()).toBe(genBeforeHydrate);
    await Promise.resolve();
    stateListener!(null);
    expect(getRewardsLifecycleGeneration()).toBeGreaterThan(genBeforeHydrate);
    resolveClearedRace({ version: 1, seasonId: 'season-1', totalPoints: 777, tierId: 'bronze' });
    await pRace;
    expect(useRewardsStore.getState().state).toBeNull();
  });

  it('supports preserveHydrate invalidation, superseding reread during hydrateRewardsIfIdle, setPrefs inStorageTurn fencing, and per-slice onStorageChanged guards', async () => {
    const prevEndpointState = getEndpointState();
    const origWhere = Repo.rewardsReceipts.where;
    const whereSpy = jest.fn(() => ({
      equals: jest.fn(() => ({
        toArray: jest.fn(async () => [{ id: 'rcpt-1', seasonId: 'season-1', settledAt: 10 }])
      }))
    }));
    (Repo.rewardsReceipts as any).where = whereSpy;

    try {
      // 1. preserveHydrate advances rewardsLifecycleGeneration without aborting hydrate().
      let resolvePrefs!: (val: unknown) => void;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_PREFS_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolvePrefs = resolve;
          });
        }
        return null;
      });
      const genBefore = getRewardsLifecycleGeneration();
      const pPreserve = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      invalidateRewardsLifecycle({ preserveHydrate: true });
      expect(getRewardsLifecycleGeneration()).toBe(genBefore + 1);
      resolvePrefs({ notificationsEnabled: false });
      await pPreserve;
      expect(useRewardsStore.getState().isHydrated).toBe(true);
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      // 2. hydrateRewardsIfIdle keeps awaiting a newer direct hydrate() (e.g., Mainnet registerStorageReread).
      useRewardsStore.getState().resetMemory();
      adoptEndpointState({ override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.MAINNET), feeFaucetId: undefined });
      const pendingReads: Array<(val: unknown) => void> = [];
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_PREFS_STORAGE_KEY) {
          return await new Promise(resolve => {
            pendingReads.push(resolve);
          });
        }
        return null;
      });
      const sharedAwait = hydrateRewardsIfIdle();
      await Promise.resolve();
      expect(pendingReads).toHaveLength(1);
      const rereadPromise = initialRereadCallback!();
      await Promise.resolve();
      expect(pendingReads).toHaveLength(2);
      pendingReads[0]!({ notificationsEnabled: true });
      pendingReads[1]!({ notificationsEnabled: false });
      await Promise.all([sharedAwait, rereadPromise]);
      expect(useRewardsStore.getState().isHydrated).toBe(true);
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      // Off-Mainnet registerStorageReread resets memory instead of hydrating.
      adoptEndpointState({ override: buildNetworkChoiceOverride(MIDEN_NETWORK_NAME.TESTNET), feeFaucetId: undefined });
      await initialRereadCallback!();
      expect(useRewardsStore.getState().isHydrated).toBe(false);

      // 3. setPrefs async inStorageTurn window prevents suspended hydrate() from overwriting prefs,
      // both mid-turn (pendingPrefsWrites > 0) and after turn commit (prefsGeneration += 1).
      useRewardsStore.getState().resetMemory();
      let resolveTurn!: () => void;
      jest.mocked(inStorageTurn).mockImplementationOnce(async (_k, op) => {
        await new Promise<void>(resolve => {
          resolveTurn = resolve;
        });
        return op();
      });
      let resolveHydratePrefs!: (val: unknown) => void;
      let resolveHydrateAfterTurn!: (val: unknown) => void;
      let hydratePrefsReads = 0;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_PREFS_STORAGE_KEY) {
          const readIdx = hydratePrefsReads++;
          if (readIdx === 0) {
            return await new Promise(resolve => {
              resolveHydratePrefs = resolve;
            });
          }
          if (readIdx === 1) {
            return await new Promise(resolve => {
              resolveHydrateAfterTurn = resolve;
            });
          }
          return { notificationsEnabled: true };
        }
        return null;
      });
      const setPrefsPromise = useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);
      const hydrateMidTurn = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      resolveHydratePrefs({ notificationsEnabled: true });
      await hydrateMidTurn;
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);
      const hydrateAfterTurn = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      resolveTurn();
      await setPrefsPromise;
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);
      resolveHydrateAfterTurn({ notificationsEnabled: true });
      await hydrateAfterTurn;
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      // Even when !isStored('vault_check') exits inStorageTurn before write, setPrefs fences an older hydrate().
      useRewardsStore.getState().resetMemory();
      let resolvePreVaultPrefs!: (val: unknown) => void;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_PREFS_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolvePreVaultPrefs = resolve;
          });
        }
        return null;
      });
      const hydratePreVault = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      jest.mocked(isStored).mockResolvedValueOnce(false);
      await useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      resolvePreVaultPrefs({ notificationsEnabled: true });
      await hydratePreVault;
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      // 4. Non-null state, prefs, and archives onStorageChanged events preserve fresher slices and still load receipts.
      useRewardsStore.getState().resetMemory();
      const stateListener = initialStorageChangedCalls.find(call => call[0] === REWARDS_STATE_STORAGE_KEY)?.[1] as
        | ((val: unknown) => void)
        | undefined;
      const prefsListener = initialStorageChangedCalls.find(call => call[0] === REWARDS_PREFS_STORAGE_KEY)?.[1] as
        | ((val: unknown) => void)
        | undefined;
      const archivesListener = initialStorageChangedCalls.find(
        call => call[0] === REWARDS_ARCHIVES_STORAGE_KEY
      )?.[1] as ((val: unknown) => void) | undefined;
      let resolveStateRead!: (val: unknown) => void;
      let resolvePrefsRead!: (val: unknown) => void;
      let resolveArchivesRead!: (val: unknown) => void;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_STATE_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolveStateRead = resolve;
          });
        }
        if (key === REWARDS_PREFS_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolvePrefsRead = resolve;
          });
        }
        if (key === REWARDS_ARCHIVES_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolveArchivesRead = resolve;
          });
        }
        return [];
      });
      const pStorageRace = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      stateListener!({ version: 1, seasonId: 'season-1', totalPoints: 900, tierId: 'gold' });
      prefsListener!({ notificationsEnabled: false, lastViewedAt: 42 });
      archivesListener!([
        {
          seasonId: 'season-0',
          seasonNumber: 0,
          startsAt: 1,
          endsAt: 2,
          totalPoints: 300,
          volumePoints: 300,
          questPoints: 0,
          bonusPoints: 0,
          peakTierId: 'bronze',
          longestStreakWeeks: 1,
          estimatedFeesSavedUsd: 0,
          archivedAt: 3
        }
      ]);
      resolvePrefsRead({ notificationsEnabled: true, lastViewedAt: 1 });
      resolveArchivesRead([]);
      resolveStateRead({ version: 1, seasonId: 'season-1', totalPoints: 100, tierId: 'starter' });
      await pStorageRace;
      expect(useRewardsStore.getState().state?.totalPoints).toBe(900);
      expect(useRewardsStore.getState().archives).toHaveLength(1);
      expect(useRewardsStore.getState().receipts).toHaveLength(1);
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: false, lastViewedAt: 42 });

      // 5. applySnapshot mid-hydrate preserves snapshot state, receipts, and archives while keeping hydrated prefs.
      useRewardsStore.getState().resetMemory();
      let resolveSnapStateRead!: (val: unknown) => void;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_STATE_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolveSnapStateRead = resolve;
          });
        }
        if (key === REWARDS_PREFS_STORAGE_KEY) return { notificationsEnabled: false };
        return [];
      });
      const pSnapshotRace = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      useRewardsStore.getState().applySnapshot({
        state: {
          version: 1,
          seasonId: 'season-1',
          totalPoints: 500,
          tierId: 'silver'
        } as never,
        receipts: [],
        quests: [],
        pending: [],
        archives: [
          {
            seasonId: 'season-0',
            seasonNumber: 0,
            startsAt: 1,
            endsAt: 2,
            totalPoints: 300,
            volumePoints: 300,
            questPoints: 0,
            bonusPoints: 0,
            peakTierId: 'bronze',
            longestStreakWeeks: 1,
            estimatedFeesSavedUsd: 0,
            archivedAt: 3
          }
        ],
        eligibility: { isMainnet: true, eligible: true, tier: 'full' } as never
      });
      resolveSnapStateRead({ version: 1, seasonId: 'season-1', totalPoints: 100, tierId: 'starter' });
      await pSnapshotRace;
      expect(useRewardsStore.getState().state?.totalPoints).toBe(500);
      expect(useRewardsStore.getState().receipts).toHaveLength(0);
      expect(useRewardsStore.getState().archives).toHaveLength(1);
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);
    } finally {
      (Repo.rewardsReceipts as any).where = origWhere;
      adoptEndpointState({ override: prevEndpointState.override, feeFaucetId: prevEndpointState.feeFaucetId });
    }
  });

  it('preserves setPrefs across preserveHydrate invalidation and isolates pendingPrefsWrites and baseline rollback across reset epochs', async () => {
    useRewardsStore.getState().resetMemory();

    try {
      // 1. preserveHydrate invalidation does not abort in-flight setPrefs storage persistence.
      let resolvePreservedTurn!: () => void;
      jest.mocked(inStorageTurn).mockImplementationOnce(async (_k, op) => {
        await new Promise<void>(resolve => {
          resolvePreservedTurn = resolve;
        });
        return op();
      });
      jest.mocked(fetchFromStorage).mockResolvedValueOnce({ notificationsEnabled: true });
      jest.mocked(putToStorage).mockClear();
      const preservedWrite = useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      await Promise.resolve();
      invalidateRewardsLifecycle({ preserveHydrate: true });
      resolvePreservedTurn();
      await preservedWrite;
      expect(putToStorage).toHaveBeenCalledWith(REWARDS_PREFS_STORAGE_KEY, { notificationsEnabled: false });
      expect(useRewardsStore.getState().prefs.notificationsEnabled).toBe(false);

      // 2. Old-epoch setPrefs aborted across reset does not block new-epoch hydrate() or underflow new-epoch setPrefs().
      useRewardsStore.getState().resetMemory();
      useRewardsStore.setState({ prefs: { notificationsEnabled: true, lastViewedAt: 10 } });
      const turnResolvers: Array<() => void> = [];
      jest.mocked(inStorageTurn).mockImplementation(async (_k, op) => {
        await new Promise<void>(resolve => {
          turnResolvers.push(resolve);
        });
        return op();
      });
      jest.mocked(putToStorage).mockClear();

      const writeA = useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      const writeB = useRewardsStore.getState().setPrefs({ lastViewedAt: 99 });
      expect(turnResolvers).toHaveLength(2);

      invalidateRewardsLifecycle();

      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_PREFS_STORAGE_KEY) return { notificationsEnabled: false, lastViewedAt: 55 };
        return null;
      });
      await useRewardsStore.getState().hydrate();
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: false, lastViewedAt: 55 });

      const writeNewEpoch = useRewardsStore.getState().setPrefs({ notificationsEnabled: true });
      expect(turnResolvers).toHaveLength(3);
      turnResolvers[0]!();
      turnResolvers[1]!();
      await Promise.all([writeA, writeB]);
      expect(putToStorage).not.toHaveBeenCalled();
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: true, lastViewedAt: 55 });

      let resolveNewHydratePrefs!: (val: unknown) => void;
      jest.mocked(fetchFromStorage).mockImplementation(async (key: string) => {
        if (key === REWARDS_PREFS_STORAGE_KEY) {
          return await new Promise(resolve => {
            resolveNewHydratePrefs = resolve;
          });
        }
        return null;
      });
      const newHydratePromise = useRewardsStore.getState().hydrate();
      await Promise.resolve();
      resolveNewHydratePrefs({ notificationsEnabled: false, lastViewedAt: 1 });
      await newHydratePromise;
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: true, lastViewedAt: 55 });

      jest.mocked(fetchFromStorage).mockResolvedValue({ notificationsEnabled: false, lastViewedAt: 55 });
      turnResolvers[2]!();
      await writeNewEpoch;
      expect(putToStorage).toHaveBeenCalledWith(REWARDS_PREFS_STORAGE_KEY, {
        notificationsEnabled: true,
        lastViewedAt: 55
      });

      // 3. Overlapping setPrefs calls aborted pre-write without resetMemory() roll back to pre-first-call baseline.
      useRewardsStore.getState().resetMemory();
      useRewardsStore.setState({ prefs: { notificationsEnabled: true, lastViewedAt: 10 } });
      const abortResolvers: Array<() => void> = [];
      jest.mocked(inStorageTurn).mockImplementation(async (_k, op) => {
        await new Promise<void>(resolve => {
          abortResolvers.push(resolve);
        });
        return op();
      });
      const overlapA = useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      const overlapB = useRewardsStore.getState().setPrefs({ lastViewedAt: 77 });
      expect(abortResolvers).toHaveLength(2);
      invalidateRewardsLifecycle();
      abortResolvers[0]!();
      abortResolvers[1]!();
      await Promise.all([overlapA, overlapB]);
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: true, lastViewedAt: 10 });

      // Pre-write abort via rejected inStorageTurn also rolls back to baseline without recording lastError.
      let rejectTurn!: (err: Error) => void;
      jest.mocked(inStorageTurn).mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectTurn = reject;
          })
      );
      const rejectedAborted = useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      invalidateRewardsLifecycle();
      rejectTurn(new Error('lock aborted'));
      await rejectedAborted;
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: true, lastViewedAt: 10 });
      expect(useRewardsStore.getState().lastError).toBeNull();

      // 4. First write committing advances the epoch rollback baseline even when queued writes keep the epoch open.
      useRewardsStore.getState().resetMemory();
      useRewardsStore.setState({ prefs: { notificationsEnabled: true, lastViewedAt: 10 } });
      const seqResolvers: Array<() => void> = [];
      jest.mocked(inStorageTurn).mockImplementation(async (_k, op) => {
        await new Promise<void>(resolve => {
          seqResolvers.push(resolve);
        });
        return op();
      });
      jest.mocked(fetchFromStorage).mockResolvedValue({ notificationsEnabled: true, lastViewedAt: 10 });
      const firstCommit = useRewardsStore.getState().setPrefs({ notificationsEnabled: false });
      const secondQueued = useRewardsStore.getState().setPrefs({ lastViewedAt: 88 });
      expect(seqResolvers).toHaveLength(2);
      seqResolvers[0]!();
      await firstCommit;
      const thirdAborted = useRewardsStore.getState().setPrefs({ lastViewedAt: 99 });
      expect(seqResolvers).toHaveLength(3);
      invalidateRewardsLifecycle();
      seqResolvers[1]!();
      seqResolvers[2]!();
      await Promise.all([secondQueued, thirdAborted]);
      expect(useRewardsStore.getState().prefs).toEqual({ notificationsEnabled: false, lastViewedAt: 10 });
    } finally {
      jest.mocked(inStorageTurn).mockImplementation(async (_k, op) => op());
    }
  });
});
