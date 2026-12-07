import {
  type FeatureAvailability,
  perpsCloseOnlyAvailability,
  perpsTradeAvailability
} from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPerpsConfig } from 'lib/remote-config/values';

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
export function usePerpsAvailability(): PerpsAvailabilityState {
  const rawSnapshot = useBridgeConfigSnapshot();
  const snapshot = rawSnapshot && rawSnapshot.status ? rawSnapshot : FALLBACK_SNAPSHOT;
  const hasAnyExposure = usePerpsStore(state => state.hasAnyExposure);
  const exposureChecking = usePerpsStore(state => state.exposureChecking);

  const tradeAvailability = perpsTradeAvailability(snapshot);
  const closeOnlyAvailability = perpsCloseOnlyAvailability(snapshot, hasAnyExposure);

  const tradeAvailable = tradeAvailability.state === 'available';
  const closeOnly = !tradeAvailable && closeOnlyAvailability.state === 'available';
  const canOpenPerps = tradeAvailable || closeOnly;
  const recoveryAvailable = selectPerpsConfig(snapshot) !== null;
  const configResolved = snapshot.status === 'ready' && (tradeAvailable || !exposureChecking);

  return {
    snapshot,
    tradeAvailability,
    closeOnlyAvailability,
    tradeAvailable,
    closeOnly,
    canOpenPerps,
    recoveryAvailable,
    configResolved
  };
}
