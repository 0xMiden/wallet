import { getMessage } from 'lib/i18n/core';
import { showRewardsAlertNotification } from 'lib/mobile/native-notifications';
import { isExtension, isMobile } from 'lib/platform';

import {
  dispatchRewardsNotifications,
  evaluatePendingRewardsNotifications,
  sanitizeRewardsNotificationText
} from './notifications';
import { FINAL_WEEK_WINDOW_MS, SEASON_1_START_MS, SEASON_DURATION_MS } from './seasons';
import type { RewardsPersistedState } from './types';

jest.mock('lib/i18n/core', () => ({
  getMessage: jest.fn((key: string) => key)
}));
jest.mock('lib/mobile/native-notifications', () => ({
  showRewardsAlertNotification: jest.fn(async () => {})
}));
jest.mock('lib/platform', () => ({
  isExtension: jest.fn(() => false),
  isMobile: jest.fn(() => true)
}));

function makeState(overrides: Partial<RewardsPersistedState> = {}): RewardsPersistedState {
  return {
    version: 1,
    seasonId: 'season-1',
    highWaterNowMs: SEASON_1_START_MS + 1_000,
    totalPoints: 1_000,
    receiptPoints: 1_000,
    questPoints: 0,
    tierId: 'bronze',
    feeTierId: 'bronze',
    carryoverTierId: null,
    streak: {
      currentWeeks: 3,
      longestWeeks: 3,
      lastActiveWeek: '2026-W40',
      shieldsHeld: 1,
      shieldsGrantedTiers: ['season-1:bronze'],
      activeDaysThisWeek: [],
      multiplierBps: 12_500,
      atRisk: true,
      weekEndsInMs: 12 * 3_600_000
    },
    claimedQuestKeys: {},
    shieldGrantedKeys: {},
    notifiedKeys: {},
    seasonEarnPeakUsd: 0,
    estimatedFeesSavedUsd: 0,
    dailyUsage: {},
    legacyCreditGranted: false,
    legacyBadgesCredited: [],
    pendingCount: 0,
    updatedAt: SEASON_1_START_MS + 1_000,
    ...overrides
  };
}

describe('rewards/notifications', () => {
  beforeEach(() => {
    jest.mocked(getMessage).mockImplementation(k => k);
    jest.mocked(showRewardsAlertNotification).mockClear();
    jest.mocked(isMobile).mockReturnValue(true);
    jest.mocked(isExtension).mockReturnValue(false);
  });

  it('honors opt-out toggle and enforces 1/wk streak-at-risk, 1/tier, 1/season recap rate limits', () => {
    const finalWeekMs = SEASON_1_START_MS + SEASON_DURATION_MS - FINAL_WEEK_WINDOW_MS + 1_000;
    const state = makeState();

    expect(
      evaluatePendingRewardsNotifications({
        state,
        notifiedKeys: {},
        prefs: { notificationsEnabled: false },
        nowMs: finalWeekMs
      })
    ).toEqual([]);

    const candidates = evaluatePendingRewardsNotifications({
      state,
      notifiedKeys: {},
      prefs: { notificationsEnabled: true },
      nowMs: finalWeekMs
    });
    expect(candidates.map(c => c.kind)).toEqual(['streak-at-risk', 'tier-up', 'season-recap']);

    // Assert ZERO digits, currency symbols, or addresses in ALL notification strings
    for (const c of candidates) {
      expect(c.title).not.toMatch(/[\d$€£¥]|0x[0-9a-f]+|miden1/i);
      expect(c.body).not.toMatch(/[\d$€£¥]|0x[0-9a-f]+|miden1/i);
    }

    // Re-evaluating with notifiedKeys populated returns empty (rate limit enforced)
    const notifiedKeys = Object.fromEntries(candidates.map(c => [c.key, finalWeekMs]));
    expect(
      evaluatePendingRewardsNotifications({
        state,
        notifiedKeys,
        prefs: { notificationsEnabled: true },
        nowMs: finalWeekMs
      })
    ).toEqual([]);
  });

  it('sanitizes translations that leak digits/currency/addresses back to safe digit-free fallback', () => {
    jest.mocked(getMessage).mockReturnValue('You earned $500 USDC at 0xabcdef');
    const out = sanitizeRewardsNotificationText('You earned $500 USDC at 0xabcdef', 'Safe title');
    expect(out).toBe('Safe title');
    expect(out).not.toMatch(/\d|\$/);
  });

  it('dispatches via mobile local notifications and never prompts for new extension permissions', async () => {
    const cands = evaluatePendingRewardsNotifications({
      state: makeState(),
      notifiedKeys: {},
      prefs: { notificationsEnabled: true },
      nowMs: SEASON_1_START_MS + 1_000
    });
    const dispatched = await dispatchRewardsNotifications(cands, SEASON_1_START_MS + 1_000);
    expect(Object.keys(dispatched).length).toBeGreaterThan(0);
    expect(showRewardsAlertNotification).toHaveBeenCalled();

    // Extension with Notification.permission === 'default' must NOT call requestPermission or emit
    jest.mocked(isMobile).mockReturnValue(false);
    jest.mocked(isExtension).mockReturnValue(true);
    const requestPermission = jest.fn();
    (globalThis as any).Notification = { permission: 'default', requestPermission };
    const extDispatched = await dispatchRewardsNotifications(cands, SEASON_1_START_MS + 1_000);
    expect(extDispatched).toEqual({});
    expect(requestPermission).not.toHaveBeenCalled();
    delete (globalThis as any).Notification;
  });
});
