import { isStored } from 'lib/miden/back/safe-storage';
import { fetchFromStorage, putToStorage } from 'lib/miden/front/storage';
import * as Repo from 'lib/miden/repo';

import {
  DEFAULT_REWARDS_PREFS,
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
});
