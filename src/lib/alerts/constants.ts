import type { AlertPreferences, AlertRuleKind } from './types';

export const ALERTS_STORE_STORAGE_KEY = 'wallet_alerts_state:v1';
export const ALERTS_PENDING_DEEP_LINK_KEY = 'wallet_alerts_pending_deep_link:v1';
export const ALERTS_DEVICE_ID_KEY = 'wallet_alerts_device_id:v1';
export const ALERTS_WATCH_REV_KEY = 'wallet_alerts_watch_revision:v1';
export const ALERTS_EXTENSION_POLLER_STATE_KEY = 'miden_alerts_poller_state_v1';

export const MAX_ALERT_RULES_PER_SCOPE = 50;
export const MAX_INBOX_EVENTS_PER_SCOPE = 100;
export const ALERT_DEEP_LINK_TTL_MS = 10 * 60 * 1000;
export const ALERT_FILL_COALESCE_WINDOW_MS = 4_000;
export const ALERT_HYSTERESIS_RATIO = 0.005; // 0.5% deadband before re-arming repeating price/odds alerts
export const ALERT_DEFAULT_SNOOZE_MS = 24 * 60 * 60 * 1000;
export const ALERT_ONE_CLICK_MAX_TTL_SEC = 24 * 60 * 60;
export const ALERT_MIDEN_NOTETAG_MAX_BITS = 14;
export const PERPS_CAUTION_DISTANCE_PCT = 15;
export const PERPS_URGENT_DISTANCE_PCT = 8;
export const PERPS_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

export const REMOTE_SYNCABLE_KINDS: readonly AlertRuleKind[] = [
  'spot_price_target',
  'spot_pct_move_24h',
  'perps_price_target',
  'perps_pct_move_24h',
  'perps_margin_health',
  'perps_fill',
  'prediction_odds_target',
  'prediction_fill',
  'prediction_settlement',
  'one_click_settlement',
  'miden_notetag_wakeup'
];

export function detectLocalTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && resolved.length <= 64) {
      Intl.DateTimeFormat('en-US', { timeZone: resolved });
      return resolved;
    }
  } catch {
    // Fall back to UTC in restricted environments
  }
  return 'UTC';
}

export function createDefaultAlertPreferences(): AlertPreferences {
  return {
    enabled: true,
    remotePushOptIn: false,
    burnerWatchOptIn: false,
    noteTagWakeupOptIn: false,
    privacyMode: 'private',
    focusMuteUntilMs: null,
    quietHours: {
      enabled: false,
      startMin: 22 * 60,
      endMin: 8 * 60,
      allowUrgent: true,
      timezone: detectLocalTimezone()
    },
    categories: {
      prices: true,
      perps: true,
      predictions: true,
      wallet: true
    }
  };
}
