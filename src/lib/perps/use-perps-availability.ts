import {
  type FeatureAvailability,
  hasHydratedMarketScopeMismatch,
  resolvePerpsAvailability
} from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { type BridgeConfigSnapshotOptions, useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPerpsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';

import { PERPS_DEFAULT_MAINNET_API_URL } from './config';
import { usePerpsStore } from './store';

const FALLBACK_SNAPSHOT: BridgeConfigSnapshot = {
  network: 'mainnet',
  status: 'loading',
  config: null,
  derived: null,
  lastFetch: null
};

export interface PerpsAvailabilityState {
  snapshot: BridgeConfigSnapshot;
  tradeAvailability: FeatureAvailability;
  closeOnlyAvailability: FeatureAvailability;
  tradeAvailable: boolean;
  closeOnly: boolean;
  canOpenPerps: boolean;
  recoveryAvailable: boolean;
  configResolved: boolean;
}

/**
 * Resolves live Perps trade availability vs Close-Only Safe Mode across the UI,
 * failing closed when remote config or geo status has not resolved yet.
 */
export function usePerpsAvailability(options?: BridgeConfigSnapshotOptions): PerpsAvailabilityState {
  const rawSnapshot = useBridgeConfigSnapshot(options);
  const snapshot = rawSnapshot && rawSnapshot.status ? rawSnapshot : FALLBACK_SNAPSHOT;
  const hasAnyExposure = usePerpsStore(state => state.hasAnyExposure);
  const exposureChecking = usePerpsStore(state => state.exposureChecking);
  const hydratedAccountPublicKey = usePerpsStore(state => state.hydratedAccountPublicKey);
  const hydratedApiUrl = usePerpsStore(state => state.hydratedApiUrl);
  const currentAccountPublicKey = useWalletStore(state => state.currentAccount?.publicKey ?? null);

  const perpsConfig = selectPerpsConfig(snapshot);
  const perpsApiUrl = perpsConfig ? (perpsConfig.apiUrl ?? PERPS_DEFAULT_MAINNET_API_URL) : null;
  const recoveryAvailable = perpsConfig !== null;
  const { accountMismatch, apiUrlMismatch } = hasHydratedMarketScopeMismatch({
    currentAccountPublicKey,
    hydratedAccountPublicKey,
    expectedApiUrl: perpsApiUrl,
    hydratedApiUrl
  });
  const resolved = resolvePerpsAvailability(snapshot, {
    hasAnyExposure,
    exposureChecking,
    accountMismatch,
    apiUrlMismatch
  });

  return {
    ...resolved,
    snapshot,
    recoveryAvailable
  };
}
