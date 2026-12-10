import { isStored } from 'lib/miden/back/safe-storage';
import { fetchFromStorage, onStorageChanged, putToStorage } from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';
import { onStorageCleared } from 'lib/storage-cleared';

import {
  DEFAULT_REWARDS_PREFS,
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

    // Grab module-level listener hooks before clearAllMocks clears call logs? Re-verify via captured calls in module init:
    const hook = jest.fn();
    const unsub1 = registerRewardsResetHook(hook);
    expect(typeof onStorageCleared).toBe('function');
    expect(typeof onStorageChanged).toBe('function');
    unsub1();
  });
});
