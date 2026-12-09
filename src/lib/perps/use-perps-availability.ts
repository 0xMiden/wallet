import {
  type FeatureAvailability,
  perpsCloseOnlyAvailability,
  perpsTradeAvailability
} from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';
import { selectPerpsConfig } from 'lib/remote-config/values';
import { useWalletStore } from 'lib/store';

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
  const hydratedAccountPublicKey = usePerpsStore(state => state.hydratedAccountPublicKey);
  const hydratedApiUrl = usePerpsStore(state => state.hydratedApiUrl);
  const currentAccountPublicKey = useWalletStore(state => state.currentAccount?.publicKey ?? null);

  const tradeAvailability = perpsTradeAvailability(snapshot);
  const closeOnlyAvailability = perpsCloseOnlyAvailability(snapshot, hasAnyExposure);

  const tradeAvailable = tradeAvailability.state === 'available';
  const geoPending = tradeAvailability.state === 'unavailable' && tradeAvailability.reason === 'pending';
  const closeOnly = !tradeAvailable && !geoPending && closeOnlyAvailability.state === 'available';
  const canOpenPerps = tradeAvailable || closeOnly;
  const perpsConfig = selectPerpsConfig(snapshot);
  const perpsApiUrl = perpsConfig?.apiUrl ?? null;
  const recoveryAvailable = perpsConfig !== null;
  const accountMismatch =
    Boolean(currentAccountPublicKey) &&
    Boolean(hydratedAccountPublicKey) &&
    hydratedAccountPublicKey !== currentAccountPublicKey;
  const apiUrlMismatch = Boolean(perpsApiUrl) && Boolean(hydratedApiUrl) && hydratedApiUrl !== perpsApiUrl;
  const configResolved =
    snapshot.status === 'ready' &&
    (tradeAvailable || (!geoPending && !exposureChecking && !accountMismatch && !apiUrlMismatch));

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
