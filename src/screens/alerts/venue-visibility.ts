import {
  perpsCloseOnlyAvailability,
  perpsTradeAvailability,
  predictionsTradeAvailability
} from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import { useBridgeConfigSnapshot } from 'lib/remote-config/use-feature-availability';

export interface VenueVisibility {
  showPerps: boolean;
  showPredictions: boolean;
}

/**
 * Determines whether Perps and Predictions alert controls should be displayed for the active
 * remote-config / geo state. When remote config is resolved (`status === 'ready'`), disabled or
 * geo-restricted venues stay hidden unless the user holds active exposure.
 */
export function resolveVenueVisibility(
  snapshot: BridgeConfigSnapshot | null | undefined,
  perpsHasExposure = false,
  predictionsHasExposure = false
): VenueVisibility {
  if (!snapshot || snapshot.status !== 'ready') {
    return { showPerps: true, showPredictions: true };
  }

  const perpsTrade = perpsTradeAvailability(snapshot).state === 'available';
  const perpsCloseOnly = perpsCloseOnlyAvailability(snapshot, perpsHasExposure).state === 'available';

  const predTrade = predictionsTradeAvailability(snapshot).state === 'available';
  const predSection = snapshot.config?.predictions;
  const predCloseOnly = Boolean(predSection && predictionsHasExposure);

  return {
    showPerps: perpsTrade || perpsCloseOnly,
    showPredictions: predTrade || predCloseOnly
  };
}

export function useVenueVisibility(perpsHasExposure = false, predictionsHasExposure = false): VenueVisibility {
  const snapshot = useBridgeConfigSnapshot();
  return resolveVenueVisibility(snapshot, perpsHasExposure, predictionsHasExposure);
}
