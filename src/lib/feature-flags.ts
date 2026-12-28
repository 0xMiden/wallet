/**
 * In-app swap (the In-Protocol DEX / PSWAP flow) availability.
 *
 * Swap is enabled on every platform, including iOS. It was previously disabled
 * on iOS for App Store Review Guideline 3.1.5(iii) — Apple App Review read an
 * in-app crypto swap as a "cryptocurrency exchange service" — and is re-enabled
 * here now that the iOS build ships swap for distribution.
 *
 * This is the single source of truth for swap availability — the swap tab, the
 * Home Swap pane, the `/swap` route, and the featured swap dApps all read it.
 * To gate swap again (per-platform, per-region, or behind a remote flag),
 * change only this function.
 */
import { getBridgeConfigSnapshot } from './remote-config/runtime';

export function isSwapEnabled(): boolean {
  return true;
}

export function isUpdateNotificationsEnabled(): boolean {
  return process.env.MIDEN_UPDATE_NOTIFICATIONS === 'true';
}

export function isPerpsEnabled(): boolean {
  const { config } = getBridgeConfigSnapshot();
  return Boolean(config?.features.perps && config?.perps);
}

export function isPredictionsEnabled(): boolean {
  const { config } = getBridgeConfigSnapshot();
  return Boolean(config?.features.predictions && config?.predictions);
}

/**
 * Seasonal Rewards visual surfaces and user-facing notifications.
 *
 * Temporarily disabled visually across Bread while keeping Badges and
 * background tracking/storage intact.
 */
export function isRewardsUiEnabled(): boolean {
  return false;
}
