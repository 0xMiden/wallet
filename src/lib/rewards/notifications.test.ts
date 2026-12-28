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

let mockRewardsUiEnabled = false;
jest.mock('lib/feature-flags', () => ({
  ...jest.requireActual<typeof import('lib/feature-flags')>('lib/feature-flags'),
  isRewardsUiEnabled: () => mockRewardsUiEnabled
}));
jest.mock('lib/i18n/core', () => ({
  getMessage: jest.fn((key: string) => key)
}));
jest.mock('lib/mobile/native-notifications', () => ({
  showRewardsAlertNotification: jest.fn(async () => true)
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
    legacyBadgesCredited: [],
    pendingCount: 0,
    updatedAt: SEASON_1_START_MS + 1_000,
    ...overrides
  };
}

describe('rewards/notifications', () => {
  beforeEach(() => {
    mockRewardsUiEnabled = false;
    jest.mocked(getMessage).mockImplementation(k => k);
    jest.mocked(showRewardsAlertNotification).mockReset();
    jest.mocked(showRewardsAlertNotification).mockResolvedValue(true as any);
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

  it('suppresses mobile and extension dispatch when Rewards UI is disabled', async () => {
    const cands = evaluatePendingRewardsNotifications({
      state: makeState(),
      notifiedKeys: {},
      prefs: { notificationsEnabled: true },
      nowMs: SEASON_1_START_MS + 1_000
    });
    expect(cands.length).toBeGreaterThan(0);

    expect(await dispatchRewardsNotifications(cands, SEASON_1_START_MS + 1_000)).toEqual({});
    expect(showRewardsAlertNotification).not.toHaveBeenCalled();

    jest.mocked(isMobile).mockReturnValue(false);
    jest.mocked(isExtension).mockReturnValue(true);
    const chromeCreate = jest.fn();
    const prevChrome = (globalThis as any).chrome;
    (globalThis as any).chrome = {
      runtime: { getURL: (p: string) => `chrome-extension://id/${p}` },
      notifications: { create: chromeCreate }
    };
    const webNotifCtor = jest.fn();
    (webNotifCtor as any).permission = 'granted';
    (globalThis as any).Notification = webNotifCtor;
    try {
      expect(await dispatchRewardsNotifications(cands, SEASON_1_START_MS + 1_000)).toEqual({});
      expect(chromeCreate).not.toHaveBeenCalled();
      expect(webNotifCtor).not.toHaveBeenCalled();
    } finally {
      (globalThis as any).chrome = prevChrome;
      delete (globalThis as any).Notification;
    }
  });

  it('dispatches via mobile local notifications and never prompts for new extension permissions', async () => {
    mockRewardsUiEnabled = true;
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

    // Empty candidate list returns empty map early
    expect(await dispatchRewardsNotifications([], SEASON_1_START_MS + 1_000)).toEqual({});

    // Already-granted extension permission without chrome.notifications uses web Notification fallback
    const webNotifCtor = jest.fn();
    (webNotifCtor as any).permission = 'granted';
    (globalThis as any).Notification = webNotifCtor;
    const prevChrome = (globalThis as any).chrome;
    (globalThis as any).chrome = undefined;
    const webGranted = await dispatchRewardsNotifications(cands.slice(0, 1), SEASON_1_START_MS + 1_000);
    expect(Object.keys(webGranted)).toHaveLength(1);
    expect(webNotifCtor).toHaveBeenCalled();

    // Cover fallback notification copy branch for unknown/custom season id & atRisk=true inside final week
    const customRecap = evaluatePendingRewardsNotifications({
      state: makeState({
        tierId: 'starter',
        carriedOver: undefined as any,
        streak: { ...makeState().streak, atRisk: true }
      } as any),
      notifiedKeys: {},
      prefs: { notificationsEnabled: true },
      nowMs: SEASON_1_START_MS + SEASON_DURATION_MS - FINAL_WEEK_WINDOW_MS + 1_000
    });
    expect(customRecap.some(c => c.kind === 'streak-at-risk')).toBe(true);

    const chromeCreate = jest.fn();
    (globalThis as any).chrome = {
      runtime: { getURL: (p: string) => `chrome-extension://id/${p}` },
      notifications: { create: chromeCreate }
    };
    const extGranted = await dispatchRewardsNotifications(cands.slice(0, 1), SEASON_1_START_MS + 2_000);
    expect(Object.keys(extGranted)).toHaveLength(1);
    expect(chromeCreate).toHaveBeenCalledWith(
      expect.stringMatching(/^rewards-/),
      expect.objectContaining({ type: 'basic', iconUrl: 'chrome-extension://id/misc/logo-white-bg-128.png' })
    );

    // Chrome notification failure is swallowed without interrupting
    chromeCreate.mockImplementationOnce(() => {
      throw new Error('blocked');
    });
    const failed = await dispatchRewardsNotifications(cands.slice(0, 1), SEASON_1_START_MS + 3_000);
    expect(failed).toEqual({});

    (globalThis as any).chrome = prevChrome;
    delete (globalThis as any).Notification;
  });

  it('omits candidate keys when mobile scheduling fails and records them on retry success', async () => {
    mockRewardsUiEnabled = true;
    const state = makeState();
    const cands = evaluatePendingRewardsNotifications({
      state,
      notifiedKeys: {},
      prefs: { notificationsEnabled: true },
      nowMs: SEASON_1_START_MS + 1_000
    });
    const first = cands[0]!;
    jest.mocked(showRewardsAlertNotification).mockResolvedValueOnce(false as any);

    const failedDispatched = await dispatchRewardsNotifications([first], SEASON_1_START_MS + 1_000);
    expect(failedDispatched).toEqual({});

    const retryCandidates = evaluatePendingRewardsNotifications({
      state,
      notifiedKeys: failedDispatched,
      prefs: { notificationsEnabled: true },
      nowMs: SEASON_1_START_MS + 2_000
    });
    expect(retryCandidates.map(c => c.key)).toContain(first.key);

    const retryDispatched = await dispatchRewardsNotifications([first], SEASON_1_START_MS + 2_000);
    expect(retryDispatched).toEqual({ [first.key]: SEASON_1_START_MS + 2_000 });
  });
});
