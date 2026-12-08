import { useSyncExternalStore } from 'react';

import { geoFeatureGate, perpsTradeAvailability, predictionsTradeAvailability } from 'lib/remote-config/availability';
import { getBridgeConfigSnapshot, subscribeBridgeConfig } from 'lib/remote-config/runtime';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsNearIntentsFundingConfig, PredictionsNearIntentsFundingConfig } from 'lib/remote-config/schema';

import { isOneClickLocalE2EEnabled } from './e2e-gate';
import type { NearIntentsConfig } from './types';

/**
 * The `nearIntents` section of the accepted document, or null when the wallet must not offer NEAR Intents: the
 * snapshot is not ready, `features.nearIntents` is not exactly true, the swap geo decision is pending, failed, or
 * restricted, or the network is not mainnet (localnet only under the hermetic E2E gate). A snapshot with no geo
 * field stays open.
 */
export function getNearIntentsConfig(
  snapshot: BridgeConfigSnapshot = getBridgeConfigSnapshot()
): NearIntentsConfig | null {
  if (snapshot.status !== 'ready' || snapshot.config?.network !== snapshot.network) return null;
  if (snapshot.config.features.nearIntents !== true) return null;
  if (geoFeatureGate('swap', snapshot.geo) !== null) return null;
  if (isOneClickLocalE2EEnabled()) {
    return snapshot.network === 'localnet' ? (snapshot.config.nearIntents ?? null) : null;
  }
  if (snapshot.network !== 'mainnet') return null;
  return snapshot.config.nearIntents ?? null;
}

/** `getNearIntentsConfig` for a component: it renders again when the bridge config changes. */
export function useNearIntentsConfig(): NearIntentsConfig | null {
  const snapshot = useSyncExternalStore(subscribeBridgeConfig, getBridgeConfigSnapshot);
  return getNearIntentsConfig(snapshot);
}

/**
 * Isolated 1Click configuration for Hyperliquid Perps (`perps.funding.nearIntents`). Never merges into top-level
 * `nearIntents`. Withdrawals may pass `allowCloseOnly: true` to remain functional in Close-Only Safe Mode.
 */
export function getPerpsNearIntentsConfig(
  snapshot: BridgeConfigSnapshot = getBridgeConfigSnapshot(),
  opts?: { allowCloseOnly?: boolean }
): PerpsNearIntentsFundingConfig | null {
  if (snapshot.status !== 'ready' || snapshot.config?.network !== snapshot.network) return null;
  const perpsNear = snapshot.config.perps?.funding?.nearIntents ?? null;
  if (!perpsNear) return null;
  if (opts?.allowCloseOnly) return perpsNear;
  if (isOneClickLocalE2EEnabled() && snapshot.network === 'localnet') return perpsNear;
  if (snapshot.network !== 'mainnet') return null;
  return perpsTradeAvailability(snapshot).state === 'available' ? perpsNear : null;
}

export function usePerpsNearIntentsConfig(opts?: { allowCloseOnly?: boolean }): PerpsNearIntentsFundingConfig | null {
  const snapshot = useSyncExternalStore(subscribeBridgeConfig, getBridgeConfigSnapshot);
  return getPerpsNearIntentsConfig(snapshot, opts);
}

/**
 * Isolated 1Click configuration for Hyperliquid HIP-4 Predictions (`predictions.funding.nearIntents`).
 * Withdrawals may pass `allowCloseOnly: true` to remain functional in Close-Only Safe Mode.
 */
export function getPredictionsNearIntentsConfig(
  snapshot: BridgeConfigSnapshot = getBridgeConfigSnapshot(),
  opts?: { allowCloseOnly?: boolean }
): PredictionsNearIntentsFundingConfig | null {
  if (snapshot.status !== 'ready' || snapshot.config?.network !== snapshot.network) return null;
  const predNear = snapshot.config.predictions?.funding?.nearIntents ?? null;
  if (!predNear) return null;
  if (opts?.allowCloseOnly) return predNear;
  if (isOneClickLocalE2EEnabled() && snapshot.network === 'localnet') return predNear;
  if (snapshot.network !== 'mainnet') return null;
  return predictionsTradeAvailability(snapshot).state === 'available' ? predNear : null;
}

export function usePredictionsNearIntentsConfig(
  opts?: { allowCloseOnly?: boolean }
): PredictionsNearIntentsFundingConfig | null {
  const snapshot = useSyncExternalStore(subscribeBridgeConfig, getBridgeConfigSnapshot);
  return getPredictionsNearIntentsConfig(snapshot, opts);
}
