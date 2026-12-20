import { isRewardsUiEnabled } from 'lib/feature-flags';
import { getMessage } from 'lib/i18n/core';
import { showRewardsAlertNotification } from 'lib/mobile/native-notifications';
import { isExtension, isMobile } from 'lib/platform';

import { getIsoWeekInfo, resolveActiveSeason } from './seasons';
import type { RewardsPersistedState, RewardsPrefs, RewardsRemoteSeasonOverride, RewardsTierId } from './types';

export type RewardsAlertKind = 'streak-at-risk' | 'tier-up' | 'season-recap';

export interface RewardsNotificationCandidate {
  key: string;
  kind: RewardsAlertKind;
  idOffset: number;
  title: string;
  body: string;
  route: string;
}

const FALLBACK_COPY: Readonly<Record<RewardsAlertKind, { title: string; body: string; offset: number }>> = {
  'streak-at-risk': {
    offset: 1,
    title: 'Weekly streak ending soon',
    body: 'Complete a qualifying wallet action before the UTC week closes to keep your seasonal streak.'
  },
  'tier-up': {
    offset: 2,
    title: 'New seasonal tier unlocked',
    body: 'Your seasonal tier and rewards multiplier just upgraded. Open Rewards to inspect.'
  },
  'season-recap': {
    offset: 3,
    title: 'Seasonal recap ready',
    body: 'The current season is wrapping up. Open Rewards to view your tier status and seasonal recap card.'
  }
};

const TIER_OFFSET: Readonly<Record<RewardsTierId, number>> = {
  starter: 10,
  bronze: 11,
  silver: 12,
  gold: 13,
  obsidian: 14
};

const SENSITIVE_PATTERN = /[\d$€£¥]|0x[0-9a-f]+|miden1[a-z0-9]+|mtst1[a-z0-9]+/i;

/**
 * Guarantees notification strings contain ZERO digits, currency symbols, wallet addresses, or balances
 * before rendering onto an OS lockscreen.
 */
export function sanitizeRewardsNotificationText(text: string, fallback: string): string {
  const trimmed = text.trim();
  if (!trimmed || SENSITIVE_PATTERN.test(trimmed)) return fallback;
  return trimmed;
}

function localizedLockscreenText(key: string, kind: RewardsAlertKind, field: 'title' | 'body'): string {
  const fallback = FALLBACK_COPY[kind][field];
  const translated = getMessage(key);
  if (!translated || translated === key) return fallback;
  return sanitizeRewardsNotificationText(translated, fallback);
}

/**
 * Evaluates which privacy-preserving Seasonal Rewards notifications should fire given current state,
 * previously sent `notifiedKeys`, and the user's opt-out preferences (`rewards_prefs:v1`).
 */
export function evaluatePendingRewardsNotifications(input: {
  state: RewardsPersistedState;
  notifiedKeys: Record<string, number>;
  prefs: RewardsPrefs;
  nowMs: number;
  remoteSeasonOverride?: RewardsRemoteSeasonOverride;
}): RewardsNotificationCandidate[] {
  if (!input.prefs.notificationsEnabled) return [];

  const { state, notifiedKeys, nowMs, remoteSeasonOverride } = input;
  const season = resolveActiveSeason(nowMs, remoteSeasonOverride);
  const weekKey = getIsoWeekInfo(nowMs).weekKey;
  const out: RewardsNotificationCandidate[] = [];

  if (state.streak.atRisk && state.streak.currentWeeks >= 1) {
    const key = `rewards:streak-at-risk:${weekKey}`;
    if (notifiedKeys[key] === undefined) {
      out.push({
        key,
        kind: 'streak-at-risk',
        idOffset: FALLBACK_COPY['streak-at-risk'].offset,
        title: localizedLockscreenText('rewardsNotifStreakAtRiskTitle', 'streak-at-risk', 'title'),
        body: localizedLockscreenText('rewardsNotifStreakAtRiskBody', 'streak-at-risk', 'body'),
        route: '/rewards'
      });
    }
  }

  if (state.tierId !== 'starter') {
    const key = `rewards:tier-up:${state.seasonId}:${state.tierId}`;
    if (notifiedKeys[key] === undefined) {
      out.push({
        key,
        kind: 'tier-up',
        idOffset: TIER_OFFSET[state.tierId] ?? FALLBACK_COPY['tier-up'].offset,
        title: localizedLockscreenText('rewardsNotifTierUpTitle', 'tier-up', 'title'),
        body: localizedLockscreenText('rewardsNotifTierUpBody', 'tier-up', 'body'),
        route: '/rewards/tiers'
      });
    }
  }

  if (season.isFinalWeek && state.totalPoints > 0) {
    const key = `rewards:season-recap:${state.seasonId}`;
    if (notifiedKeys[key] === undefined) {
      out.push({
        key,
        kind: 'season-recap',
        idOffset: FALLBACK_COPY['season-recap'].offset,
        title: localizedLockscreenText('rewardsNotifRecapTitle', 'season-recap', 'title'),
        body: localizedLockscreenText('rewardsNotifRecapBody', 'season-recap', 'body'),
        route: '/rewards'
      });
    }
  }

  return out;
}

/**
 * Dispatches privacy-redacted notifications without prompting for any new OS permissions.
 * Returns the keys successfully dispatched so the caller persists rate-limit timestamps atomically.
 */
export async function dispatchRewardsNotifications(
  candidates: readonly RewardsNotificationCandidate[],
  nowMs: number
): Promise<Record<string, number>> {
  const dispatched: Record<string, number> = {};
  if (!isRewardsUiEnabled() || candidates.length === 0) return dispatched;

  for (const item of candidates) {
    const safeTitle = sanitizeRewardsNotificationText(item.title, FALLBACK_COPY[item.kind].title);
    const safeBody = sanitizeRewardsNotificationText(item.body, FALLBACK_COPY[item.kind].body);

    if (isMobile()) {
      const delivered = await showRewardsAlertNotification(item.idOffset, safeTitle, safeBody, item.route);
      if (delivered) dispatched[item.key] = nowMs;
      continue;
    }

    if (isExtension()) {
      // Never request new OS permission: only emit when Notification.permission is already 'granted'.
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const chromeNotifs = (globalThis as any).chrome?.notifications;
          if (chromeNotifs && typeof chrome?.runtime?.getURL === 'function') {
            chromeNotifs.create(`rewards-${item.kind}-${item.idOffset}`, {
              type: 'basic',
              iconUrl: chrome.runtime.getURL('misc/logo-white-bg-128.png'),
              title: safeTitle,
              message: safeBody
            });
          } else {
            new Notification(safeTitle, { body: safeBody });
          }
          dispatched[item.key] = nowMs;
        } catch {
          // Notification failure must never interrupt rewards engine persistence.
        }
      }
    }
  }

  return dispatched;
}
