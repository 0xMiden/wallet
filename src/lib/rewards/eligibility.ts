import { isSwapEnabled } from 'lib/feature-flags';
import { GC_SALES } from 'lib/miden/arcade/gc-sale';
import { isMidenNameSupported } from 'lib/miden/name/config';
import {
  getActiveOverride,
  getEffectiveNetworkName,
  hasCustomEndpointOverride
} from 'lib/miden-chain/effective-endpoints';
import { MIDEN_NETWORK_NAME } from 'lib/miden-chain/networks-config';
import { getNearIntentsConfig } from 'lib/one-click/config';
import {
  detectPerpsPlatform,
  featureAvailability,
  geoFeatureGate,
  perpsCloseOnlyAvailability,
  perpsTradeAvailability,
  predictionsTradeAvailability,
  resolvePredictionsAvailability,
  type AvailabilityInput
} from 'lib/remote-config/availability';
import type { BridgeConfigSnapshot } from 'lib/remote-config/runtime';
import type { PerpsPlatform } from 'lib/remote-config/schema';
import { selectGcSale, selectPerpsConfig, selectPredictionsConfig, selectSwapPairs } from 'lib/remote-config/values';

import type { RewardsEligibility } from './types';

export interface RewardsEligibilityAccountCaps {
  hasEvmKey: boolean;
  hasPerpsExposure?: boolean;
  hasPredictionsExposure?: boolean;
}

function hasUsableSwapPair(swapPairs: ReturnType<typeof selectSwapPairs>): boolean {
  if (!swapPairs || swapPairs.tokens.length === 0 || swapPairs.pairs.length === 0) return false;
  const listed = new Set(swapPairs.tokens.map(token => token.faucetId.toLowerCase()));
  return swapPairs.pairs.some(pair => {
    const a = pair.faucetIds[0].toLowerCase();
    const b = pair.faucetIds[1].toLowerCase();
    return a !== b && listed.has(a) && listed.has(b);
  });
}

/**
 * Unified eligibility matrix across `{Network x Platform x Geo x CloseOnly x AccountType}`.
 * Guarantees zero dead-end quest CTAs on iOS (!isSwapEnabled()), geo-restricted regions, Close-Only
 * Safe Mode, or single-key accounts lacking derived EVM burner keys.
 */
export function resolveRewardsEligibility(
  snapshot: BridgeConfigSnapshot | AvailabilityInput,
  accountCaps: RewardsEligibilityAccountCaps = { hasEvmKey: true },
  platform: PerpsPlatform = detectPerpsPlatform()
): RewardsEligibility {
  const network = getEffectiveNetworkName();
  const hasCustomOverride = hasCustomEndpointOverride(getActiveOverride());
  const isMainnet = network === MIDEN_NETWORK_NAME.MAINNET && !hasCustomOverride;

  const swapGeoAllowed = geoFeatureGate('swap', snapshot.geo) === null;
  const swapAvailable =
    isSwapEnabled() &&
    swapGeoAllowed &&
    Boolean(snapshot.config?.swap?.etaUrl) &&
    hasUsableSwapPair(selectSwapPairs(snapshot as BridgeConfigSnapshot));

  const bridgeSnapshot = snapshot as BridgeConfigSnapshot;
  const nearIntentsAvailable = swapGeoAllowed && Boolean(getNearIntentsConfig(bridgeSnapshot));

  const earnAvailable = featureAvailability('earnDeposit', snapshot).state === 'available';

  const midenNameAvailable = isMidenNameSupported() || Boolean(snapshot.config?.midenName?.enabled);
  const bundledGc = GC_SALES[network as MIDEN_NETWORK_NAME];
  const arcadeGcAvailable = Boolean(
    bundledGc && (bridgeSnapshot.config === null ? true : selectGcSale(bridgeSnapshot) !== null)
  );

  const perpsCfg = selectPerpsConfig(snapshot as BridgeConfigSnapshot);
  const perpsTrade = perpsTradeAvailability(snapshot, platform);
  const perpsCloseOnly =
    perpsTrade.state !== 'available' &&
    perpsCloseOnlyAvailability(snapshot, Boolean(accountCaps.hasPerpsExposure)).state === 'available';
  const perpsHostValid = Boolean(perpsCfg && perpsCfg.isTestnet === false);
  const perpsTradeAvailable =
    accountCaps.hasEvmKey && perpsTrade.state === 'available' && (!isMainnet || perpsHostValid);

  const predCfg = selectPredictionsConfig(snapshot as BridgeConfigSnapshot);
  const predResolved = resolvePredictionsAvailability(snapshot, {
    hasAnyExposure: Boolean(accountCaps.hasPredictionsExposure),
    exposureChecking: false,
    platform
  });
  const predTrade = predictionsTradeAvailability(snapshot, platform);
  const predHostValid = Boolean(predCfg && predCfg.isTestnet === false);
  const predictionsTradeAvailable =
    accountCaps.hasEvmKey &&
    predTrade.state === 'available' &&
    predResolved.tradeAvailable &&
    (!isMainnet || predHostValid);

  const canBridgeIn =
    nearIntentsAvailable ||
    featureAvailability('fastBridgeIn', snapshot).state === 'available' ||
    featureAvailability('bridgeIn', snapshot).state === 'available' ||
    featureAvailability('usdcxDeposit', snapshot).state === 'available';

  return {
    isMainnet,
    hasCustomOverride,
    swapAvailable,
    nearIntentsAvailable,
    earnAvailable,
    midenNameAvailable,
    arcadeGcAvailable,
    perpsTradeAvailable,
    perpsCloseOnly,
    predictionsTradeAvailable,
    predictionsCloseOnly: predResolved.closeOnly,
    hasEvmKey: accountCaps.hasEvmKey,
    canBridgeIn,
    canSendExternal: true
  };
}
